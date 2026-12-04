import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ProviderStreamError } from '../llm.js';
import { FileStateCache } from '../tools/fileState.js';
import { classifyVerifierTier, needsDependencyResearch, planningComplexity, isTestOrDocPath } from './autoclassify.js';
import { evaluateCircuitBreaker, hashErrorSignature } from './circuitBreaker.js';
import { validateModeModelConfig } from './configGate.js';
import { OrchestratorEventBus, } from './events.js';
import { buildCoderPhaseUserMessage, buildCoderRetryUserMessage, buildOrchestratorEscalationUserMessage, buildOrchestratorPlanningUserMessage, buildPlanReviewerUserMessage, buildVerifierUserMessage, CODER_SYSTEM_PROMPT, EXPLORER_SYSTEM_PROMPT, ORCHESTRATOR_SYSTEM_PROMPT, PLAN_REVIEWER_SYSTEM_PROMPT, PLANNER_SYSTEM_PROMPT, RESEARCHER_SYSTEM_PROMPT, VERIFIER_SYSTEM_PROMPT, } from './prompts.js';
import { createCoderRegistry, createExplorerRegistry, createOrchestratorRegistry, createPlanReviewerRegistry, createResearcherRegistry, createVerifierRegistry, extractJsonFromText, RoleExecutionError, runDeterministicChecks, runRoleSession, runStructuredJsonRole, } from './roleRunner.js';
import { validateOrchestratorDecision, validateExplorerOutput, validateOrchestratorPlanPayload, validatePlanReviewerOutput, validateResearcherOutput, validateVerifierOutput, } from './schema.js';
import { appendDecisionLog, clearCoderSessionMessages, createRunDirectory, ensureAgentDirIgnored, generateWorkspaceTreeDigest, getRunDir, loadCoderSessionMessages, loadContinuationCheckpoint, loadRunState, NON_TERMINAL_FSM_STATES, readArtifactText, readDecisionsMarkdown, readPlanMarkdown, saveCoderSessionMessages, saveContinuationCheckpoint, saveRunState, writeJsonArtifact, writePlanMarkdown, } from './stateStore.js';
import { captureCheckpoint, checkLockedContractViolations, computePhaseDiff, inspectWorkspaceVcs, normalizeRepoPath, verifyBaselineHashes, captureBaselineHashes, containsUnimplementedStub, isLegacyTestPath, freezeContractHashes, captureExternalBaselineHashes, } from './workspaceGuard.js';
import { collectWorkspaceEnv, workspaceEnvHeader } from './workspaceSnapshot.js';
export class AgentInterruptedError extends Error {
    runId;
    mode;
    role;
    fsmState;
    phaseId;
    causeMessage;
    constructor(params) {
        super(`Agent (${params.role}) got interrupted: ${params.causeMessage}`);
        this.name = 'AgentInterruptedError';
        this.runId = params.runId;
        this.mode = params.mode;
        this.role = params.role;
        this.fsmState = params.fsmState;
        this.phaseId = params.phaseId;
        this.causeMessage = params.causeMessage;
    }
}
export function mapAgentRoleToTreeRole(role, mode) {
    if (role === 'explorer' || role === 'researcher' || role === 'plan_reviewer') {
        return role;
    }
    if (role === 'verifier')
        return 'verifier';
    if (role === 'coder' || role === 'executor') {
        return mode === 'orchestrator' ? 'coder' : 'executor';
    }
    return mode === 'orchestrator' ? 'orchestrator' : 'planner';
}
export class ModeConfigGateError extends Error {
    mode;
    missingRequired;
    invalidBindings;
    constructor(mode, notice, missingRequired, invalidBindings) {
        super(notice);
        this.name = 'ModeConfigGateError';
        this.mode = mode;
        this.missingRequired = missingRequired;
        this.invalidBindings = invalidBindings;
    }
}
function generateRunId(mode) {
    const rand = crypto.randomBytes(3).toString('hex');
    return `${mode}_${Date.now()}_${rand}`;
}
export function isTransientUpstreamError(err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /upstream_error|overloaded_error|rate[_\s-]*limit|too many requests|server_error|internal_error|service_unavailable|temporarily unavailable|try again|timed?\s*out|econnreset|etimedout|econnrefused|fetch failed|socket|terminated|premature close|other side closed|bad gateway|gateway timeout|\b(429|500|502|503|504|529)\b/i.test(msg);
}
export function isEmptyWorkspaceDigest(digest) {
    return digest.trim() === '(empty workspace — greenfield directory)';
}
export function shouldSkipInitialResearcher(userGoal, manifestDependencies = []) {
    return !needsDependencyResearch(userGoal, manifestDependencies);
}
function addTelemetry(state, role, usage) {
    const prev = state.telemetry.by_role[role] ?? {
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        latency_ms: 0,
    };
    return {
        ...state,
        circuit_breaker: {
            ...state.circuit_breaker,
            current_steps: state.circuit_breaker.current_steps + usage.calls,
        },
        telemetry: {
            has_unknown_cost: state.telemetry.has_unknown_cost || usage.hasUnknownCost,
            by_role: {
                ...state.telemetry.by_role,
                [role]: {
                    calls: prev.calls + usage.calls,
                    input_tokens: prev.input_tokens + usage.inputTokens,
                    output_tokens: prev.output_tokens + usage.outputTokens,
                    cached_input_tokens: prev.cached_input_tokens + usage.cachedInputTokens,
                    latency_ms: prev.latency_ms + usage.latencyMs,
                },
            },
            total_cost_usd: state.telemetry.total_cost_usd + usage.costUsd,
        },
    };
}
export function totalTokensFromTelemetry(state) {
    let total = 0;
    for (const r of Object.values(state.telemetry.by_role)) {
        total += r.input_tokens + r.output_tokens + r.cached_input_tokens;
    }
    return total;
}
/**
 * Extracts prior blocking defects and base checkpoint ref from the active retry cycle.
 * Returns empty priorDefects when `local_retry_count <= 0` (attempt 1 or after Orchestrator replan).
 */
export function extractRetryBlockingDefects(phase) {
    const attemptNumber = phase.attempt_history.length + 1;
    if (phase.local_retry_count <= 0) {
        return { attemptNumber, priorDefects: [], priorAttemptRef: null };
    }
    const cycleRecords = phase.attempt_history.slice(-phase.local_retry_count);
    for (let i = cycleRecords.length - 1; i >= 0; i--) {
        const rec = cycleRecords[i];
        if (rec.blocking_defects && rec.blocking_defects.length > 0) {
            return {
                attemptNumber,
                priorDefects: rec.blocking_defects,
                priorAttemptRef: rec.attempt_ref ?? null,
            };
        }
    }
    return { attemptNumber, priorDefects: [], priorAttemptRef: null };
}
/**
 * A null prior list denotes an initial audit. Locked retries may block only on a
 * finding with a prior ID/file or an explicitly identified fix regression.
 */
export function filterEffectiveBlockingDefects(defects, priorBlockingDefects) {
    const findingFile = (location) => normalizeRepoPath(location.trim().replace(/:\d+(?::\d+)?(?:-\d+)?$/, ''));
    return defects.filter((d) => {
        if (d.severity !== 'blocking')
            return false;
        if (priorBlockingDefects === null)
            return true;
        if (d.retry_basis === 'new_advisory')
            return false;
        if (d.retry_basis === 'fix_regression')
            return true;
        return priorBlockingDefects.some((prior) => prior.id === d.id && findingFile(prior.location) === findingFile(d.location));
    });
}
function buildPhasesFromPlan(plan, mode, existingPhases) {
    const existingMap = new Map((existingPhases ?? []).map((p) => [p.phase_id, p]));
    const maxRetries = mode === 'plan' ? 2 : 3;
    return plan.phases.map((spec, idx) => {
        const prev = existingMap.get(spec.phase_id);
        if (prev && prev.status === 'verified') {
            return { ...prev, index: idx };
        }
        return {
            phase_id: spec.phase_id,
            index: idx,
            title: spec.title,
            kind: spec.kind,
            is_phase_zero: spec.is_phase_zero,
            status: 'pending',
            depends_on: [...spec.depends_on],
            owned_paths: spec.owned_paths.map((p) => normalizeRepoPath(p)),
            spec_summary: spec.spec_summary,
            acceptance_criteria: [...spec.acceptance_criteria],
            deterministic_checks: [...spec.deterministic_checks],
            git_base_ref: prev?.git_base_ref ?? null,
            git_verified_ref: null,
            coder_session_id: null,
            local_retry_count: 0,
            max_local_retries: maxRetries,
            attempt_history: prev?.attempt_history ?? [],
        };
    });
}
function selectNextRunnablePhase(phases) {
    const verifiedSet = new Set(phases
        .filter((p) => p.status === 'verified' || p.status === 'skipped')
        .map((p) => p.phase_id));
    for (const ph of phases) {
        if (ph.status === 'verified' || ph.status === 'skipped' || ph.status === 'blocked') {
            continue;
        }
        if (ph.depends_on.every((dep) => verifiedSet.has(dep))) {
            return ph;
        }
    }
    return null;
}
function toPlanPayloadFromState(state) {
    return {
        sizing_tier: state.sizing_tier === 'unclassified' ? 'small' : state.sizing_tier,
        execution_strategy: state.execution_strategy,
        rationale: 'Loaded from persisted PLAN.md / state.json.',
        locked_contract_paths: [...state.workspace.locked_contract_paths],
        scaffolded_paths: state.workspace.scaffolded_paths,
        authorized_test_edits: state.workspace.authorized_test_edits,
        phases: state.phases.map((p) => ({
            phase_id: p.phase_id,
            title: p.title,
            kind: p.kind,
            is_phase_zero: p.is_phase_zero,
            depends_on: [...p.depends_on],
            owned_paths: [...p.owned_paths],
            spec_summary: p.spec_summary,
            acceptance_criteria: [...p.acceptance_criteria],
            deterministic_checks: [...p.deterministic_checks],
        })),
        integration_checks: [...state.integration_verification.commands],
        open_assumptions: [],
    };
}
export async function runAgentEngine(params) {
    const validation = validateModeModelConfig(params.config, params.mode);
    if (!validation.ok) {
        throw new ModeConfigGateError(validation.mode, validation.notice, validation.missingRequired, validation.invalidBindings);
    }
    const runId = params.runId ?? generateRunId(params.mode);
    const runDir = createRunDirectory(params.workspaceCwd, runId);
    ensureAgentDirIgnored(params.workspaceCwd);
    const vcs = await inspectWorkspaceVcs(params.workspaceCwd, runDir, {
        forceSnapshotFallback: params.forceSnapshotFallback,
        initGitIfMissing: params.initGitIfMissing,
        signal: params.signal,
    });
    const treeDigest = generateWorkspaceTreeDigest(params.workspaceCwd, runDir);
    const now = new Date().toISOString();
    const initialState = {
        schema_version: '1.0.0',
        run_id: runId,
        mode: params.mode,
        fsm_state: 'INIT',
        created_at: now,
        updated_at: now,
        user_goal: params.userGoal,
        conversation_context: params.conversationContext,
        auto_approve: Boolean(params.autoApprove),
        sizing_tier: params.mode === 'plan' ? 'small' : 'unclassified',
        execution_strategy: params.mode === 'plan' ? 'per_plan' : 'per_phase',
        active_phase_id: null,
        models: validation.frozenAliases,
        workspace: {
            root_path: params.workspaceCwd,
            vcs_mode: vcs.vcsMode,
            branch_name: vcs.branchName,
            run_base_ref: vcs.runBaseRef,
            preexisting_dirty_files: vcs.preexistingDirtyFiles,
            locked_contract_paths: [],
            workspace_tree_digest_path: treeDigest.path,
        },
        discovery: {
            explorer_artifacts: [],
            researcher_artifacts: [],
        },
        plan: {
            version: 0,
            plan_md_path: null,
            review_iterations: 0,
            max_review_iterations: 2,
            reviewer_status: params.mode === 'plan' ? 'skipped' : 'pending',
            last_reviewer_defects: [],
            user_approved: false,
        },
        phases: [],
        integration_verification: {
            required: false,
            status: params.mode === 'plan' ? 'skipped' : 'pending',
            commands: [],
            retries: 0,
            max_retries: 2,
            last_report_path: null,
        },
        circuit_breaker: {
            max_total_steps: params.maxTotalSteps ?? 120,
            current_steps: 0,
            max_replan_cycles: params.maxReplanCycles ?? 3,
            current_replan_cycles: 0,
            max_token_budget: params.maxTokenBudget !== undefined ? params.maxTokenBudget : 1_500_000,
            tripped: false,
            trip_reason: null,
        },
        telemetry: {
            by_role: {},
            total_cost_usd: 0,
        },
        deviations: [],
    };
    saveRunState(runDir, initialState);
    saveContinuationCheckpoint(runDir, {
        updatedAt: now,
        activeRole: params.mode === 'orchestrator' ? 'orchestrator' : 'planner',
        phaseId: null,
        lastAction: 'Run initialized',
        recentActions: [],
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    });
    return executeEngineLoop({
        state: initialState,
        runDir,
        resolvedModels: validation.resolved,
        config: params.config,
        effort: params.effort ?? params.config.effort ?? 'auto',
        signal: params.signal ?? new AbortController().signal,
        eventBus: params.eventBus ?? new OrchestratorEventBus(),
        llmRunner: params.llmRunner,
        sessionId: params.sessionId,
        conversationContext: params.conversationContext,
        onBeforeFileMutate: params.onBeforeFileMutate,
        onApprovePlan: params.onApprovePlan,
        onStatusLog: params.onStatusLog,
        initialTreeDigest: treeDigest.digest,
    });
}
export async function resumeAgentRun(params) {
    const runDir = getRunDir(params.workspaceCwd, params.runId);
    const loaded = loadRunState(runDir);
    if (!loaded) {
        throw new Error(`Run "${params.runId}" not found or failed state.json validation.`);
    }
    const validation = validateModeModelConfig(params.config, loaded.mode);
    if (!validation.ok) {
        throw new ModeConfigGateError(validation.mode, validation.notice, validation.missingRequired, validation.invalidBindings);
    }
    const treeDigest = generateWorkspaceTreeDigest(params.workspaceCwd, runDir);
    const existingCp = loadContinuationCheckpoint(runDir);
    let resumedState = {
        ...loaded,
        conversation_context: params.conversationContext ?? loaded.conversation_context,
        ...(params.userReply ? { ownerResolution: params.userReply, blockerSignatures: [] } : {}),
        workspace: {
            ...loaded.workspace,
            workspace_tree_digest_path: treeDigest.path,
        },
    };
    if (loaded.fsm_state === 'BLOCKED_NEEDS_USER' && !params.userReply?.trim())
        return loaded;
    if (resumedState.fsm_state === 'ABORTED' ||
        resumedState.fsm_state === 'FAILED' ||
        resumedState.fsm_state === 'BLOCKED_NEEDS_USER') {
        const needsDiscovery = (resumedState.discovery.explorer_artifacts.length === 0 &&
            Boolean(validation.resolved.explorer) &&
            !isEmptyWorkspaceDigest(treeDigest.digest)) ||
            (resumedState.mode === 'orchestrator' &&
                resumedState.discovery.researcher_artifacts.length === 0 &&
                Boolean(validation.resolved.researcher) &&
                !shouldSkipInitialResearcher(resumedState.user_goal));
        if (resumedState.phases.length > 0 && resumedState.plan.user_approved) {
            const allDone = resumedState.phases.every((p) => p.status === 'verified' || p.status === 'skipped');
            const anyVerifying = resumedState.phases.some((p) => p.status === 'verifying');
            const resetPhases = resumedState.fsm_state === 'BLOCKED_NEEDS_USER'
                ? resumedState.phases.map((p) => p.status === 'blocked' || p.status === 'escalated'
                    ? { ...p, status: 'in_progress', local_retry_count: 0 }
                    : p)
                : resumedState.phases;
            const nextFsm = allDone &&
                resumedState.integration_verification.required &&
                resumedState.integration_verification.status !== 'passed'
                ? 'INTEGRATION_VERIFYING'
                : anyVerifying
                    ? 'VERIFYING_PHASE'
                    : 'EXECUTING_PHASE';
            resumedState = {
                ...resumedState,
                fsm_state: nextFsm,
                phases: resetPhases,
                ...(nextFsm === 'INTEGRATION_VERIFYING'
                    ? {
                        integration_verification: {
                            ...resumedState.integration_verification,
                            status: 'pending',
                            // Continuing an interrupted repair must retain its verification lock.
                            ...(resumedState.integration_verification.status === 'failed'
                                ? { retries: 0, blocking_defects: [], attempt_ref: null, last_report_path: null }
                                : {}),
                        },
                    }
                    : {}),
                ...(resumedState.fsm_state === 'BLOCKED_NEEDS_USER'
                    ? {
                        circuit_breaker: {
                            ...resumedState.circuit_breaker,
                            tripped: false,
                            trip_reason: null,
                        },
                    }
                    : {}),
            };
        }
        else if (resumedState.phases.length > 0 && !resumedState.plan.user_approved) {
            const rs = resumedState.plan.reviewer_status;
            resumedState = {
                ...resumedState,
                fsm_state: rs === 'approved' || rs === 'skipped' || rs === 'exhausted'
                    ? 'AWAITING_USER_APPROVAL'
                    : 'REVIEWING_PLAN',
            };
        }
        else {
            resumedState = {
                ...resumedState,
                fsm_state: needsDiscovery ? 'DISCOVERING' : 'PLANNING',
            };
        }
    }
    return executeEngineLoop({
        state: resumedState,
        runDir,
        resolvedModels: validation.resolved,
        config: params.config,
        effort: params.effort ?? params.config.effort ?? 'auto',
        signal: params.signal ?? new AbortController().signal,
        eventBus: params.eventBus ?? new OrchestratorEventBus(),
        llmRunner: params.llmRunner,
        sessionId: params.sessionId ?? existingCp?.sessionId,
        conversationContext: params.conversationContext ?? loaded.conversation_context,
        onBeforeFileMutate: params.onBeforeFileMutate,
        onApprovePlan: params.onApprovePlan,
        onStatusLog: params.onStatusLog,
        initialTreeDigest: treeDigest.digest,
    });
}
async function executeEngineLoop(ctx) {
    const { runDir, resolvedModels, config, effort, signal, eventBus, llmRunner, sessionId, conversationContext, onBeforeFileMutate, onStatusLog, } = ctx;
    const workspaceCwd = ctx.state.workspace.root_path;
    const fileState = new FileStateCache(120);
    let state = ctx.state;
    const workspaceEnv = await collectWorkspaceEnv(workspaceCwd);
    await captureBaselineHashes(workspaceCwd, runDir);
    state = saveRunState(runDir, { ...state, workspace: { ...state.workspace, workspaceEnv } });
    const environmentHeader = workspaceEnvHeader(workspaceEnv);
    const baselineFiles = JSON.parse(fs.readFileSync(path.join(runDir, 'baseline_hashes.json'), 'utf8')).files;
    const normalizePlan = (plan) => {
        const internalLocks = [];
        const externalLocks = [];
        for (const p of plan.locked_contract_paths) {
            try {
                internalLocks.push(normalizeRepoPath(p, workspaceCwd));
            }
            catch (error) {
                if (!path.isAbsolute(p))
                    throw error;
                externalLocks.push(p);
            }
        }
        captureExternalBaselineHashes(runDir, externalLocks);
        return {
            ...plan,
            locked_contract_paths: internalLocks.filter((p) => !containsUnimplementedStub(workspaceCwd, p) || Object.hasOwn(baselineFiles, p)),
            scaffolded_paths: [
                ...(plan.scaffolded_paths ?? []).map((s) => ({ ...s, path: normalizeRepoPath(s.path, workspaceCwd) })),
                ...internalLocks
                    .filter((p) => containsUnimplementedStub(workspaceCwd, p) && !Object.hasOwn(baselineFiles, p))
                    .map((p) => ({ path: p, owner_phase_id: [...plan.phases].reverse().find((ph) => ph.owned_paths
                        .some((f) => normalizeRepoPath(f, workspaceCwd) === p))?.phase_id ?? plan.phases[0].phase_id })),
            ],
            authorized_test_edits: (plan.authorized_test_edits ?? []).map((p) => normalizeRepoPath(p, workspaceCwd)),
            phases: plan.phases.map((p) => ({ ...p, owned_paths: p.owned_paths.map((f) => normalizeRepoPath(f, workspaceCwd)) })),
        };
    };
    const provenanceFailures = () => verifyBaselineHashes(workspaceCwd, runDir, {
        protectLegacyTests: /backward|compatib|legacy|preserv|existing.{0,30}test|unmodified|unchanged|do not (?:modify|change).{0,20}test|\bv[1-4]\b/i.test(state.user_goal),
        authorizedTestEdits: state.workspace.authorized_test_edits,
        frozenPaths: state.workspace.locked_contract_paths.filter((p) => !unlockedContracts.has(p)),
    });
    const guardedChecks = (commands) => commands.map((command) => !workspaceEnv.isGitRepo && /(?:^|[\s;&|])git(?:\s|$)/i.test(command)
        ? `node -e "console.error('NON_GIT_GATE: Git commands are forbidden; use baseline SHA-256 provenance');process.exit(1)"`
        : command);
    const workspaceChecks = (commands) => {
        const inferred = [];
        if (fs.existsSync(path.join(workspaceCwd, 'pyproject.toml'))) {
            const targets = fs.readdirSync(workspaceCwd, { withFileTypes: true })
                .filter((e) => /^[\w.-]+$/.test(e.name) && ((e.isFile() && e.name.endsWith('.py')) ||
                (e.isDirectory() && fs.existsSync(path.join(workspaceCwd, e.name, '__init__.py')))))
                .map((e) => e.name);
            if (targets.length && !commands.some((c) => /compileall/.test(c)))
                inferred.push(`python -m compileall -q ${targets.join(' ')}`);
            if (fs.existsSync(path.join(workspaceCwd, 'tests')) && !commands.some((c) => /pytest/.test(c)))
                inferred.push('python -m pytest -q');
            for (const target of targets)
                if (fs.existsSync(path.join(workspaceCwd, target, '__main__.py')) &&
                    !commands.some((c) => c.includes('--help')))
                    inferred.push(`python -m ${target} --help`);
        }
        return guardedChecks([...inferred, ...commands]);
    };
    const hasSourceOrTestChanges = (diff) => diff.changedLines > 0 && diff.changedFiles.some((p) => isLegacyTestPath(p) ||
        (!isTestOrDocPath(p) && /\.(?:[cm]?[jt]sx?|py|rs|go|java|c|cc|cpp|h|cs|rb|php|swift|kt|sql|sh|ps1|json|toml|ya?ml|html|css|scss)$/i.test(p)));
    let treeDigest = ctx.initialTreeDigest;
    let latestPlanPayload = state.phases.length > 0 ? toPlanPayloadFromState(state) : null;
    let pendingRevisionFeedback = [];
    const unlockedContracts = new Set(state.workspace.unlocked_contract_paths ?? []);
    const warmCoderSessions = new Map();
    const rootRole = state.mode === 'orchestrator' ? 'orchestrator' : 'planner';
    const coderRole = state.mode === 'orchestrator' ? 'coder' : 'executor';
    let activeAgentRole = rootRole;
    const blockForOwner = (question, missingInputs = [question]) => {
        state = saveRunState(runDir, { ...state, userQuestion: question, missingInputs,
            phases: state.phases.map((p) => p.phase_id === state.active_phase_id &&
                p.status !== 'verified' && p.status !== 'skipped' ? { ...p, status: 'blocked' } : p) });
        state = emitTransition('BLOCKED_NEEDS_USER');
        eventBus.emit({ type: 'run_finished', fsmState: 'BLOCKED_NEEDS_USER', summary: question });
        return state;
    };
    const refreezeVerifiedPhase = (phase) => {
        const refrozen = [...unlockedContracts].filter((p) => phase.owned_paths.includes(p) &&
            !state.phases.some((other) => other.phase_id !== phase.phase_id &&
                other.status !== 'verified' && other.status !== 'skipped' && other.owned_paths.includes(p)));
        if (!refrozen.length)
            return;
        freezeContractHashes(workspaceCwd, runDir, refrozen);
        for (const p of refrozen)
            unlockedContracts.delete(p);
        state = saveRunState(runDir, { ...state, workspace: { ...state.workspace,
                unlocked_contract_paths: [...unlockedContracts] } });
    };
    eventBus.emit({
        type: 'run_started',
        runId: state.run_id,
        mode: state.mode,
        models: state.models,
    });
    const emitTransition = (fsmState, extra) => {
        state = saveRunState(runDir, {
            ...state,
            fsm_state: fsmState,
            ...(extra?.activePhaseId !== undefined ? { active_phase_id: extra.activePhaseId } : {}),
        });
        eventBus.emit({
            type: 'fsm_transition',
            fsmState,
            sizingTier: state.sizing_tier,
            phaseIndex: extra?.phaseIndex,
            phaseTotal: extra?.phaseTotal ?? state.phases.length,
            activePhaseId: extra?.activePhaseId ?? state.active_phase_id ?? null,
            activePhaseTitle: extra?.activePhaseTitle,
        });
        return state;
    };
    const setEdge = (edge, extras) => {
        eventBus.emit({
            type: 'edge_active',
            edge,
            ...extras,
        });
    };
    const recordUsage = (roleKey, treeRole, usage) => {
        state = saveRunState(runDir, addTelemetry(state, roleKey, usage));
        eventBus.emit({
            type: 'node_status',
            role: treeRole,
            status: 'active',
            tokensDelta: usage.totalTokens,
            costDeltaUsd: usage.costUsd,
        });
    };
    const getBinding = (roleKey) => {
        const b = resolvedModels[roleKey];
        if (!b) {
            throw new Error(`Missing resolved model binding for required role "${roleKey}".`);
        }
        return b;
    };
    const runExplorerPass = async (query, artifactName) => {
        const explorerBinding = resolvedModels.explorer;
        if (workspaceEnv.isGreenfield)
            return { artifactPath: '', content: environmentHeader, aborted: false };
        if (!explorerBinding) {
            return { artifactPath: '', content: '', aborted: false };
        }
        setEdge({ from: rootRole, to: 'explorer', label: 'discover', style: 'normal' });
        eventBus.emit({
            type: 'node_status',
            role: 'explorer',
            status: 'active',
            detail: 'scanning...',
            currentAction: 'Scanning codebase…',
            logLine: '◎ Scanning workspace for relevant files and symbols',
        });
        const res = await runStructuredJsonRole({
            role: 'explorer',
            binding: explorerBinding,
            config,
            effort,
            systemPrompt: EXPLORER_SYSTEM_PROMPT,
            userPrompt: `${environmentHeader}\n## Discovery Query\n${query}\n\nKeep discovery concise and emit your JSON report promptly.\n\n## Workspace Tree Digest\n${treeDigest}`,
            registry: createExplorerRegistry(),
            workspaceCwd,
            fileState,
            signal,
            validator: validateExplorerOutput,
            llmRunner,
            maxSteps: 6,
            idleTimeoutMs: 60_000,
            onLog: (line) => eventBus.emit({ type: 'node_status', role: 'explorer', status: 'active', logLine: line }),
            onUsage: (d) => eventBus.emit({
                type: 'node_status',
                role: 'explorer',
                status: 'active',
                tokensDelta: d.tokens,
                costDeltaUsd: d.costUsd,
            }),
        });
        state = saveRunState(runDir, addTelemetry(state, 'explorer', res.usage));
        if (res.aborted) {
            return { artifactPath: '', content: '', aborted: true };
        }
        if (!res.ok) {
            eventBus.emit({
                type: 'node_status',
                role: 'explorer',
                status: 'failed',
                detail: 'failed',
                logLine: `✕ ${res.error}`,
            });
            throw new Error(res.error);
        }
        const relArtifact = writeJsonArtifact(workspaceCwd, runDir, artifactName, res.value);
        const jsonText = JSON.stringify(res.value, null, 2);
        state = saveRunState(runDir, {
            ...state,
            discovery: {
                ...state.discovery,
                explorer_artifacts: [...state.discovery.explorer_artifacts, relArtifact],
            },
        });
        eventBus.emit({
            type: 'node_status',
            role: 'explorer',
            status: 'passed',
            detail: `${res.value.relevant_files.length} files`,
            currentAction: `Mapped ${res.value.relevant_files.length} files`,
            logLine: `✓ Mapped ${res.value.relevant_files.length} relevant files: ${res.value.relevant_files
                .slice(0, 6)
                .map((f) => f.path)
                .join(', ') || '(greenfield workspace)'}`,
        });
        return { artifactPath: relArtifact, content: jsonText, aborted: false };
    };
    const runResearcherPass = async (topic, artifactName) => {
        const researcherBinding = resolvedModels.researcher;
        if (shouldSkipInitialResearcher(topic, workspaceEnv.thirdPartyDependencies)) {
            return { artifactPath: '', content: '(No external dependency research required.)', aborted: false };
        }
        if (!researcherBinding) {
            return { artifactPath: '', content: '', aborted: false };
        }
        setEdge({ from: rootRole, to: 'researcher', label: 'verify docs', style: 'normal' });
        eventBus.emit({
            type: 'node_status',
            role: 'researcher',
            status: 'active',
            detail: 'researching...',
            currentAction: 'Verifying dependencies & APIs…',
            logLine: `◎ Verifying dependencies & APIs for task`,
        });
        const res = await runStructuredJsonRole({
            role: 'researcher',
            binding: researcherBinding,
            config,
            effort,
            systemPrompt: RESEARCHER_SYSTEM_PROMPT,
            userPrompt: `External manifest dependencies: ${workspaceEnv.thirdPartyDependencies.join(', ') || '(none)'}.\nVerify only external or unfamiliar dependencies relevant to:\n${topic}\n\nSkip Python standard-library and Node built-in documentation. Do not research unchanged known APIs such as sqlite3, argparse, or zoneinfo. Finalize the JSON report within the role budget.`,
            registry: createResearcherRegistry(),
            workspaceCwd,
            fileState,
            signal,
            validator: validateResearcherOutput,
            llmRunner,
            maxSteps: 6,
            idleTimeoutMs: 60_000,
            onLog: (line) => eventBus.emit({ type: 'node_status', role: 'researcher', status: 'active', logLine: line }),
            onUsage: (d) => eventBus.emit({
                type: 'node_status',
                role: 'researcher',
                status: 'active',
                tokensDelta: d.tokens,
                costDeltaUsd: d.costUsd,
            }),
        });
        state = saveRunState(runDir, addTelemetry(state, 'researcher', res.usage));
        if (res.aborted)
            return { artifactPath: '', content: '', aborted: true };
        if (!res.ok) {
            eventBus.emit({
                type: 'node_status',
                role: 'researcher',
                status: 'failed',
                detail: 'failed',
                logLine: `✕ ${res.error}`,
            });
            throw new Error(res.error);
        }
        const relArtifact = writeJsonArtifact(workspaceCwd, runDir, artifactName, res.value);
        const jsonText = JSON.stringify(res.value, null, 2);
        state = saveRunState(runDir, {
            ...state,
            discovery: {
                ...state.discovery,
                researcher_artifacts: [...state.discovery.researcher_artifacts, relArtifact],
            },
        });
        eventBus.emit({
            type: 'node_status',
            role: 'researcher',
            status: 'passed',
            detail: `${res.value.verified_dependencies.length} deps`,
            currentAction: `Verified ${res.value.verified_dependencies.length} dependencies`,
            logLine: `✓ Verified dependencies: ${res.value.verified_dependencies
                .map((d) => `${d.package}@${d.recommended_version}`)
                .join(', ') || '(standard library only)'}`,
        });
        return { artifactPath: relArtifact, content: jsonText, aborted: false };
    };
    const loadDiscoveryArtifacts = () => ({
        explorer: state.discovery.explorer_artifacts.map((p) => ({
            name: p,
            content: readArtifactText(workspaceCwd, p),
        })),
        researcher: state.discovery.researcher_artifacts.map((p) => ({
            name: p,
            content: readArtifactText(workspaceCwd, p),
        })),
    });
    const handleAbort = () => {
        state = emitTransition('ABORTED');
        eventBus.emit({
            type: 'run_finished',
            fsmState: 'ABORTED',
            summary: 'Run aborted cleanly by user.',
        });
        return state;
    };
    const checkBudgetBreaker = () => {
        const breaker = evaluateCircuitBreaker({
            breaker: state.circuit_breaker,
            attemptHistory: [],
            diffSha256: '',
            errorSignatureSha256: null,
            totalTokensUsed: totalTokensFromTelemetry(state),
        });
        if (!breaker.tripped)
            return false;
        state = saveRunState(runDir, {
            ...state,
            circuit_breaker: {
                ...state.circuit_breaker,
                tripped: true,
                trip_reason: breaker.detail,
            },
        });
        state = emitTransition('BLOCKED_NEEDS_USER');
        eventBus.emit({
            type: 'run_finished',
            fsmState: 'BLOCKED_NEEDS_USER',
            summary: breaker.detail ?? 'Circuit breaker tripped.',
        });
        return true;
    };
    try {
        // ------------------------------------------------------------------
        // 1. DISCOVERY (Parallel Explorer + Researcher when both configured)
        // ------------------------------------------------------------------
        if (state.fsm_state === 'INIT' ||
            state.fsm_state === 'CONFIG_CHECK' ||
            state.fsm_state === 'DISCOVERING') {
            if (signal.aborted)
                return handleAbort();
            emitTransition('DISCOVERING');
            eventBus.emit({
                type: 'node_status',
                role: rootRole,
                status: 'active',
                detail: 'discovering codebase',
                currentAction: 'Running discovery agents…',
            });
            const skipEmptyExplorer = workspaceEnv.isGreenfield;
            const skipStdlibResearcher = shouldSkipInitialResearcher(state.user_goal, workspaceEnv.thirdPartyDependencies);
            if (skipEmptyExplorer && resolvedModels.explorer) {
                eventBus.emit({
                    type: 'node_status',
                    role: 'explorer',
                    status: 'skipped',
                    detail: 'empty workspace',
                });
            }
            if (skipStdlibResearcher && state.mode === 'orchestrator' && resolvedModels.researcher) {
                eventBus.emit({
                    type: 'node_status',
                    role: 'researcher',
                    status: 'skipped',
                    detail: 'stdlib only',
                });
            }
            const needExplorer = !skipEmptyExplorer &&
                state.discovery.explorer_artifacts.length === 0 &&
                Boolean(resolvedModels.explorer);
            const needResearcher = !skipStdlibResearcher &&
                state.mode === 'orchestrator' &&
                state.discovery.researcher_artifacts.length === 0 &&
                Boolean(resolvedModels.researcher);
            const ctxExcerpt = conversationContext?.trim()
                ? `\n\nPrior context:\n${conversationContext.trim().slice(0, 1500)}`
                : '';
            if (needExplorer && needResearcher) {
                activeAgentRole = 'explorer';
                const [expRes, resRes] = await Promise.allSettled([
                    runExplorerPass(`Map the codebase relevant to: ${state.user_goal}${ctxExcerpt}`, 'explorer_initial'),
                    runResearcherPass(`${state.user_goal}${ctxExcerpt}`, 'researcher_initial'),
                ]);
                const rejectedReasons = [];
                if (expRes.status === 'rejected')
                    rejectedReasons.push(expRes.reason);
                if (resRes.status === 'rejected')
                    rejectedReasons.push(resRes.reason);
                if (rejectedReasons.length > 0) {
                    const roleErr = rejectedReasons.find((r) => r instanceof RoleExecutionError);
                    throw roleErr ?? rejectedReasons[0];
                }
                if ((expRes.status === 'fulfilled' && expRes.value.aborted) ||
                    (resRes.status === 'fulfilled' && resRes.value.aborted)) {
                    return handleAbort();
                }
            }
            else if (needExplorer) {
                activeAgentRole = 'explorer';
                const exp = await runExplorerPass(`Map the codebase relevant to: ${state.user_goal}${ctxExcerpt}`, 'explorer_initial');
                if (exp.aborted)
                    return handleAbort();
            }
            else if (needResearcher) {
                activeAgentRole = 'researcher';
                const resPass = await runResearcherPass(`${state.user_goal}${ctxExcerpt}`, 'researcher_initial');
                if (resPass.aborted)
                    return handleAbort();
            }
        }
        // ------------------------------------------------------------------
        // 2. PLANNING & REVIEW LOOP (until user_approved === true)
        // ------------------------------------------------------------------
        while (!state.plan.user_approved) {
            if (signal.aborted)
                return handleAbort();
            if (!latestPlanPayload || pendingRevisionFeedback.length > 0 || state.fsm_state === 'PLANNING') {
                activeAgentRole = rootRole;
                emitTransition('PLANNING');
                const plannerKey = state.mode === 'orchestrator' ? 'orchestrator' : 'planner';
                const plannerBinding = getBinding(plannerKey);
                eventBus.emit({
                    type: 'node_status',
                    role: rootRole,
                    status: 'active',
                    detail: 'planning...',
                    logLine: `Planning (v${state.plan.version + 1})`,
                });
                setEdge(null);
                let submittedPlan = null;
                let submittedDecision = null;
                const registry = createOrchestratorRegistry({
                    workspaceRoot: workspaceCwd,
                    onDecision: (d) => { submittedDecision = d; },
                    onDispatchExplorer: resolvedModels.explorer
                        ? async (q) => {
                            const exp = await runExplorerPass(q, `explorer_plan_${state.discovery.explorer_artifacts.length + 1}`);
                            return exp.content || '(aborted)';
                        }
                        : undefined,
                    onDispatchResearcher: state.mode === 'orchestrator' && resolvedModels.researcher
                        ? async (t) => {
                            const rr = await runResearcherPass(t, `researcher_plan_${state.discovery.researcher_artifacts.length + 1}`);
                            return rr.content || '(aborted)';
                        }
                        : undefined,
                    onSubmitPlan: (plan) => {
                        submittedPlan = plan;
                    },
                });
                const artifacts = loadDiscoveryArtifacts();
                const userMsg = environmentHeader + '\n' + buildOrchestratorPlanningUserMessage({
                    userGoal: state.user_goal,
                    workspaceDigest: treeDigest,
                    explorerArtifacts: artifacts.explorer,
                    researcherArtifacts: artifacts.researcher,
                    priorFeedback: pendingRevisionFeedback,
                    conversationContext: [conversationContext, state.ownerResolution ? `Owner resolution: ${state.ownerResolution}` : ''].filter(Boolean).join('\n'),
                });
                const session = await runRoleSession({
                    role: plannerKey,
                    binding: plannerBinding,
                    config,
                    effort,
                    systemPrompt: state.mode === 'orchestrator' ? ORCHESTRATOR_SYSTEM_PROMPT : PLANNER_SYSTEM_PROMPT,
                    userPrompt: userMsg,
                    registry,
                    workspaceCwd,
                    fileState,
                    signal,
                    llmRunner,
                    maxSteps: 14,
                    shouldStopAfterToolBatch: () => submittedPlan !== null || submittedDecision !== null,
                    onLog: (l) => eventBus.emit({ type: 'node_status', role: rootRole, status: 'active', logLine: l }),
                    onUsage: (d) => eventBus.emit({
                        type: 'node_status',
                        role: rootRole,
                        status: 'active',
                        tokensDelta: d.tokens,
                        costDeltaUsd: d.costUsd,
                    }),
                });
                recordUsage(plannerKey, rootRole, session.usage);
                if (session.aborted)
                    return handleAbort();
                const initialDecision = submittedDecision ?? (() => {
                    const parsed = extractJsonFromText(session.finalText);
                    const checked = parsed.ok ? validateOrchestratorDecision(parsed.value, { workspaceRoot: workspaceCwd }) : null;
                    return checked?.ok ? checked.value : null;
                })();
                if (initialDecision?.nextAction === 'block_needs_user') {
                    return blockForOwner(initialDecision.userQuestion, initialDecision.missingInputs);
                }
                if (initialDecision?.nextAction === 'replan')
                    submittedPlan = initialDecision.plan;
                if (!submittedPlan) {
                    const parsed = extractJsonFromText(session.finalText);
                    if (parsed.ok) {
                        const checked = validateOrchestratorPlanPayload(parsed.value, { workspaceRoot: workspaceCwd });
                        if (checked.ok)
                            submittedPlan = checked.value;
                    }
                }
                if (!submittedPlan) {
                    // One deterministic repair attempt if model returned prose instead of submit_plan
                    const repair = await runStructuredJsonRole({
                        role: plannerKey,
                        binding: plannerBinding,
                        config,
                        effort,
                        systemPrompt: state.mode === 'orchestrator' ? ORCHESTRATOR_SYSTEM_PROMPT : PLANNER_SYSTEM_PROMPT,
                        userPrompt: `${userMsg}\n\nEmit ONLY a valid JSON object matching OrchestratorPlanPayload.`,
                        registry: new (await import('../tools/registry.js')).ToolRegistry(),
                        workspaceCwd,
                        fileState,
                        signal,
                        validator: (value) => validateOrchestratorPlanPayload(value, { workspaceRoot: workspaceCwd }),
                        llmRunner,
                        maxSteps: 1,
                    });
                    recordUsage(plannerKey, rootRole, repair.usage);
                    if (repair.aborted)
                        return handleAbort();
                    if (!repair.ok) {
                        state = emitTransition('FAILED');
                        eventBus.emit({ type: 'run_finished', fsmState: 'FAILED', summary: repair.error });
                        return state;
                    }
                    submittedPlan = repair.value;
                }
                // Enforce /plan single-phase invariants
                if (state.mode === 'plan') {
                    const first = submittedPlan.phases[0];
                    submittedPlan = {
                        ...submittedPlan,
                        sizing_tier: 'small',
                        execution_strategy: 'per_plan',
                        locked_contract_paths: [],
                        integration_checks: [],
                        phases: [
                            {
                                ...first,
                                phase_id: 'P1',
                                is_phase_zero: false,
                                depends_on: [],
                            },
                        ],
                    };
                }
                submittedPlan = normalizePlan(submittedPlan);
                if (state.mode === 'orchestrator') {
                    const complexity = planningComplexity(state.user_goal, workspaceEnv.largeModules);
                    const rank = { small: 0, medium: 1, large: 2 };
                    if (rank[complexity.minimumTier] > rank[submittedPlan.sizing_tier]) {
                        submittedPlan = { ...submittedPlan, sizing_tier: complexity.minimumTier };
                    }
                }
                latestPlanPayload = submittedPlan;
                freezeContractHashes(workspaceCwd, runDir, submittedPlan.locked_contract_paths);
                pendingRevisionFeedback = [];
                const phases = buildPhasesFromPlan(submittedPlan, state.mode);
                const integrationRequired = state.mode === 'orchestrator' &&
                    (submittedPlan.sizing_tier === 'large' || submittedPlan.integration_checks.length > 0);
                state = saveRunState(runDir, {
                    ...state,
                    fsm_state: 'CLASSIFYING_TIER',
                    sizing_tier: submittedPlan.sizing_tier,
                    execution_strategy: submittedPlan.execution_strategy,
                    workspace: {
                        ...state.workspace,
                        locked_contract_paths: submittedPlan.locked_contract_paths.map((p) => normalizeRepoPath(p)),
                        scaffolded_paths: submittedPlan.scaffolded_paths,
                        authorized_test_edits: submittedPlan.authorized_test_edits,
                    },
                    plan: {
                        ...state.plan,
                        version: state.plan.version + 1,
                        reviewer_status: state.mode === 'plan' || submittedPlan.sizing_tier === 'small'
                            ? 'skipped'
                            : 'pending',
                    },
                    phases,
                    integration_verification: {
                        ...state.integration_verification,
                        required: integrationRequired,
                        status: integrationRequired ? 'pending' : 'skipped',
                        commands: [...submittedPlan.integration_checks],
                    },
                });
                const planMdAbs = writePlanMarkdown(runDir, state, submittedPlan);
                state = saveRunState(runDir, {
                    ...state,
                    plan: {
                        ...state.plan,
                        plan_md_path: planMdAbs,
                    },
                });
                eventBus.emit({
                    type: 'node_status',
                    role: rootRole,
                    status: 'active',
                    detail: `plan v${state.plan.version} (${submittedPlan.sizing_tier})`,
                    currentAction: `Submitted ${phases.length}-phase ${submittedPlan.sizing_tier} plan (v${state.plan.version})`,
                    logLine: `Plan v${state.plan.version} (${submittedPlan.sizing_tier} · ${phases.length} phase${phases.length === 1 ? '' : 's'})`,
                });
                for (const ph of phases) {
                    eventBus.emit({
                        type: 'node_status',
                        role: rootRole,
                        status: 'active',
                        logLine: `  ${ph.phase_id} · ${ph.title}`,
                    });
                }
                onStatusLog?.(`Plan v${state.plan.version} (${submittedPlan.sizing_tier}, ${phases.length} phases)`);
            }
            // Adversarial Fresh-Context Plan Review (Medium / Large in /orchestrator)
            if (state.mode === 'orchestrator' &&
                state.sizing_tier !== 'small' &&
                state.plan.reviewer_status !== 'approved' &&
                state.plan.reviewer_status !== 'skipped' &&
                state.plan.reviewer_status !== 'exhausted' &&
                latestPlanPayload) {
                emitTransition('REVIEWING_PLAN');
                setEdge({ from: rootRole, to: 'plan_reviewer', label: 'audit plan', style: 'normal' });
                eventBus.emit({
                    type: 'node_status',
                    role: 'plan_reviewer',
                    status: 'active',
                    detail: `reviewing (${state.plan.review_iterations + 1}/${state.plan.max_review_iterations})`,
                });
                const reviewerBinding = getBinding('plan_reviewer');
                activeAgentRole = 'plan_reviewer';
                const artifacts = loadDiscoveryArtifacts();
                // STRICT FRESH CONTEXT: Zero Orchestrator CoT passed!
                const reviewRes = await runStructuredJsonRole({
                    role: 'plan_reviewer',
                    binding: reviewerBinding,
                    config,
                    effort,
                    systemPrompt: PLAN_REVIEWER_SYSTEM_PROMPT,
                    userPrompt: environmentHeader + `\n## Measured Workspace Inventory\n${treeDigest}\n` +
                        `## Measured SHA-256 Provenance Manifest\n${JSON.stringify({ path: path.relative(workspaceCwd, path.join(runDir, 'baseline_hashes.json')).replace(/\\/g, '/'), files: baselineFiles })}\n` +
                        buildPlanReviewerUserMessage({
                            userGoal: state.user_goal,
                            explorerArtifacts: artifacts.explorer,
                            researcherArtifacts: artifacts.researcher,
                            plan: latestPlanPayload,
                        }),
                    registry: createPlanReviewerRegistry(),
                    workspaceCwd,
                    fileState,
                    signal,
                    validator: validatePlanReviewerOutput,
                    llmRunner,
                    maxSteps: 1,
                    onLog: (l) => eventBus.emit({
                        type: 'node_status',
                        role: 'plan_reviewer',
                        status: 'active',
                        logLine: l,
                    }),
                    onUsage: (d) => eventBus.emit({
                        type: 'node_status',
                        role: 'plan_reviewer',
                        status: 'active',
                        tokensDelta: d.tokens,
                        costDeltaUsd: d.costUsd,
                    }),
                });
                recordUsage('plan_reviewer', 'plan_reviewer', reviewRes.usage);
                if (reviewRes.aborted)
                    return handleAbort();
                if (!reviewRes.ok) {
                    state = emitTransition('FAILED');
                    eventBus.emit({ type: 'run_finished', fsmState: 'FAILED', summary: reviewRes.error });
                    return state;
                }
                const nextIter = state.plan.review_iterations + 1;
                if (reviewRes.value.verdict === 'APPROVE') {
                    state = saveRunState(runDir, {
                        ...state,
                        plan: {
                            ...state.plan,
                            review_iterations: nextIter,
                            reviewer_status: 'approved',
                            last_reviewer_defects: [],
                        },
                    });
                    eventBus.emit({
                        type: 'node_status',
                        role: 'plan_reviewer',
                        status: 'passed',
                        detail: `approved (${nextIter})`,
                        currentAction: `Approved plan v${state.plan.version}`,
                        logLine: `✓ Plan approved (${reviewRes.value.stress_test_failure_modes.length} failure modes stress-tested)`,
                    });
                }
                else {
                    const defects = [
                        ...reviewRes.value.grounding_check.ungrounded_references.map((u) => `Ungrounded reference: ${u}`),
                        ...reviewRes.value.required_revisions.map((r) => `[${r.phase_id}] ${r.defect} -> ${r.concrete_fix}`),
                    ];
                    if (nextIter < state.plan.max_review_iterations) {
                        state = saveRunState(runDir, {
                            ...state,
                            fsm_state: 'PLANNING',
                            plan: {
                                ...state.plan,
                                review_iterations: nextIter,
                                reviewer_status: 'revise',
                                last_reviewer_defects: defects,
                            },
                        });
                        pendingRevisionFeedback = defects;
                        eventBus.emit({
                            type: 'node_status',
                            role: 'plan_reviewer',
                            status: 'retrying',
                            detail: `revise (${nextIter}/${state.plan.max_review_iterations})`,
                            logLine: `Requested revisions (${defects.length})`,
                        });
                        continue;
                    }
                    state = saveRunState(runDir, {
                        ...state,
                        plan: {
                            ...state.plan,
                            review_iterations: nextIter,
                            reviewer_status: 'exhausted',
                            last_reviewer_defects: defects,
                        },
                    });
                    eventBus.emit({
                        type: 'node_status',
                        role: 'plan_reviewer',
                        status: 'escalated',
                        detail: `exhausted (${nextIter})`,
                        logLine: 'Max review iterations reached; escalating to user approval',
                    });
                }
            }
            // Human Approval Gate
            const needsUserApproval = !state.auto_approve &&
                (state.mode === 'plan' ||
                    state.sizing_tier !== 'small' ||
                    state.plan.reviewer_status === 'exhausted');
            if (needsUserApproval && ctx.onApprovePlan && latestPlanPayload) {
                emitTransition('AWAITING_USER_APPROVAL');
                setEdge(null);
                eventBus.emit({
                    type: 'node_status',
                    role: rootRole,
                    status: 'active',
                    detail: 'awaiting approval',
                });
                const decision = await ctx.onApprovePlan({
                    runId: state.run_id,
                    mode: state.mode,
                    plan: latestPlanPayload,
                    planMarkdown: readPlanMarkdown(runDir),
                    reviewerExhausted: state.plan.reviewer_status === 'exhausted',
                    reviewerDefects: state.plan.last_reviewer_defects ?? [],
                });
                if (signal.aborted || decision.action === 'cancel') {
                    return handleAbort();
                }
                if (decision.action === 'revise') {
                    pendingRevisionFeedback = [decision.feedback];
                    state = saveRunState(runDir, {
                        ...state,
                        fsm_state: 'PLANNING',
                        plan: {
                            ...state.plan,
                            reviewer_status: state.mode === 'plan' || state.sizing_tier === 'small' ? 'skipped' : 'pending',
                        },
                    });
                    continue;
                }
            }
            state = saveRunState(runDir, {
                ...state,
                plan: { ...state.plan, user_approved: true },
            });
        }
        // ------------------------------------------------------------------
        // 3. PER-PHASE EXECUTION & VERIFICATION LOOP
        // ------------------------------------------------------------------
        while (true) {
            if (signal.aborted)
                return handleAbort();
            const nextPhase = selectNextRunnablePhase(state.phases);
            if (!nextPhase) {
                break;
            }
            const phaseIdx = state.phases.findIndex((p) => p.phase_id === nextPhase.phase_id);
            let phase = state.phases[phaseIdx];
            const resumingVerifier = phase.status === 'verifying' && Boolean(phase.git_base_ref);
            const hadExistingCoderSession = Boolean(phase.coder_session_id);
            let isResumingInProgressPhase = false;
            if (!phase.git_base_ref) {
                const baseRef = await captureCheckpoint(workspaceCwd, runDir, state.workspace.vcs_mode, `${phase.phase_id}_base`);
                phase = {
                    ...phase,
                    status: 'in_progress',
                    git_base_ref: baseRef,
                    coder_session_id: phase.coder_session_id ?? `coder_${phase.phase_id}_${Date.now()}`,
                };
            }
            else {
                isResumingInProgressPhase = !resumingVerifier;
                phase = {
                    ...phase,
                    status: resumingVerifier ? 'verifying' : 'in_progress',
                    coder_session_id: phase.coder_session_id ?? `coder_${phase.phase_id}_${Date.now()}`,
                };
            }
            const updatePhase = (updated) => {
                phase = updated;
                state = saveRunState(runDir, {
                    ...state,
                    active_phase_id: updated.phase_id,
                    phases: state.phases.map((p) => (p.phase_id === updated.phase_id ? updated : p)),
                });
            };
            updatePhase(phase);
            if (!resumingVerifier) {
                emitTransition('EXECUTING_PHASE', {
                    phaseIndex: phase.index + 1,
                    phaseTotal: state.phases.length,
                    activePhaseId: phase.phase_id,
                    activePhaseTitle: phase.title,
                });
            }
            const coderKey = state.mode === 'orchestrator' ? 'coder' : 'executor';
            const coderBinding = getBinding(coderKey);
            const coderSessionKey = phase.coder_session_id;
            let warmMessages = warmCoderSessions.get(coderSessionKey);
            let hydratedFromDisk = false;
            if (!warmMessages && isResumingInProgressPhase && hadExistingCoderSession) {
                const persisted = loadCoderSessionMessages(runDir, phase.phase_id);
                if (persisted && persisted.length > 1) {
                    warmMessages = persisted;
                    warmCoderSessions.set(coderSessionKey, warmMessages);
                    hydratedFromDisk = true;
                }
            }
            if (!warmMessages) {
                warmMessages = [{ role: 'system', content: CODER_SYSTEM_PROMPT }];
                warmCoderSessions.set(coderSessionKey, warmMessages);
            }
            let pendingCoderPrompt = environmentHeader + '\n' + buildCoderPhaseUserMessage({
                userGoal: state.user_goal,
                phase,
                planMarkdown: readPlanMarkdown(runDir),
                decisionsMarkdown: readDecisionsMarkdown(runDir),
                workspaceDigest: treeDigest,
                lockedContractPaths: state.workspace.locked_contract_paths,
            });
            if (isResumingInProgressPhase && phase.git_base_ref) {
                const partialDiff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, phase.git_base_ref);
                const cp = loadContinuationCheckpoint(runDir);
                if (partialDiff.changedFiles.length > 0 || cp || hydratedFromDisk) {
                    const continuationBlock = [
                        '## Continuation Context (Resumed After Interruption)',
                        cp
                            ? `- Last checkpointed action (${cp.updatedAt}): ${cp.lastAction}`
                            : '- Resuming phase from persisted state.',
                        ...(cp && cp.recentActions.length > 0
                            ? ['- Recent completed steps:', ...cp.recentActions.slice(-6).map((a) => `  - ${a}`)]
                            : []),
                        ...(partialDiff.changedFiles.length > 0
                            ? [
                                `- Files already created/modified on disk since phase start: ${partialDiff.changedFiles.join(', ')}`,
                                '- Inspect existing files with `read` before continuing; do not redo finished work.',
                            ]
                            : []),
                    ].join('\n');
                    pendingCoderPrompt = hydratedFromDisk
                        ? `${continuationBlock}\n\nContinue implementing ${phase.phase_id} (${phase.title}) from where you left off without repeating completed work. Run all deterministic checks and call \`pass_over\` when ready.`
                        : `${continuationBlock}\n\n${pendingCoderPrompt}`;
                    eventBus.emit({
                        type: 'node_status',
                        role: coderRole,
                        status: 'active',
                        currentAction: `Resuming ${phase.phase_id} from checkpoint`,
                        logLine: `◌ Resuming ${phase.phase_id} (${partialDiff.changedFiles.length} file(s) on disk${hydratedFromDisk ? ', warm session restored' : ''})`,
                    });
                }
            }
            if (state.ownerResolution)
                pendingCoderPrompt += `\n\n## Owner Resolution\n${state.ownerResolution}`;
            let phaseFinished = false;
            let skipCoderForVerifierResume = resumingVerifier;
            while (!phaseFinished) {
                if (signal.aborted)
                    return handleAbort();
                let passOverPayload = null;
                let escalatedPayload = null;
                if (skipCoderForVerifierResume) {
                    skipCoderForVerifierResume = false;
                    activeAgentRole = 'verifier';
                    eventBus.emit({
                        type: 'node_status',
                        role: 'verifier',
                        status: 'active',
                        currentAction: `Resuming verification for ${phase.phase_id}…`,
                        logLine: `◌ Resuming verification directly on Verifier for ${phase.phase_id}`,
                    });
                }
                else {
                    if (checkBudgetBreaker())
                        return state;
                    activeAgentRole = coderRole;
                    setEdge({
                        from: rootRole,
                        to: coderRole,
                        label: `${phase.phase_id}`,
                        style: phase.local_retry_count > 0 ? 'retry' : 'normal',
                    }, { retryCount: phase.local_retry_count, maxRetries: phase.max_local_retries });
                    eventBus.emit({
                        type: 'node_status',
                        role: coderRole,
                        status: phase.local_retry_count > 0 ? 'retrying' : 'active',
                        detail: phase.local_retry_count > 0
                            ? `fixing (${phase.local_retry_count}/${phase.max_local_retries})`
                            : `editing ${phase.phase_id}...`,
                        logLine: `Coder turn for ${phase.phase_id} (attempt ${phase.attempt_history.length + 1})`,
                    });
                    const coderRegistry = createCoderRegistry({
                        onPassOver: (p) => {
                            passOverPayload = p;
                        },
                        onEscalateBlocker: (e) => {
                            escalatedPayload = e;
                        },
                    });
                    if (phase.kind === 'read_only') {
                        const allowed = new Set([...createExplorerRegistry().listAll().map((tool) => tool.name), 'pass_over', 'escalate_blocker']);
                        for (const tool of coderRegistry.listAll())
                            if (!allowed.has(tool.name))
                                coderRegistry.unregister(tool.name);
                    }
                    const recentCheckpointActions = [];
                    const coderRes = await runRoleSession({
                        role: coderKey,
                        binding: coderBinding,
                        config,
                        effort,
                        systemPrompt: CODER_SYSTEM_PROMPT,
                        userPrompt: pendingCoderPrompt,
                        warmMessages,
                        registry: coderRegistry,
                        workspaceCwd,
                        fileState,
                        signal,
                        llmRunner,
                        maxSteps: 20,
                        shouldStopAfterToolBatch: () => passOverPayload !== null || escalatedPayload !== null,
                        onBeforeFileMutate,
                        onStepCheckpoint: (summary) => {
                            recentCheckpointActions.push(summary);
                            if (recentCheckpointActions.length > 10)
                                recentCheckpointActions.shift();
                            saveContinuationCheckpoint(runDir, {
                                updatedAt: new Date().toISOString(),
                                activeRole: coderRole,
                                phaseId: phase.phase_id,
                                lastAction: summary,
                                recentActions: [...recentCheckpointActions],
                                ...(sessionId ? { sessionId } : {}),
                            });
                        },
                        onMessagesUpdated: (msgs) => {
                            saveCoderSessionMessages(runDir, phase.phase_id, msgs);
                        },
                        onToolOutput: ({ output }) => eventBus.emit({
                            type: 'node_status',
                            role: coderRole,
                            status: 'active',
                            outputText: output,
                        }),
                        onLog: (l) => eventBus.emit({ type: 'node_status', role: coderRole, status: 'active', logLine: l }),
                        onUsage: (d) => eventBus.emit({
                            type: 'node_status',
                            role: coderRole,
                            status: 'active',
                            tokensDelta: d.tokens,
                            costDeltaUsd: d.costUsd,
                        }),
                    });
                    recordUsage(coderKey, coderRole, coderRes.usage);
                    if (coderRes.aborted)
                        return handleAbort();
                }
                // Compute pre-check diff for escalation / locked contract guard BEFORE running checks
                const preCheckDiff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, phase.git_base_ref);
                // 3a. Coder invoked escalate_blocker
                if (escalatedPayload !== null) {
                    const esc = escalatedPayload;
                    const attemptRec = {
                        attempt: phase.attempt_history.length + 1,
                        timestamp: new Date().toISOString(),
                        diff_sha256: preCheckDiff.diffSha256,
                        changed_files: preCheckDiff.changedFiles,
                        changed_lines: preCheckDiff.changedLines,
                        lines_added: preCheckDiff.linesAdded, lines_deleted: preCheckDiff.linesDeleted,
                        deterministic_passed: false,
                        error_signature_sha256: hashErrorSignature(esc.reason),
                        verifier_tier: 'skipped',
                        verifier_verdict: 'CODER_ESCALATED',
                        summary: esc.reason,
                    };
                    updatePhase({
                        ...phase,
                        status: 'escalated',
                        attempt_history: [...phase.attempt_history, attemptRec],
                    });
                    setEdge({ from: coderRole, to: rootRole, label: 'escalate', style: 'escalate' });
                    eventBus.emit({
                        type: 'node_status',
                        role: coderRole,
                        status: 'escalated',
                        detail: 'escalated blocker',
                        logLine: `Escalated: ${esc.reason}`,
                    });
                    const escResult = await handleEscalation({
                        reason: esc.reason,
                        affectedContracts: esc.affected_contracts,
                        suggestedChange: esc.suggested_change,
                        phase,
                    });
                    if (escResult === 'aborted')
                        return handleAbort();
                    if (escResult === 'blocked')
                        return state;
                    phaseFinished = true;
                    break;
                }
                // 3b. Silent Locked Contract Drift Check BEFORE Verifier even runs
                const contractViolations = phase.is_phase_zero
                    ? []
                    : checkLockedContractViolations(preCheckDiff.changedFiles, state.workspace.locked_contract_paths, unlockedContracts);
                if (contractViolations.length > 0) {
                    const reason = `Coder modified locked Phase 0 contract path(s) without approved escalation: ${contractViolations.join(', ')}`;
                    const attemptRec = {
                        attempt: phase.attempt_history.length + 1,
                        timestamp: new Date().toISOString(),
                        diff_sha256: preCheckDiff.diffSha256,
                        changed_files: preCheckDiff.changedFiles,
                        changed_lines: preCheckDiff.changedLines,
                        lines_added: preCheckDiff.linesAdded, lines_deleted: preCheckDiff.linesDeleted,
                        locked_contract_violated: true,
                        deterministic_passed: false,
                        error_signature_sha256: hashErrorSignature(reason),
                        verifier_tier: 'skipped',
                        verifier_verdict: 'ARCHITECTURAL_FAIL',
                        summary: reason,
                    };
                    updatePhase({
                        ...phase,
                        status: 'escalated',
                        attempt_history: [...phase.attempt_history, attemptRec],
                    });
                    eventBus.emit({
                        type: 'node_status',
                        role: coderRole,
                        status: 'escalated',
                        detail: 'contract violation',
                        logLine: reason,
                    });
                    const escResult = await handleEscalation({
                        reason,
                        affectedContracts: contractViolations,
                        suggestedChange: 'Unlock only required paths or revert edits to locked contracts.',
                        phase,
                    });
                    if (escResult === 'aborted')
                        return handleAbort();
                    if (escResult === 'blocked')
                        return state;
                    phaseFinished = true;
                    break;
                }
                // 3c. Harness Deterministic Self-Check Gate
                emitTransition('VERIFYING_PHASE', {
                    phaseIndex: phase.index + 1,
                    phaseTotal: state.phases.length,
                    activePhaseId: phase.phase_id,
                    activePhaseTitle: phase.title,
                });
                const noOp = phase.kind === 'mutation' &&
                    !hasSourceOrTestChanges(preCheckDiff);
                const baselineViolations = provenanceFailures();
                const guardFailures = [
                    ...(noOp ? ['NO_OP_PHASE: mutation phases must produce source or test changes; use kind=read_only for audits.'] : []),
                    ...baselineViolations.map((p) => `LEGACY_MUTATION: unauthorized test/contract edit: ${p}\n${preCheckDiff.diffText
                        .split(/(?=^diff --git |^--- )/m).filter((chunk) => chunk.includes(p)).join('\n').slice(0, 8000)}`),
                ];
                const detOutputs = guardFailures.length ? guardFailures.map((failure) => ({
                    command: failure.split(':')[0], exitCode: 1, stdout: '', stderr: failure,
                    passed: false, durationMs: 0, aborted: false,
                })) : await runDeterministicChecks(workspaceChecks(phase.deterministic_checks), workspaceCwd, signal);
                for (const d of detOutputs) {
                    const detOut = [d.stdout, d.stderr].filter((s) => s.trim()).join('\n').trim();
                    eventBus.emit({
                        type: 'node_status',
                        role: coderRole,
                        status: 'active',
                        logLine: `${d.passed ? '✓' : '✕'} check: ${d.command} (exit=${d.exitCode}, ${d.durationMs}ms)`,
                        ...(detOut ? { outputText: detOut } : {}),
                    });
                }
                if (signal.aborted || detOutputs.some((o) => o.aborted)) {
                    return handleAbort();
                }
                const detFailed = detOutputs.filter((o) => !o.passed);
                const detPassed = detFailed.length === 0;
                if (!detPassed) {
                    const combinedErr = detFailed
                        .map((f) => `${f.command} (exit ${f.exitCode})\n${f.stdout}\n${f.stderr}`)
                        .join('\n---\n');
                    const errSig = hashErrorSignature(combinedErr);
                    const breaker = evaluateCircuitBreaker({
                        breaker: state.circuit_breaker,
                        attemptHistory: phase.attempt_history,
                        diffSha256: preCheckDiff.diffSha256,
                        errorSignatureSha256: errSig,
                        totalTokensUsed: totalTokensFromTelemetry(state),
                    });
                    const attemptRec = {
                        attempt: phase.attempt_history.length + 1,
                        timestamp: new Date().toISOString(),
                        diff_sha256: preCheckDiff.diffSha256,
                        changed_files: preCheckDiff.changedFiles,
                        changed_lines: preCheckDiff.changedLines,
                        lines_added: preCheckDiff.linesAdded, lines_deleted: preCheckDiff.linesDeleted,
                        deterministic_passed: false,
                        error_signature_sha256: errSig,
                        verifier_tier: 'skipped',
                        verifier_verdict: breaker.tripped ? 'CIRCUIT_BREAKER' : 'LOCAL_FAIL',
                        summary: detFailed.map((f) => `${f.command}: exit ${f.exitCode}`).join('; '),
                    };
                    const detFailureDetails = detFailed.map((f) => ({
                        command: f.command,
                        exitCode: f.exitCode,
                        output: `${f.stdout}\n${f.stderr}`.trim(),
                    }));
                    if (breaker.tripped || phase.local_retry_count >= phase.max_local_retries) {
                        state = saveRunState(runDir, {
                            ...state,
                            circuit_breaker: breaker.tripped
                                ? { ...state.circuit_breaker, tripped: true, trip_reason: breaker.detail }
                                : state.circuit_breaker,
                        });
                        updatePhase({
                            ...phase,
                            status: 'escalated',
                            attempt_history: [...phase.attempt_history, attemptRec],
                        });
                        const escReason = breaker.tripped
                            ? `Circuit breaker tripped: ${breaker.detail}`
                            : `Deterministic checks failed after ${phase.max_local_retries} retries: ${attemptRec.summary}`;
                        const escResult = await handleEscalation({
                            reason: escReason,
                            affectedContracts: [],
                            suggestedChange: 'Inspect failing deterministic checks and adjust plan or contracts.',
                            phase,
                            deterministicFailures: detFailureDetails,
                        });
                        if (escResult === 'aborted')
                            return handleAbort();
                        if (escResult === 'blocked')
                            return state;
                        phaseFinished = true;
                        break;
                    }
                    updatePhase({
                        ...phase,
                        status: 'in_progress',
                        local_retry_count: phase.local_retry_count + 1,
                        attempt_history: [...phase.attempt_history, attemptRec],
                    });
                    pendingCoderPrompt = buildCoderRetryUserMessage({
                        attempt: phase.attempt_history.length + 1,
                        defects: [],
                        deterministicFailures: detFailureDetails,
                    });
                    continue;
                }
                // Recompute ground-truth diff AFTER deterministic checks so side effects/cleanups are reflected
                const diff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, phase.git_base_ref);
                // Gate side effects can remove a mutation or edit legacy tests after the first guard.
                if ((phase.kind === 'mutation' && !hasSourceOrTestChanges(diff)) ||
                    provenanceFailures().length > 0) {
                    return blockForOwner('Deterministic gates removed the mutation or changed frozen tests/contracts. Inspect the gate side effects.');
                }
                // 3d. Deterministic Autoclassify Router
                const route = classifyVerifierTier({
                    mode: state.mode,
                    verifierModelConfigured: state.mode === 'orchestrator' ? true : Boolean(resolvedModels.verifier),
                    sizingTier: state.sizing_tier,
                    isPhaseZero: phase.is_phase_zero,
                    isIntegrationPass: false,
                    retryCount: phase.local_retry_count,
                    changedFiles: diff.changedFiles,
                    changedLines: diff.changedLines,
                    productionChangedLines: diff.productionChangedLines,
                    diffText: diff.diffText,
                    lockedContractPaths: state.workspace.locked_contract_paths,
                    deterministicPassed: detPassed,
                    mediumFirst: true,
                    priorMediumRejection: phase.attempt_history.some((a) => a.verifier_tier === 'medium' && a.verifier_verdict !== 'PASS'),
                });
                setEdge({ from: coderRole, to: 'verifier', label: 'diff + tests', style: 'diff' }, {
                    retryCount: phase.local_retry_count,
                    maxRetries: phase.max_local_retries,
                    verifierTier: route.tier,
                });
                if (route.tier === 'skipped') {
                    const verifiedRef = await captureCheckpoint(workspaceCwd, runDir, state.workspace.vcs_mode, `${phase.phase_id}_verified`);
                    const attemptRec = {
                        attempt: phase.attempt_history.length + 1,
                        timestamp: new Date().toISOString(),
                        diff_sha256: diff.diffSha256,
                        changed_files: diff.changedFiles,
                        changed_lines: diff.changedLines,
                        lines_added: diff.linesAdded, lines_deleted: diff.linesDeleted,
                        deterministic_passed: true,
                        error_signature_sha256: null,
                        verifier_tier: 'skipped',
                        verifier_routing_reasons: route.reasons,
                        verifier_verdict: 'PASS',
                        summary: `Verifier skipped (${route.reasons.join(', ')})`,
                    };
                    updatePhase({
                        ...phase,
                        status: 'verified',
                        git_verified_ref: verifiedRef,
                        coder_session_id: null,
                        attempt_history: [...phase.attempt_history, attemptRec],
                    });
                    warmCoderSessions.delete(coderSessionKey);
                    refreezeVerifiedPhase(phase);
                    eventBus.emit({
                        type: 'node_status',
                        role: coderRole,
                        status: 'passed',
                        detail: `${phase.phase_id} done`,
                    });
                    eventBus.emit({
                        type: 'node_status',
                        role: 'verifier',
                        status: 'skipped',
                        detail: 'skipped (trivial)',
                    });
                    phaseFinished = true;
                    break;
                }
                const verifierKey = state.mode === 'plan'
                    ? 'verifier'
                    : route.tier === 'high'
                        ? 'verifier_high'
                        : 'verifier_medium';
                const verifierBinding = getBinding(verifierKey);
                activeAgentRole = 'verifier';
                updatePhase({ ...phase, status: 'verifying' });
                emitTransition('VERIFYING_PHASE', {
                    phaseIndex: phase.index + 1,
                    phaseTotal: state.phases.length,
                    activePhaseId: phase.phase_id,
                    activePhaseTitle: phase.title,
                });
                saveContinuationCheckpoint(runDir, {
                    updatedAt: new Date().toISOString(),
                    activeRole: 'verifier',
                    phaseId: phase.phase_id,
                    lastAction: `Verifying ${phase.phase_id}`,
                    recentActions: [],
                    ...(sessionId ? { sessionId } : {}),
                });
                eventBus.emit({
                    type: 'node_status',
                    role: coderRole,
                    status: 'passed',
                    detail: `awaiting verifier`,
                    currentAction: `Handed off ${phase.phase_id} to Verifier`,
                });
                eventBus.emit({
                    type: 'node_status',
                    role: 'verifier',
                    status: 'active',
                    modelAlias: verifierBinding.modelRef.modelId,
                    detail: `auditing (${route.tier.toUpperCase()})`,
                    currentAction: `Auditing ${phase.phase_id} (${route.tier.toUpperCase()})…`,
                    logLine: `◌ Auditing ${phase.phase_id} (${route.tier.toUpperCase()}: ${route.reasons.join(', ')})`,
                });
                // STRICT FRESH CONTEXT: zero Coder history, harness-computed diff & outputs only
                const retryCtx = extractRetryBlockingDefects(phase);
                const isRetryLocked = retryCtx.priorDefects.length > 0;
                let fixDiff = null;
                if (isRetryLocked && retryCtx.priorAttemptRef) {
                    try {
                        fixDiff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, retryCtx.priorAttemptRef);
                    }
                    catch {
                        fixDiff = null;
                    }
                }
                const verifierPrompt = buildVerifierUserMessage({
                    planMarkdown: readPlanMarkdown(runDir),
                    workspaceDigest: ctx.initialTreeDigest,
                    verificationScope: 'PHASE',
                    state,
                    phase,
                    decisionsMarkdown: readDecisionsMarkdown(runDir),
                    diffStat: diff.statSummary,
                    diffText: diff.diffText,
                    diffTruncated: diff.truncated,
                    excludedStatLines: diff.excludedStatLines,
                    deterministicOutputs: detOutputs.map((o) => ({
                        command: o.command,
                        exitCode: o.exitCode,
                        stdout: o.stdout,
                        stderr: o.stderr,
                    })),
                    coderNotes: passOverPayload?.notes_for_verifier,
                    attemptNumber: retryCtx.attemptNumber,
                    priorBlockingDefects: retryCtx.priorDefects,
                    ...(fixDiff
                        ? {
                            fixDiffStat: fixDiff.statSummary,
                            fixDiffText: fixDiff.diffText,
                            fixDiffTruncated: fixDiff.truncated,
                        }
                        : {}),
                });
                const verRes = await runStructuredJsonRole({
                    role: 'verifier',
                    binding: verifierBinding,
                    config,
                    effort,
                    systemPrompt: VERIFIER_SYSTEM_PROMPT,
                    userPrompt: verifierPrompt,
                    registry: createVerifierRegistry(),
                    workspaceCwd,
                    fileState,
                    signal,
                    validator: validateVerifierOutput,
                    llmRunner,
                    maxSteps: 5,
                    onLog: (l) => eventBus.emit({ type: 'node_status', role: 'verifier', status: 'active', logLine: l }),
                    onUsage: (d) => eventBus.emit({
                        type: 'node_status',
                        role: 'verifier',
                        status: 'active',
                        tokensDelta: d.tokens,
                        costDeltaUsd: d.costUsd,
                    }),
                });
                recordUsage(verifierKey, 'verifier', verRes.usage);
                if (verRes.aborted)
                    return handleAbort();
                if (!verRes.ok) {
                    state = emitTransition('FAILED');
                    eventBus.emit({ type: 'run_finished', fsmState: 'FAILED', summary: verRes.error });
                    return state;
                }
                const verdict = verRes.value;
                const effectiveBlockingDefects = filterEffectiveBlockingDefects(verdict.defects, isRetryLocked ? retryCtx.priorDefects : null);
                const hasBlockingDefect = effectiveBlockingDefects.length > 0;
                const effectivePass = !hasBlockingDefect && (verdict.verdict === 'PASS' || isRetryLocked || verdict.defects.length > 0);
                if (effectivePass) {
                    const verifiedRef = await captureCheckpoint(workspaceCwd, runDir, state.workspace.vcs_mode, `${phase.phase_id}_verified`, signal);
                    const warningCount = verdict.defects.length;
                    const attemptRec = {
                        attempt: phase.attempt_history.length + 1,
                        timestamp: new Date().toISOString(),
                        diff_sha256: diff.diffSha256,
                        changed_files: diff.changedFiles,
                        changed_lines: diff.changedLines,
                        lines_added: diff.linesAdded, lines_deleted: diff.linesDeleted,
                        deterministic_passed: true,
                        error_signature_sha256: null,
                        verifier_tier: route.tier,
                        verifier_routing_reasons: route.reasons,
                        verifier_verdict: 'PASS',
                        summary: warningCount > 0
                            ? `Verified cleanly (${warningCount} non-blocking advisory/warning(s))`
                            : 'Verified cleanly',
                    };
                    updatePhase({
                        ...phase,
                        status: 'verified',
                        git_verified_ref: verifiedRef,
                        coder_session_id: null,
                        attempt_history: [...phase.attempt_history, attemptRec],
                    });
                    warmCoderSessions.delete(coderSessionKey);
                    if (phase.is_phase_zero || state.workspace.scaffolded_paths?.some((p) => p.owner_phase_id === phase.phase_id)) {
                        const downstreamOwned = new Set(state.phases
                            .filter((p) => p.phase_id !== phase.phase_id && p.status !== 'verified' && p.status !== 'skipped')
                            .flatMap((p) => p.owned_paths.map((p) => normalizeRepoPath(p))));
                        const safeLocks = [...(phase.is_phase_zero ? phase.owned_paths : []),
                            ...(state.workspace.scaffolded_paths ?? []).filter((p) => p.owner_phase_id === phase.phase_id).map((p) => p.path)]
                            .map((p) => normalizeRepoPath(p))
                            .filter((p) => !downstreamOwned.has(p) &&
                            !containsUnimplementedStub(workspaceCwd, p));
                        state = saveRunState(runDir, {
                            ...state,
                            workspace: {
                                ...state.workspace,
                                locked_contract_paths: [...new Set([...state.workspace.locked_contract_paths, ...safeLocks])],
                            },
                        });
                        freezeContractHashes(workspaceCwd, runDir, safeLocks);
                    }
                    refreezeVerifiedPhase(phase);
                    eventBus.emit({
                        type: 'node_status',
                        role: coderRole,
                        status: 'passed',
                        detail: `${phase.phase_id} verified`,
                    });
                    eventBus.emit({
                        type: 'node_status',
                        role: 'verifier',
                        status: 'passed',
                        detail: 'PASS',
                        currentAction: `${phase.phase_id} verified cleanly`,
                        logLine: `✓ Verification PASS — ${verdict.criteria_audit.filter((c) => c.status === 'met').length}/${verdict.criteria_audit.length || 1} criteria met`,
                    });
                    phaseFinished = true;
                    break;
                }
                if (verdict.verdict === 'ARCHITECTURAL_FAIL') {
                    const reason = verdict.escalation_reason || 'Verifier returned ARCHITECTURAL_FAIL.';
                    const attemptRec = {
                        attempt: phase.attempt_history.length + 1,
                        timestamp: new Date().toISOString(),
                        diff_sha256: diff.diffSha256,
                        changed_files: diff.changedFiles,
                        changed_lines: diff.changedLines,
                        lines_added: diff.linesAdded, lines_deleted: diff.linesDeleted,
                        deterministic_passed: true,
                        error_signature_sha256: hashErrorSignature(reason),
                        verifier_tier: route.tier,
                        verifier_routing_reasons: route.reasons,
                        verifier_verdict: 'ARCHITECTURAL_FAIL',
                        summary: reason,
                        ...(effectiveBlockingDefects.length > 0
                            ? { blocking_defects: effectiveBlockingDefects }
                            : {}),
                    };
                    updatePhase({
                        ...phase,
                        status: 'escalated',
                        attempt_history: [...phase.attempt_history, attemptRec],
                    });
                    setEdge({ from: 'verifier', to: rootRole, label: 'arch fail', style: 'escalate' });
                    eventBus.emit({
                        type: 'node_status',
                        role: 'verifier',
                        status: 'escalated',
                        detail: 'ARCH FAIL',
                        logLine: reason,
                    });
                    const escResult = await handleEscalation({
                        reason,
                        affectedContracts: state.workspace.locked_contract_paths,
                        suggestedChange: effectiveBlockingDefects.map((d) => `${d.location}: ${d.required_fix}`).join('; ') ||
                            verdict.defects.map((d) => `${d.location}: ${d.required_fix}`).join('; ') ||
                            'Revise phase contracts and plan.',
                        phase,
                        recentDefects: effectiveBlockingDefects.length > 0 ? effectiveBlockingDefects : verdict.defects,
                    });
                    if (escResult === 'aborted')
                        return handleAbort();
                    if (escResult === 'blocked')
                        return state;
                    phaseFinished = true;
                    break;
                }
                // LOCAL_FAIL -> Circuit Breaker check + warm Coder retry
                const retryDefects = effectiveBlockingDefects.length > 0 ? effectiveBlockingDefects : verdict.defects;
                const defectText = retryDefects
                    .map((d) => `${d.category}:${d.location}:${d.description}`)
                    .join('\n');
                const errSig = hashErrorSignature(defectText || 'LOCAL_FAIL');
                const breaker = evaluateCircuitBreaker({
                    breaker: state.circuit_breaker,
                    attemptHistory: phase.attempt_history,
                    diffSha256: diff.diffSha256,
                    errorSignatureSha256: errSig,
                    totalTokensUsed: totalTokensFromTelemetry(state),
                });
                const attemptNum = phase.attempt_history.length + 1;
                let attemptRef = null;
                if (!breaker.tripped && phase.local_retry_count < phase.max_local_retries) {
                    try {
                        attemptRef = await captureCheckpoint(workspaceCwd, runDir, state.workspace.vcs_mode, `${phase.phase_id}_attempt_${attemptNum}`, signal);
                    }
                    catch {
                        attemptRef = null;
                    }
                }
                const attemptRec = {
                    attempt: attemptNum,
                    timestamp: new Date().toISOString(),
                    diff_sha256: diff.diffSha256,
                    changed_files: diff.changedFiles,
                    changed_lines: diff.changedLines,
                    lines_added: diff.linesAdded, lines_deleted: diff.linesDeleted,
                    deterministic_passed: true,
                    error_signature_sha256: errSig,
                    verifier_tier: route.tier,
                    verifier_routing_reasons: route.reasons,
                    verifier_verdict: breaker.tripped ? 'CIRCUIT_BREAKER' : 'LOCAL_FAIL',
                    summary: `${retryDefects.length} defect(s)`,
                    blocking_defects: retryDefects,
                    attempt_ref: attemptRef,
                };
                if (breaker.tripped || phase.local_retry_count >= phase.max_local_retries) {
                    state = saveRunState(runDir, {
                        ...state,
                        circuit_breaker: breaker.tripped
                            ? { ...state.circuit_breaker, tripped: true, trip_reason: breaker.detail }
                            : state.circuit_breaker,
                    });
                    updatePhase({
                        ...phase,
                        status: 'escalated',
                        attempt_history: [...phase.attempt_history, attemptRec],
                    });
                    eventBus.emit({
                        type: 'node_status',
                        role: 'verifier',
                        status: 'failed',
                        detail: breaker.tripped ? 'CIRCUIT BREAKER' : 'RETRIES EXHAUSTED',
                        logLine: breaker.detail ?? 'Local retry budget exhausted',
                    });
                    const escResult = await handleEscalation({
                        reason: breaker.detail ??
                            `Local retry budget (${phase.max_local_retries}) exhausted on ${phase.phase_id}.`,
                        affectedContracts: [],
                        suggestedChange: retryDefects.map((d) => d.required_fix).join('; ') || 'Replan phase.',
                        phase,
                        recentDefects: retryDefects,
                    });
                    if (escResult === 'aborted')
                        return handleAbort();
                    if (escResult === 'blocked')
                        return state;
                    phaseFinished = true;
                    break;
                }
                // Route defects directly back to the SAME warm Coder session
                updatePhase({
                    ...phase,
                    status: 'in_progress',
                    local_retry_count: phase.local_retry_count + 1,
                    attempt_history: [...phase.attempt_history, attemptRec],
                });
                setEdge({ from: 'verifier', to: coderRole, label: `fix (${phase.local_retry_count}/${phase.max_local_retries})`, style: 'retry' }, { retryCount: phase.local_retry_count, maxRetries: phase.max_local_retries, verifierTier: route.tier });
                eventBus.emit({
                    type: 'node_status',
                    role: 'verifier',
                    status: 'retrying',
                    detail: `LOCAL_FAIL (${retryDefects.length})`,
                    currentAction: `Returned ${retryDefects.length} defect(s) to ${coderRole}`,
                    logLine: `✕ Verification LOCAL_FAIL: ${retryDefects
                        .slice(0, 3)
                        .map((d) => `${d.id} [${d.location}] ${d.description}`)
                        .join(' | ') || 'see defects'}`,
                });
                pendingCoderPrompt = buildCoderRetryUserMessage({
                    attempt: phase.attempt_history.length + 1,
                    defects: retryDefects,
                    deterministicFailures: [],
                });
            }
        }
        // ------------------------------------------------------------------
        // 4. FINAL INTEGRATION VERIFICATION
        // ------------------------------------------------------------------
        if (state.integration_verification.required) {
            if (signal.aborted)
                return handleAbort();
            let priorIntegrationDefects = state.integration_verification.blocking_defects ?? [];
            let priorIntegrationRef = state.integration_verification.attempt_ref ?? null;
            if (state.integration_verification.blocking_defects === undefined &&
                state.integration_verification.retries > 0 &&
                state.integration_verification.last_report_path) {
                try {
                    const prevRaw = readArtifactText(workspaceCwd, state.integration_verification.last_report_path);
                    if (prevRaw) {
                        const parsedPrev = validateVerifierOutput(JSON.parse(prevRaw));
                        if (parsedPrev.ok) {
                            priorIntegrationDefects = parsedPrev.value.defects.filter((d) => d.severity === 'blocking');
                        }
                    }
                }
                catch {
                    priorIntegrationDefects = [];
                }
            }
            while (state.integration_verification.required) {
                if (checkBudgetBreaker())
                    return state;
                emitTransition('INTEGRATION_VERIFYING');
                const intOutputs = await runDeterministicChecks(workspaceChecks(state.integration_verification.commands), workspaceCwd, signal);
                if (signal.aborted || intOutputs.some((o) => o.aborted)) {
                    return handleAbort();
                }
                for (const p of provenanceFailures())
                    intOutputs.push({ command: 'LEGACY_MUTATION',
                        exitCode: 1, stdout: '', stderr: `Unauthorized test/contract edit: ${p}`,
                        passed: false, durationMs: 0, aborted: false });
                const integrationFailure = intOutputs.filter((o) => !o.passed);
                if (integrationFailure.length) {
                    const signature = hashErrorSignature(integrationFailure.map((o) => `${o.command} (exit ${o.exitCode})\n${o.stdout}\n${o.stderr}`).join('\n'));
                    const previousSignature = state.blockerSignatures?.at(-1);
                    state = saveRunState(runDir, { ...state,
                        integration_verification: { ...state.integration_verification,
                            deterministic_bounce_count: (state.integration_verification.deterministic_bounce_count ?? 0) + 1 },
                        blockerSignatures: [...(state.blockerSignatures ?? []), signature] });
                    if (previousSignature === signature)
                        return blockForOwner('Repeated deterministic integration prerequisite: ' + integrationFailure.map((o) => o.stderr || o.command).join('\n'));
                }
                else if (state.blockerSignatures?.length) {
                    state = saveRunState(runDir, { ...state, blockerSignatures: [] });
                }
                const fullDiff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, state.workspace.run_base_ref);
                const intRetryLocked = state.integration_verification.retries > 0 && priorIntegrationDefects.length > 0;
                let intFixDiff = null;
                if (intRetryLocked && priorIntegrationRef) {
                    try {
                        intFixDiff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, priorIntegrationRef);
                    }
                    catch {
                        intFixDiff = null;
                    }
                }
                const verifierHigh = getBinding('verifier_high');
                activeAgentRole = 'verifier';
                setEdge({ from: rootRole, to: 'verifier', label: 'integration audit', style: 'diff' }, { verifierTier: 'high' });
                eventBus.emit({
                    type: 'node_status',
                    role: 'verifier',
                    status: 'active',
                    modelAlias: verifierHigh.modelRef.modelId,
                    detail: 'integration (HIGH)',
                });
                const intPrompt = buildVerifierUserMessage({
                    planMarkdown: readPlanMarkdown(runDir),
                    workspaceDigest: ctx.initialTreeDigest,
                    verificationScope: 'INTEGRATION',
                    state,
                    decisionsMarkdown: readDecisionsMarkdown(runDir),
                    diffStat: fullDiff.statSummary,
                    diffText: fullDiff.diffText,
                    diffTruncated: fullDiff.truncated,
                    excludedStatLines: fullDiff.excludedStatLines,
                    deterministicOutputs: intOutputs.map((o) => ({
                        command: o.command,
                        exitCode: o.exitCode,
                        stdout: o.stdout,
                        stderr: o.stderr,
                    })),
                    attemptNumber: state.integration_verification.retries + 1,
                    priorBlockingDefects: priorIntegrationDefects,
                    ...(intFixDiff
                        ? {
                            fixDiffStat: intFixDiff.statSummary,
                            fixDiffText: intFixDiff.diffText,
                            fixDiffTruncated: intFixDiff.truncated,
                        }
                        : {}),
                });
                const intVer = intOutputs.some((o) => !o.passed)
                    ? { ok: false, aborted: false, error: 'Deterministic integration gate failed',
                        usage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
                            latencyMs: 0, costUsd: 0, totalTokens: 0 } }
                    : await runStructuredJsonRole({
                        role: 'verifier',
                        binding: verifierHigh,
                        config,
                        effort,
                        systemPrompt: VERIFIER_SYSTEM_PROMPT,
                        userPrompt: intPrompt,
                        registry: createVerifierRegistry(),
                        workspaceCwd,
                        fileState,
                        signal,
                        validator: validateVerifierOutput,
                        llmRunner,
                        maxSteps: 6,
                        idleTimeoutMs: 120_000,
                        onLog: (l) => eventBus.emit({ type: 'node_status', role: 'verifier', status: 'active', logLine: l }),
                        onUsage: (d) => eventBus.emit({
                            type: 'node_status',
                            role: 'verifier',
                            status: 'active',
                            tokensDelta: d.tokens,
                            costDeltaUsd: d.costUsd,
                        }),
                    });
                recordUsage('verifier_high', 'verifier', intVer.usage);
                if (intVer.aborted)
                    return handleAbort();
                const reportRel = intVer.ok
                    ? writeJsonArtifact(workspaceCwd, runDir, `integration_report_${state.integration_verification.retries + 1}`, intVer.value)
                    : null;
                const allDetOk = intOutputs.every((o) => o.passed);
                const intEffectiveBlocking = intVer.ok
                    ? filterEffectiveBlockingDefects(intVer.value.defects, intRetryLocked ? priorIntegrationDefects : null)
                    : [];
                const intHasBlocking = intVer.ok ? intEffectiveBlocking.length > 0 : true;
                const intEffectivePass = intVer.ok &&
                    allDetOk &&
                    !intHasBlocking && (intVer.value.verdict === 'PASS' || intRetryLocked || intVer.value.defects.length > 0);
                if (intEffectivePass) {
                    state = saveRunState(runDir, {
                        ...state,
                        integration_verification: {
                            ...state.integration_verification,
                            status: 'passed',
                            last_report_path: reportRel,
                        },
                    });
                    eventBus.emit({
                        type: 'node_status',
                        role: 'verifier',
                        status: 'passed',
                        detail: 'INTEGRATION PASS',
                        logLine: '✓ Integration verification passed',
                    });
                    break;
                }
                const detFails = intOutputs
                    .filter((o) => !o.passed)
                    .map((o) => ({
                    command: o.command,
                    exitCode: o.exitCode,
                    output: `${o.stdout}\n${o.stderr}`,
                }));
                if (intVer.ok && intVer.value.verdict === 'ARCHITECTURAL_FAIL') {
                    const anchorPhase = state.phases[state.phases.length - 1];
                    if (anchorPhase) {
                        const escRes = await handleEscalation({
                            reason: intVer.value.escalation_reason || 'Integration verifier returned ARCHITECTURAL_FAIL.',
                            affectedContracts: state.workspace.locked_contract_paths,
                            suggestedChange: intEffectiveBlocking.map((d) => `${d.location}: ${d.required_fix}`).join('; ') ||
                                intVer.value.defects.map((d) => `${d.location}: ${d.required_fix}`).join('; ') ||
                                'Revise integration checks or phase contracts.',
                            phase: anchorPhase,
                            recentDefects: intEffectiveBlocking.length > 0 ? intEffectiveBlocking : intVer.value.defects,
                            deterministicFailures: detFails,
                        });
                        if (escRes === 'aborted')
                            return handleAbort();
                        if (escRes === 'blocked')
                            return state;
                        priorIntegrationDefects = [];
                        priorIntegrationRef = null;
                        continue;
                    }
                }
                const nextRetry = state.integration_verification.retries + 1;
                if (nextRetry > state.integration_verification.max_retries) {
                    state = saveRunState(runDir, {
                        ...state,
                        integration_verification: {
                            ...state.integration_verification,
                            status: 'failed',
                            last_report_path: reportRel,
                        },
                    });
                    state = emitTransition('FAILED');
                    eventBus.emit({
                        type: 'run_finished',
                        fsmState: 'FAILED',
                        summary: 'Integration verification failed after max retries.',
                    });
                    return state;
                }
                state = saveRunState(runDir, {
                    ...state,
                    integration_verification: {
                        ...state.integration_verification,
                        status: 'running',
                        retries: nextRetry,
                        last_report_path: reportRel,
                        blocking_defects: intEffectiveBlocking,
                        attempt_ref: null,
                    },
                });
                if (checkBudgetBreaker())
                    return state;
                // Dispatch Coder once to fix integration wiring defects
                const coderBinding = getBinding('coder');
                const allDefects = intVer.ok ? intVer.value.defects : [];
                const defects = intEffectiveBlocking.length > 0 ? intEffectiveBlocking : allDefects;
                priorIntegrationDefects = intEffectiveBlocking;
                try {
                    priorIntegrationRef = await captureCheckpoint(workspaceCwd, runDir, state.workspace.vcs_mode, `integration_attempt_${nextRetry}`, signal);
                }
                catch {
                    priorIntegrationRef = null;
                }
                state = saveRunState(runDir, {
                    ...state,
                    integration_verification: {
                        ...state.integration_verification,
                        attempt_ref: priorIntegrationRef,
                    },
                });
                let intPassOver = false;
                let intEscalatedPayload = null;
                activeAgentRole = coderRole;
                const fixRes = await runRoleSession({
                    role: 'coder',
                    binding: coderBinding,
                    config,
                    effort,
                    systemPrompt: CODER_SYSTEM_PROMPT,
                    userPrompt: environmentHeader + `\n## Original Goal\n${state.user_goal}\n## Approved Plan\n${readPlanMarkdown(runDir)}\n` +
                        (state.ownerResolution ? `## Owner Resolution\n${state.ownerResolution}\n` : '') + buildCoderRetryUserMessage({
                        attempt: nextRetry,
                        defects,
                        deterministicFailures: detFails,
                    }),
                    registry: createCoderRegistry({
                        onPassOver: () => {
                            intPassOver = true;
                        },
                        onEscalateBlocker: (e) => {
                            intEscalatedPayload = e;
                        },
                    }),
                    workspaceCwd,
                    fileState,
                    signal,
                    llmRunner,
                    maxSteps: 14,
                    shouldStopAfterToolBatch: () => intPassOver || intEscalatedPayload !== null,
                    onBeforeFileMutate,
                    onToolOutput: ({ output }) => eventBus.emit({
                        type: 'node_status',
                        role: coderRole,
                        status: 'active',
                        outputText: output,
                    }),
                    onLog: (l) => eventBus.emit({ type: 'node_status', role: 'coder', status: 'active', logLine: l }),
                    onUsage: (d) => eventBus.emit({
                        type: 'node_status',
                        role: 'coder',
                        status: 'active',
                        tokensDelta: d.tokens,
                        costDeltaUsd: d.costUsd,
                    }),
                });
                recordUsage('coder', 'coder', fixRes.usage);
                if (fixRes.aborted)
                    return handleAbort();
                if (intEscalatedPayload !== null) {
                    const esc = intEscalatedPayload;
                    const anchorPhase = state.phases[state.phases.length - 1];
                    if (anchorPhase) {
                        const escRes = await handleEscalation({
                            reason: esc.reason,
                            affectedContracts: esc.affected_contracts,
                            suggestedChange: esc.suggested_change,
                            phase: anchorPhase,
                            recentDefects: defects,
                            deterministicFailures: detFails,
                        });
                        if (escRes === 'aborted')
                            return handleAbort();
                        if (escRes === 'blocked')
                            return state;
                    }
                }
            }
        }
        // ------------------------------------------------------------------
        // 5. COMPLETED
        // ------------------------------------------------------------------
        state = emitTransition('COMPLETED', { activePhaseId: null });
        eventBus.emit({
            type: 'run_finished',
            fsmState: 'COMPLETED',
            summary: `Completed ${state.phases.length} phase(s) cleanly.`,
            health: state.telemetry.health,
        });
        return state;
    }
    catch (err) {
        if (signal.aborted) {
            return handleAbort();
        }
        const failedRole = err instanceof RoleExecutionError
            ? mapAgentRoleToTreeRole(err.role, state.mode)
            : activeAgentRole;
        const msg = err instanceof RoleExecutionError
            ? err.causeMessage
            : err instanceof Error
                ? err.message
                : String(err);
        const isApiOrInterrupted = err instanceof RoleExecutionError ||
            err instanceof ProviderStreamError ||
            isTransientUpstreamError(err);
        if (isApiOrInterrupted && NON_TERMINAL_FSM_STATES.has(state.fsm_state)) {
            const existingCp = loadContinuationCheckpoint(runDir);
            saveContinuationCheckpoint(runDir, {
                updatedAt: new Date().toISOString(),
                activeRole: failedRole,
                phaseId: existingCp?.phaseId ?? state.active_phase_id ?? null,
                lastAction: `Interrupted (${failedRole}): ${msg.slice(0, 160)}`,
                recentActions: existingCp?.recentActions ?? [],
                ...(sessionId || existingCp?.sessionId
                    ? { sessionId: sessionId ?? existingCp?.sessionId }
                    : {}),
            });
            eventBus.emit({
                type: 'run_finished',
                fsmState: state.fsm_state,
                interruptedRole: failedRole,
                summary: msg,
            });
            throw new AgentInterruptedError({
                runId: state.run_id,
                mode: state.mode,
                role: failedRole,
                fsmState: state.fsm_state,
                phaseId: state.active_phase_id ?? null,
                causeMessage: msg,
            });
        }
        state = emitTransition('FAILED');
        eventBus.emit({
            type: 'run_finished',
            fsmState: 'FAILED',
            interruptedRole: failedRole,
            summary: msg,
        });
        throw err;
    }
    async function handleEscalation(escParams) {
        const blockerSignature = hashErrorSignature(escParams.reason + '\n' +
            (escParams.deterministicFailures ?? []).map((f) => `${f.command}\n${f.output}`).join('\n'));
        const signatures = state.blockerSignatures ?? [];
        if (signatures.at(-1) === blockerSignature || state.circuit_breaker.tripped) {
            blockForOwner(`Repeated blocker: ${escParams.reason}`);
            return 'blocked';
        }
        state = saveRunState(runDir, { ...state, blockerSignatures: [...signatures, blockerSignature] });
        if (state.mode === 'plan') {
            state = emitTransition('BLOCKED_NEEDS_USER');
            eventBus.emit({
                type: 'run_finished',
                fsmState: 'BLOCKED_NEEDS_USER',
                summary: escParams.reason,
            });
            return 'blocked';
        }
        const nextCycle = state.circuit_breaker.current_replan_cycles + 1;
        if (nextCycle > state.circuit_breaker.max_replan_cycles) {
            state = saveRunState(runDir, {
                ...state,
                circuit_breaker: {
                    ...state.circuit_breaker,
                    tripped: true,
                    trip_reason: `Exceeded max_replan_cycles (${state.circuit_breaker.max_replan_cycles}): ${escParams.reason}`,
                },
            });
            state = emitTransition('BLOCKED_NEEDS_USER');
            eventBus.emit({
                type: 'run_finished',
                fsmState: 'BLOCKED_NEEDS_USER',
                summary: state.circuit_breaker.trip_reason,
            });
            return 'blocked';
        }
        emitTransition('ESCALATED_TO_ORCHESTRATOR');
        activeAgentRole = 'orchestrator';
        eventBus.emit({
            type: 'node_status',
            role: 'orchestrator',
            status: 'escalated',
            detail: `replanning (${nextCycle}/${state.circuit_breaker.max_replan_cycles})`,
            logLine: escParams.reason,
        });
        const allowUnlockedPaths = new Set([
            ...unlockedContracts,
            ...escParams.affectedContracts.map((p) => normalizeRepoPath(p)),
        ]);
        const orchBinding = getBinding('orchestrator');
        let revisedPlan = null;
        let submittedDecision = null;
        const orchReg = createOrchestratorRegistry({
            workspaceRoot: workspaceCwd,
            onDecision: (d) => { submittedDecision = d; },
            onDispatchExplorer: resolvedModels.explorer
                ? async (q) => (await runExplorerPass(q, `explorer_esc_${nextCycle}`)).content
                : undefined,
            onDispatchResearcher: resolvedModels.researcher
                ? async (t) => (await runResearcherPass(t, `researcher_esc_${nextCycle}`)).content
                : undefined,
            onSubmitPlan: (p) => {
                revisedPlan = p;
            },
            allowUnlockedPaths,
        });
        const attemptSummary = escParams.phase.attempt_history.map((a) => `Attempt ${a.attempt}: deterministic=${a.deterministic_passed ? 'PASS' : 'FAIL'}, verifier=${a.verifier_verdict}, changed=[${a.changed_files.join(', ')}]${a.summary ? ` — ${a.summary}` : ''}`);
        const escPrompt = buildOrchestratorEscalationUserMessage({
            state,
            phase: escParams.phase,
            reason: escParams.reason,
            affectedContracts: escParams.affectedContracts,
            suggestedChange: escParams.suggestedChange,
            deviations: state.deviations,
            recentDefects: escParams.recentDefects,
            deterministicFailures: escParams.deterministicFailures,
            attemptSummary,
        });
        const escSession = await runRoleSession({
            role: 'orchestrator',
            binding: orchBinding,
            config,
            effort,
            systemPrompt: ORCHESTRATOR_SYSTEM_PROMPT,
            userPrompt: environmentHeader + '\n' + escPrompt,
            registry: orchReg,
            workspaceCwd,
            fileState,
            signal,
            llmRunner,
            maxSteps: 10,
            shouldStopAfterToolBatch: () => revisedPlan !== null || submittedDecision !== null,
            onLog: (l) => eventBus.emit({
                type: 'node_status',
                role: 'orchestrator',
                status: 'escalated',
                logLine: l,
            }),
            onUsage: (d) => eventBus.emit({
                type: 'node_status',
                role: 'orchestrator',
                status: 'escalated',
                tokensDelta: d.tokens,
                costDeltaUsd: d.costUsd,
            }),
        });
        recordUsage('orchestrator', 'orchestrator', escSession.usage);
        if (escSession.aborted)
            return 'aborted';
        const decision = submittedDecision ?? (() => {
            const parsed = extractJsonFromText(escSession.finalText);
            const checked = parsed.ok ? validateOrchestratorDecision(parsed.value, { allowUnlockedPaths, workspaceRoot: workspaceCwd }) : null;
            return checked?.ok ? checked.value : null;
        })();
        if (decision?.nextAction === 'block_needs_user') {
            blockForOwner(decision.userQuestion, decision.missingInputs);
            return 'blocked';
        }
        if (decision?.nextAction === 'retry_phase') {
            state = saveRunState(runDir, { ...state,
                circuit_breaker: { ...state.circuit_breaker, current_replan_cycles: nextCycle },
                phases: state.phases.map((p) => p.phase_id === escParams.phase.phase_id
                    ? { ...p, status: 'pending', local_retry_count: 0 } : p) });
            return 'replanned';
        }
        if (decision?.nextAction === 'replan')
            revisedPlan = decision.plan;
        if (!revisedPlan) {
            const parsed = extractJsonFromText(escSession.finalText);
            if (parsed.ok) {
                const checked = validateOrchestratorPlanPayload(parsed.value, { allowUnlockedPaths, workspaceRoot: workspaceCwd });
                if (checked.ok)
                    revisedPlan = checked.value;
            }
        }
        if (!revisedPlan) {
            state = emitTransition('BLOCKED_NEEDS_USER');
            eventBus.emit({
                type: 'run_finished',
                fsmState: 'BLOCKED_NEEDS_USER',
                summary: `Orchestrator could not produce a valid revised plan: ${escParams.reason}`,
            });
            return 'blocked';
        }
        const chosenRevisedPlan = normalizePlan(revisedPlan);
        freezeContractHashes(workspaceCwd, runDir, chosenRevisedPlan.locked_contract_paths);
        // Unlock affected contracts and record deviation in DECISIONS.md
        for (const c of escParams.affectedContracts) {
            unlockedContracts.add(normalizeRepoPath(c));
        }
        const deviation = {
            id: `DEV-${state.deviations.length + 1}`,
            timestamp: new Date().toISOString(),
            phase_id: escParams.phase.phase_id,
            reason: escParams.reason,
            resolution: chosenRevisedPlan.rationale,
        };
        appendDecisionLog(runDir, deviation);
        treeDigest = generateWorkspaceTreeDigest(workspaceCwd, runDir).digest;
        const rebuiltPhases = buildPhasesFromPlan(chosenRevisedPlan, state.mode, state.phases);
        warmCoderSessions.clear();
        for (const ph of rebuiltPhases) {
            if (ph.status !== 'verified') {
                clearCoderSessionMessages(runDir, ph.phase_id);
            }
        }
        const integrationRequired = state.mode === 'orchestrator' &&
            (chosenRevisedPlan.sizing_tier === 'large' || chosenRevisedPlan.integration_checks.length > 0);
        latestPlanPayload = chosenRevisedPlan;
        state = saveRunState(runDir, {
            ...state,
            sizing_tier: chosenRevisedPlan.sizing_tier,
            execution_strategy: chosenRevisedPlan.execution_strategy,
            circuit_breaker: {
                ...state.circuit_breaker,
                current_replan_cycles: nextCycle,
                tripped: false,
                trip_reason: null,
            },
            workspace: {
                ...state.workspace,
                locked_contract_paths: chosenRevisedPlan.locked_contract_paths.map((p) => normalizeRepoPath(p)),
                scaffolded_paths: chosenRevisedPlan.scaffolded_paths,
                authorized_test_edits: chosenRevisedPlan.authorized_test_edits,
                unlocked_contract_paths: [...unlockedContracts],
            },
            plan: {
                ...state.plan,
                version: state.plan.version + 1,
            },
            phases: rebuiltPhases,
            integration_verification: {
                ...state.integration_verification,
                required: integrationRequired,
                status: integrationRequired ? 'pending' : 'skipped',
                commands: [...chosenRevisedPlan.integration_checks],
                retries: 0,
                blocking_defects: [],
                attempt_ref: null,
                last_report_path: null,
            },
            deviations: [...state.deviations, deviation],
        });
        writePlanMarkdown(runDir, state, chosenRevisedPlan);
        eventBus.emit({
            type: 'node_status',
            role: 'orchestrator',
            status: 'active',
            detail: `replanned v${state.plan.version}`,
            logLine: `Recorded ${deviation.id} in DECISIONS.md`,
        });
        return 'replanned';
    }
}
/**
 * Formats a formal, self-contained summary of an `/orchestrator` or `/plan` run
 * suitable for posting directly into the main chat view upon completion or stop.
 */
export function buildFinalRunReport(state, changedFiles) {
    const statusHeading = state.fsm_state === 'COMPLETED'
        ? 'Completed'
        : state.fsm_state === 'ABORTED'
            ? 'Paused / Interrupted'
            : state.fsm_state === 'BLOCKED_NEEDS_USER'
                ? 'Blocked — Needs Input'
                : state.fsm_state;
    const verifiedCount = state.phases.filter((p) => p.status === 'verified').length;
    const allFiles = Array.from(new Set([
        ...changedFiles,
        ...state.phases.flatMap((p) => p.attempt_history.flatMap((a) => a.changed_files ?? [])),
    ])).sort();
    const lines = [
        `## /${state.mode} ${statusHeading} (\`${state.fsm_state}\`)`,
        '',
        `**Goal:** ${state.user_goal.trim()}`,
        `**Run ID:** \`${state.run_id}\` · **Tier:** \`${state.sizing_tier}\` · **Strategy:** \`${state.execution_strategy}\` · **Cost:** ${state.telemetry.has_unknown_cost ? 'unknown (provider pricing unavailable)' : '$' + state.telemetry.total_cost_usd.toFixed(4)}`,
    ];
    if (state.phases.length > 0) {
        lines.push('', `### Phases (${verifiedCount}/${state.phases.length} verified)`);
        for (const p of state.phases) {
            const glyph = p.status === 'verified'
                ? '✓'
                : p.status === 'blocked' || p.status === 'escalated'
                    ? '✕'
                    : p.status === 'in_progress' || p.status === 'verifying'
                        ? '●'
                        : '○';
            const lastAttempt = p.attempt_history.length > 0
                ? p.attempt_history[p.attempt_history.length - 1]
                : null;
            const attemptNote = lastAttempt
                ? ` · ${p.attempt_history.length} attempt(s), deterministic: ${lastAttempt.deterministic_passed ? 'PASS' : 'FAIL'}, verifier: \`${lastAttempt.verifier_verdict}\``
                : '';
            lines.push(`- ${glyph} **${p.phase_id}** — ${p.title} (\`${p.status}\`${attemptNote})`);
            if (lastAttempt?.summary) {
                lines.push(`  ${lastAttempt.summary}`);
            }
        }
    }
    if (allFiles.length > 0) {
        const shown = allFiles.slice(0, 30);
        lines.push('', `### Modified Files (${allFiles.length})`);
        for (const f of shown) {
            lines.push(`- \`${f}\``);
        }
        if (allFiles.length > shown.length) {
            lines.push(`- *… and ${allFiles.length - shown.length} more file(s)*`);
        }
    }
    if (state.integration_verification.required) {
        lines.push('', `### Integration Verification`, `- Status: \`${state.integration_verification.status}\` (retries: ${state.integration_verification.retries}/${state.integration_verification.max_retries})`);
        if (state.integration_verification.commands.length > 0) {
            lines.push(`- Commands: ${state.integration_verification.commands.map((c) => `\`${c}\``).join(', ')}`);
        }
    }
    if (state.deviations.length > 0) {
        lines.push('', `### Deviations (${state.deviations.length})`);
        for (const dev of state.deviations) {
            lines.push(`- **${dev.id}**${dev.phase_id ? ` (${dev.phase_id})` : ''}: ${dev.reason} → ${dev.resolution}`);
        }
    }
    if (state.circuit_breaker.tripped && state.circuit_breaker.trip_reason) {
        lines.push('', `**Circuit Breaker:** ${state.circuit_breaker.trip_reason}`);
    }
    if (state.userQuestion && state.fsm_state === 'BLOCKED_NEEDS_USER') {
        lines.push('', `**Input needed:** ${state.userQuestion}`);
    }
    if (state.telemetry.health) {
        const h = state.telemetry.health;
        lines.push('', `Harness health: medium verifier share ${(h.verifierMediumShare * 100).toFixed(0)}%; deterministic bounces ${h.deterministicBounceCount}; churn +${h.linesAdded}/-${h.linesDeleted} (${h.churnRatio.toFixed(2)}).`, `Cache hit rates: ${Object.entries(h.cacheHitRateByRole).map(([role, rate]) => `${role} ${(rate * 100).toFixed(0)}%`).join(', ') || '(no calls)'}.`);
    }
    const activeRoles = Object.entries(state.telemetry.by_role).filter(([, t]) => t.calls > 0);
    if (activeRoles.length > 0) {
        lines.push('', '### Role Usage');
        for (const [role, t] of activeRoles) {
            const totalTokens = t.input_tokens + t.output_tokens;
            const cachedSuffix = t.cached_input_tokens > 0
                ? ` (+${t.cached_input_tokens.toLocaleString('en-US')} cached)`
                : '';
            lines.push(`- \`${role}\`: ${t.calls} call(s), ${totalTokens.toLocaleString('en-US')} tokens${cachedSuffix}, ${(t.latency_ms / 1000).toFixed(1)}s`);
        }
    }
    lines.push('', '### Artifacts', `- State manifest: \`.agent/runs/${state.run_id}/state.json\``);
    if (state.plan.plan_md_path) {
        lines.push(`- Plan: \`.agent/runs/${state.run_id}/PLAN.md\``);
    }
    if (state.deviations.length > 0) {
        lines.push(`- Decisions: \`.agent/runs/${state.run_id}/DECISIONS.md\``);
    }
    return lines.join('\n');
}
