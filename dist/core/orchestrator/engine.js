import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ProviderBudgetExceededError, ProviderStreamError } from '../llm.js';
import { indexPdfAttachments, isPdfAttachment, openPdfAttachmentScope } from '../pdfAttachments.js';
import { resolveModelPricing } from '../pricing.js';
import { applyRunBudgetOverride, providerAttemptBudget, providerBudgetBlockers } from './runBudget.js';
import { withRunLease } from './runLease.js';
export { totalTokensFromTelemetry } from './runBudget.js';
import { FileStateCache } from '../tools/fileState.js';
import { classifyVerifierTier, needsDependencyResearch, planningComplexity, isTestOrDocPath, matchSignatureOnlyRetry } from './autoclassify.js';
import { createGateRuntime } from './gateRuntime.js';
import { evaluateCircuitBreaker, hashErrorSignature } from './circuitBreaker.js';
import { validateModeModelConfig } from './configGate.js';
import { OrchestratorEventBus, } from './events.js';
import { buildCoderPhaseUserMessage, buildCoderRetryUserMessage, buildOrchestratorEscalationUserMessage, buildOrchestratorPlanningUserMessage, buildPlanReviewerUserMessage, buildVerifierUserMessage, CODER_SYSTEM_PROMPT, EXPLORER_SYSTEM_PROMPT, ORCHESTRATOR_SYSTEM_PROMPT, PLAN_REVIEWER_SYSTEM_PROMPT, PLANNER_SYSTEM_PROMPT, RESEARCHER_SYSTEM_PROMPT, VERIFIER_SYSTEM_PROMPT, wrapUntrustedRepoData, } from './prompts.js';
import { createPlanningEvidence } from './planningEvidence.js';
import { setCoderAssignment } from './coderAssignment.js';
import { createCoderRegistry, createExplorerRegistry, createOrchestratorRegistry, createPlanReviewerRegistry, createResearcherRegistry, createVerifierRegistry, extractJsonFromText, RoleExecutionError, runRoleSession, runStructuredJsonRole, } from './roleRunner.js';
import { phaseDependencyErrors, validateOrchestratorDecision, validateExplorerOutput, validateOrchestratorPlanPayload, validatePlanReviewerOutput, validateResearcherOutput, validateVerifierOutput, } from './schema.js';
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
const BUDGET_INPUT_PREFIX = 'Run budget: ';
function budgetBlockedState(state, blockers) {
    return { ...state,
        missingInputs: [...(state.missingInputs ?? []).filter((input) => !input.startsWith(BUDGET_INPUT_PREFIX)),
            ...blockers.map((blocker) => BUDGET_INPUT_PREFIX + blocker)],
        circuit_breaker: { ...state.circuit_breaker, tripped: true, trip_reason: blockers.join(' ') },
    };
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
    const verifiedSet = new Set(phases.filter((p) => p.status === 'verified').map((p) => p.phase_id));
    return phases.find((p) => (p.status === 'pending' || p.status === 'in_progress' || p.status === 'verifying') &&
        p.depends_on.every((dep) => verifiedSet.has(dep))) ?? null;
}
function unresolvedPhaseDetail(phases) {
    const unresolved = phases.filter((p) => p.status !== 'verified');
    if (unresolved.length)
        return `Unresolved phases: ${unresolved.map((p) => `${p.phase_id} (${p.status})`).join(', ')}.`;
    return phases.length === 0 ? 'No accepted phases in the approved plan.' : null;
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
    const runId = params.runId ?? generateRunId(params.mode);
    const runDir = createRunDirectory(params.workspaceCwd, runId);
    return withRunLease(runDir, async () => {
        if (fs.existsSync(path.join(runDir, 'state.json')))
            throw new Error(`Run "${runId}" already exists; resume it instead.`);
        return startAgentRun(params, runId, runDir);
    });
}
async function startAgentRun(params, runId, runDir) {
    const validation = validateModeModelConfig(params.config, params.mode);
    if (!validation.ok) {
        throw new ModeConfigGateError(validation.mode, validation.notice, validation.missingRequired, validation.invalidBindings);
    }
    ensureAgentDirIgnored(params.workspaceCwd);
    const vcs = await inspectWorkspaceVcs(params.workspaceCwd, runDir, {
        forceSnapshotFallback: params.forceSnapshotFallback,
        initGitIfMissing: params.initGitIfMissing,
        signal: params.signal,
    });
    const treeDigest = generateWorkspaceTreeDigest(params.workspaceCwd, runDir);
    const pdfIds = await indexPdfAttachments(params.attachments);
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
        ...(pdfIds.length ? { pdf_attachment_ids: pdfIds } : {}),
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
            budget_tokens_used: 0,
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
        gates: params.gates,
        sessionId: params.sessionId,
        conversationContext: params.conversationContext,
        promptImages: params.attachments?.filter(item => !isPdfAttachment(item)),
        onBeforeFileMutate: params.onBeforeFileMutate,
        onApprovePlan: params.onApprovePlan,
        onStatusLog: params.onStatusLog,
        initialTreeDigest: treeDigest.digest,
    });
}
export async function resumeAgentRun(params) {
    const runDir = getRunDir(params.workspaceCwd, params.runId);
    if (!fs.existsSync(path.join(runDir, 'state.json')))
        throw new Error(`Run "${params.runId}" not found.`);
    return withRunLease(runDir, () => continueAgentRun(params, runDir));
}
async function continueAgentRun(params, runDir) {
    const loaded = loadRunState(runDir);
    if (!loaded) {
        throw new Error(`Run "${params.runId}" not found or failed state.json validation.`);
    }
    if (loaded.fsm_state === 'COMPLETED' && !unresolvedPhaseDetail(loaded.phases) &&
        phaseDependencyErrors(loaded.phases).length === 0 &&
        (!loaded.integration_verification.required || loaded.integration_verification.status === 'passed'))
        return loaded;
    let resumedState = params.budgetOverride ? applyRunBudgetOverride(loaded, params.budgetOverride) : loaded;
    const pdfIds = await indexPdfAttachments(params.attachments);
    if (pdfIds.length) {
        resumedState = { ...resumedState, pdf_attachment_ids: [...new Set([...(loaded.pdf_attachment_ids ?? []), ...pdfIds])] };
    }
    const ownerReply = params.userReply?.trim() || (pdfIds.length ? 'Review the newly attached PDF files.' : undefined);
    if (loaded.fsm_state === 'BLOCKED_NEEDS_USER') {
        if (ownerReply)
            resumedState = { ...resumedState, ownerResolution: ownerReply, blockerSignatures: [] };
        const blockers = providerBudgetBlockers(resumedState, loaded.budget_pause?.minimum_tokens);
        if (blockers.length)
            return saveRunState(runDir, budgetBlockedState(resumedState, blockers));
        const ownerStillNeeded = loaded.userQuestion && !resumedState.ownerResolution;
        if (ownerStillNeeded || (!resumedState.ownerResolution && !params.budgetOverride && !loaded.budget_pause)) {
            if (!params.budgetOverride)
                return loaded;
            return saveRunState(runDir, { ...resumedState,
                missingInputs: resumedState.missingInputs?.filter((input) => !input.startsWith(BUDGET_INPUT_PREFIX)),
                circuit_breaker: { ...resumedState.circuit_breaker, tripped: false, trip_reason: null },
            });
        }
        resumedState = { ...resumedState,
            ...(loaded.budget_pause ? { fsm_state: loaded.budget_pause.return_to } : {}),
            budget_pause: undefined,
            userQuestion: undefined,
            missingInputs: undefined,
            circuit_breaker: { ...resumedState.circuit_breaker, tripped: false, trip_reason: null },
        };
    }
    const validation = validateModeModelConfig(params.config, loaded.mode);
    if (!validation.ok) {
        throw new ModeConfigGateError(validation.mode, validation.notice, validation.missingRequired, validation.invalidBindings);
    }
    const treeDigest = generateWorkspaceTreeDigest(params.workspaceCwd, runDir);
    const existingCp = loadContinuationCheckpoint(runDir);
    const workspaceEnv = await collectWorkspaceEnv(params.workspaceCwd);
    resumedState = {
        ...resumedState,
        conversation_context: params.conversationContext ?? loaded.conversation_context,
        ...(ownerReply ? { ownerResolution: ownerReply, blockerSignatures: [] } : {}),
        workspace: {
            ...loaded.workspace,
            workspace_tree_digest_path: treeDigest.path,
        },
    };
    if (resumedState.fsm_state === 'ABORTED' ||
        resumedState.fsm_state === 'FAILED' ||
        resumedState.fsm_state === 'BLOCKED_NEEDS_USER') {
        const needsDiscovery = (resumedState.discovery.explorer_artifacts.length === 0 &&
            Boolean(validation.resolved.explorer) &&
            !isEmptyWorkspaceDigest(treeDigest.digest)) ||
            (resumedState.mode === 'orchestrator' &&
                resumedState.discovery.researcher_artifacts.length === 0 &&
                Boolean(validation.resolved.researcher) &&
                !shouldSkipInitialResearcher(resumedState.user_goal, workspaceEnv.thirdPartyDependencies));
        if (resumedState.phases.length > 0 && resumedState.plan.user_approved) {
            const allDone = !unresolvedPhaseDetail(resumedState.phases);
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
                fsm_state: resumedState.plan.revision_pending || rs === 'revise'
                    ? 'PLANNING'
                    : rs === 'approved' || rs === 'skipped' || rs === 'exhausted'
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
        gates: params.gates,
        sessionId: params.sessionId ?? existingCp?.sessionId,
        conversationContext: params.conversationContext ?? loaded.conversation_context,
        promptImages: params.attachments?.filter(item => !isPdfAttachment(item)),
        onBeforeFileMutate: params.onBeforeFileMutate,
        onApprovePlan: params.onApprovePlan,
        onStatusLog: params.onStatusLog,
        initialTreeDigest: treeDigest.digest,
    });
}
async function executeEngineLoop(ctx) {
    const { runDir, resolvedModels, config, effort, signal, eventBus, llmRunner, sessionId, conversationContext, onBeforeFileMutate, onStatusLog, } = ctx;
    const workspaceCwd = ctx.state.workspace.root_path;
    const pdfScope = openPdfAttachmentScope(ctx.state.pdf_attachment_ids);
    const gates = createGateRuntime({ workspace: workspaceCwd, runDir, signal, eventBus, options: ctx.gates });
    const newFileState = () => new FileStateCache(120);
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
            phases: plan.phases.map((p) => ({ ...p, owned_paths: p.owned_paths.map((f) => normalizeRepoPath(f, workspaceCwd)),
                deterministic_checks: [...new Set([...p.deterministic_checks, ...gates.required])] })),
            integration_checks: ctx.state.mode === 'orchestrator' ? [...new Set([...plan.integration_checks, ...gates.required])] : plan.integration_checks,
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
        const projectCommands = commands.filter((command) => !gates.required.includes(command.trim()));
        if (fs.existsSync(path.join(workspaceCwd, 'pyproject.toml'))) {
            const targets = fs.readdirSync(workspaceCwd, { withFileTypes: true })
                .filter((e) => /^[\w.-]+$/.test(e.name) && ((e.isFile() && e.name.endsWith('.py')) ||
                (e.isDirectory() && fs.existsSync(path.join(workspaceCwd, e.name, '__init__.py')))))
                .map((e) => e.name);
            if (targets.length && !projectCommands.some((c) => /compileall/.test(c)))
                inferred.push(`python -m compileall -q ${targets.join(' ')}`);
            if (fs.existsSync(path.join(workspaceCwd, 'tests')) && !projectCommands.some((c) => /pytest/.test(c)))
                inferred.push('python -m pytest -q');
            for (const target of targets)
                if (fs.existsSync(path.join(workspaceCwd, target, '__main__.py')) &&
                    !projectCommands.some((c) => c.includes('--help')))
                    inferred.push(`python -m ${target} --help`);
        }
        return guardedChecks([...inferred, ...commands, ...gates.required]);
    };
    const hasSourceOrTestChanges = (diff) => diff.changedLines > 0 && diff.changedFiles.some((p) => isLegacyTestPath(p) ||
        (!isTestOrDocPath(p) && /\.(?:[cm]?[jt]sx?|py|rs|go|java|c|cc|cpp|h|cs|rb|php|swift|kt|sql|sh|ps1|json|toml|ya?ml|html|css|scss)$/i.test(p)));
    let treeDigest = ctx.initialTreeDigest;
    let latestPlanPayload = state.phases.length > 0 ? toPlanPayloadFromState(state) : null;
    if (latestPlanPayload) {
        const saved = readArtifactText(workspaceCwd, path.join(runDir, 'artifacts', `plan_v${state.plan.version}.json`));
        if (saved) {
            try {
                const parsed = validateOrchestratorPlanPayload(JSON.parse(saved), {
                    workspaceRoot: workspaceCwd, allowUnlockedPaths: state.workspace.unlocked_contract_paths,
                });
                if (parsed.ok)
                    latestPlanPayload = parsed.value;
            }
            catch { /* legacy or damaged copy: authoritative phase assignments are still in state.json */ }
        }
    }
    let pendingRevisionFeedback = state.fsm_state === 'PLANNING' ? (state.plan.last_reviewer_defects ?? []) : [];
    const planningEvidence = createPlanningEvidence(workspaceCwd, runDir);
    const runRef = (file) => path.relative(workspaceCwd, path.join(runDir, file)).replace(/\\/g, '/');
    const unlockedContracts = new Set(state.workspace.unlocked_contract_paths ?? []);
    const planContext = (phase) => ({
        planRef: runRef('PLAN.md'),
        relevantPhaseContracts: phase ? state.phases.filter((p) => p.phase_id !== phase.phase_id &&
            (phase.depends_on.includes(p.phase_id) || p.depends_on.includes(phase.phase_id) || p.is_phase_zero))
            .map((p) => `${p.phase_id} ${p.title}: ${p.spec_summary.slice(0, 300)}; owns ${p.owned_paths.join(', ').slice(0, 300)}`).slice(0, 8) : [],
    });
    const warmCoderSessions = new Map();
    const warmCoderFiles = new Map();
    const rootRole = state.mode === 'orchestrator' ? 'orchestrator' : 'planner';
    const coderRole = state.mode === 'orchestrator' ? 'coder' : 'executor';
    let activeAgentRole = rootRole;
    const blockForOwner = (question, missingInputs = [question]) => {
        const blockers = providerBudgetBlockers(state);
        state = { ...state, userQuestion: question, missingInputs, ownerResolution: undefined,
            phases: state.phases.map((p) => p.phase_id === state.active_phase_id &&
                p.status !== 'verified' && p.status !== 'skipped' ? { ...p, status: 'blocked' } : p) };
        if (blockers.length)
            state = budgetBlockedState(state, blockers);
        state = emitTransition('BLOCKED_NEEDS_USER');
        eventBus.emit({ type: 'run_finished', fsmState: 'BLOCKED_NEEDS_USER', summary: [question, ...blockers].join('\n') });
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
    let minimumDeniedTokens = 1;
    const providerOptions = (roleKey, treeRole = mapAgentRoleToTreeRole(roleKey, state.mode)) => {
        const { modelRef, provider } = getBinding(roleKey);
        return {
            llmRunner,
            pdfScope,
            promptImages: roleKey === 'planner' || roleKey === 'orchestrator' ? ctx.promptImages : undefined,
            attemptBudget: providerAttemptBudget({
                role: roleKey,
                pricing: resolveModelPricing({ config, provider, modelId: modelRef.modelId, modelKey: modelRef.key }),
                read: () => state,
                persist: (updated) => { state = saveRunState(runDir, updated); },
                onDenied: (minimum) => { minimumDeniedTokens = Math.max(minimumDeniedTokens, minimum); },
                onResponse: ({ tokens, costUsd }) => eventBus.emit({
                    type: 'node_status', role: treeRole, status: 'active', tokensDelta: tokens, costDeltaUsd: costUsd,
                }),
            }),
        };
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
            fileState: newFileState(),
            signal,
            validator: validateExplorerOutput,
            ...providerOptions('explorer'),
            maxSteps: 6,
            idleTimeoutMs: 60_000,
            onLog: (line) => eventBus.emit({ type: 'node_status', role: 'explorer', status: 'active', logLine: line }),
        });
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
            fileState: newFileState(),
            signal,
            validator: validateResearcherOutput,
            ...providerOptions('researcher'),
            maxSteps: 6,
            idleTimeoutMs: 60_000,
            onLog: (line) => eventBus.emit({ type: 'node_status', role: 'researcher', status: 'active', logLine: line }),
        });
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
    const loadDiscoveryArtifacts = () => {
        const excerpts = (paths) => paths.slice(-3).map((name) => {
            const text = readArtifactText(workspaceCwd, name);
            // Every excerpt names its full, readable artifact. Discovery is not the entire workspace.
            return { name, content: text.length > 3_200 ? `${text.slice(0, 3_200)}\n[Excerpt; read ${name} for the full report.]` : text };
        });
        return { explorer: excerpts(state.discovery.explorer_artifacts), researcher: excerpts(state.discovery.researcher_artifacts) };
    };
    const handleAbort = () => {
        state = emitTransition('ABORTED');
        eventBus.emit({
            type: 'run_finished',
            fsmState: 'ABORTED',
            summary: 'Run aborted cleanly by user.',
        });
        return state;
    };
    const failRun = (detail) => {
        state = { ...state, failure_detail: detail };
        state = emitTransition('FAILED');
        eventBus.emit({ type: 'run_finished', fsmState: 'FAILED', summary: detail });
        return state;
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
                    const budgetErr = rejectedReasons.find((r) => r instanceof ProviderBudgetExceededError);
                    const roleErr = rejectedReasons.find((r) => r instanceof RoleExecutionError);
                    throw budgetErr ?? roleErr ?? rejectedReasons[0];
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
                    observedEvidence: planningEvidence.latest(),
                    rejectedPlan: state.fsm_state === 'PLANNING' && latestPlanPayload ? latestPlanPayload : undefined,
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
                    fileState: newFileState(),
                    signal,
                    ...providerOptions(plannerKey, rootRole),
                    maxSteps: 14,
                    shouldStopAfterToolBatch: () => submittedPlan !== null || submittedDecision !== null,
                    onMessagesUpdated: planningEvidence.collect,
                    onLog: (l) => eventBus.emit({ type: 'node_status', role: rootRole, status: 'active', logLine: l }),
                });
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
                        fileState: newFileState(),
                        signal,
                        validator: (value) => validateOrchestratorPlanPayload(value, { workspaceRoot: workspaceCwd }),
                        ...providerOptions(plannerKey, rootRole),
                        maxSteps: 1,
                    });
                    if (repair.aborted)
                        return handleAbort();
                    if (!repair.ok)
                        return failRun(repair.error);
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
                writeJsonArtifact(workspaceCwd, runDir, `plan_v${state.plan.version + 1}`, submittedPlan);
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
                        revision_pending: false,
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
                    userPrompt: environmentHeader + `\n## Measured Workspace Inventory\n${wrapUntrustedRepoData('workspace_tree', treeDigest.slice(0, 6_000))}\n` +
                        `## Measured SHA-256 Provenance Manifest\n${wrapUntrustedRepoData('provenance', JSON.stringify({
                            path: runRef('baseline_hashes.json'), fileCount: Object.keys(baselineFiles).length,
                            paths: Object.keys(baselineFiles).slice(0, 24),
                        }))}\n` + buildPlanReviewerUserMessage({
                        userGoal: state.user_goal,
                        explorerArtifacts: artifacts.explorer,
                        researcherArtifacts: artifacts.researcher,
                        observedEvidence: planningEvidence.latest(),
                        priorFeedback: state.plan.last_reviewer_defects,
                        plan: latestPlanPayload,
                    }),
                    registry: createPlanReviewerRegistry(),
                    workspaceCwd,
                    fileState: newFileState(),
                    signal,
                    validator: validatePlanReviewerOutput,
                    ...providerOptions('plan_reviewer'),
                    maxSteps: 3,
                    onMessagesUpdated: planningEvidence.collect,
                    onLog: (l) => eventBus.emit({
                        type: 'node_status',
                        role: 'plan_reviewer',
                        status: 'active',
                        logLine: l,
                    }),
                });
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
                                revision_pending: true,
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
                            last_reviewer_defects: pendingRevisionFeedback,
                            revision_pending: true,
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
        if (state.fsm_state === 'ESCALATED_TO_ORCHESTRATOR') {
            let stored;
            try {
                stored = JSON.parse(readArtifactText(workspaceCwd, runRef('artifacts/pending_escalation.json')));
            }
            catch {
                return failRun('The checkpoint has no readable escalation input.');
            }
            const phase = state.phases.find((p) => p.phase_id === stored.phaseId);
            if (!phase)
                return failRun(`Unresolved escalation phase: ${stored.phaseId}.`);
            const result = await handleEscalation({ ...stored, phase }, true);
            if (result === 'aborted')
                return handleAbort();
            if (result === 'blocked')
                return state;
        }
        execution: for (;;) {
            const graphErrors = phaseDependencyErrors(state.phases);
            if (graphErrors.length)
                return failRun(graphErrors.join(' '));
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
                const coderFiles = warmCoderFiles.get(coderSessionKey) ?? newFileState();
                warmCoderFiles.set(coderSessionKey, coderFiles);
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
                let continuationBlock = '';
                if (isResumingInProgressPhase && phase.git_base_ref) {
                    const partialDiff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, phase.git_base_ref);
                    const cp = loadContinuationCheckpoint(runDir);
                    if (partialDiff.changedFiles.length > 0 || cp || hydratedFromDisk) {
                        continuationBlock = [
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
                        eventBus.emit({
                            type: 'node_status',
                            role: coderRole,
                            status: 'active',
                            currentAction: `Resuming ${phase.phase_id} from checkpoint`,
                            logLine: `◌ Resuming ${phase.phase_id} (${partialDiff.changedFiles.length} file(s) on disk${hydratedFromDisk ? ', warm session restored' : ''})`,
                        });
                    }
                }
                let phaseFinished = false;
                let skipCoderForVerifierResume = resumingVerifier;
                let forceFullAttempt = false;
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
                        // The shared ledger enforces limits on model dispatch, not on deterministic work.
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
                            authoritativeChecks: workspaceChecks(phase.deterministic_checks),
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
                        const assignment = {
                            userGoal: state.user_goal,
                            phase: { ...phase, deterministic_checks: [...new Set(workspaceChecks(phase.deterministic_checks))] },
                            ...planContext(phase),
                            decisionsMarkdown: readDecisionsMarkdown(runDir).slice(-2_000),
                            workspaceDigest: runRef('workspace-tree.txt'),
                            lockedContractPaths: state.workspace.locked_contract_paths,
                        };
                        const pendingDefects = extractRetryBlockingDefects(phase).priorDefects;
                        const gateFailures = phase.local_retry_count > 0 ? phase.pending_gate_failures ?? [] : [];
                        const assignmentBody = pendingDefects.length || gateFailures.length
                            ? buildCoderRetryUserMessage({ assignment, attempt: phase.attempt_history.length + 1,
                                defects: pendingDefects, deterministicFailures: gateFailures })
                            : buildCoderPhaseUserMessage(assignment);
                        setCoderAssignment(warmMessages, [environmentHeader, assignmentBody,
                            state.ownerResolution ? `## Owner Resolution\n${state.ownerResolution}` : ''].filter(Boolean).join('\n\n'));
                        const resumeNote = continuationBlock;
                        continuationBlock = '';
                        const recentCheckpointActions = [];
                        const coderRes = await runRoleSession({
                            role: coderKey,
                            binding: coderBinding,
                            config,
                            effort,
                            systemPrompt: CODER_SYSTEM_PROMPT,
                            userPrompt: resumeNote, // Current assignment is already pinned ahead of the warm transcript.
                            warmMessages,
                            registry: coderRegistry,
                            workspaceCwd,
                            fileState: coderFiles,
                            signal,
                            ...providerOptions(coderKey, coderRole),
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
                        });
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
                    const phaseChecks = workspaceChecks(phase.deterministic_checks);
                    const retryCtx = extractRetryBlockingDefects(phase);
                    const isRetryLocked = retryCtx.priorDefects.length > 0;
                    let fixDiff = null;
                    if (isRetryLocked && retryCtx.priorAttemptRef) {
                        try {
                            fixDiff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, retryCtx.priorAttemptRef);
                        }
                        catch { /* an unavailable reference cannot justify a narrow retry */ }
                    }
                    const prior = phase.attempt_history.at(-1);
                    const phaseGateName = (attempt) => `phase_${phase.phase_id}_gates_${attempt}`;
                    const repairContextName = (attempt) => `phase_${phase.phase_id}_signature_${attempt}`;
                    let priorGateEvidenceRef;
                    let focused = null;
                    if (!forceFullAttempt && !guardFailures.length && !preCheckDiff.truncated && phase.kind === 'mutation' &&
                        !phase.is_phase_zero && prior?.deterministic_passed && prior.verifier_verdict === 'LOCAL_FAIL' &&
                        prior.attempt_ref === retryCtx.priorAttemptRef && fixDiff) {
                        const candidate = matchSignatureOnlyRetry(fixDiff, retryCtx.priorDefects, phase.owned_paths, state.workspace.locked_contract_paths);
                        if (candidate?.expectedAnnotation) {
                            const evidenceRef = runRef(`artifacts/${phaseGateName(prior.attempt)}.json`);
                            const priorEvidence = readArtifactText(workspaceCwd, evidenceRef);
                            try {
                                const anchor = gates.loadEvidence(repairContextName(prior.attempt));
                                if (anchor?.planVersion === state.plan.version && anchor.attemptRef === retryCtx.priorAttemptRef &&
                                    anchor.file === candidate.path && anchor.gateSha256 === crypto.createHash('sha256').update(priorEvidence).digest('hex') &&
                                    anchor.context === await gates.repairContext(phaseChecks, candidate.path)) {
                                    const result = await gates.checkSignature(candidate, phase.phase_id);
                                    if (result?.passed && anchor.context === await gates.repairContext(phaseChecks, candidate.path)) {
                                        focused = result;
                                        priorGateEvidenceRef = evidenceRef;
                                    }
                                }
                            }
                            catch { /* invalid, missing, or changed evidence requires the ordinary full gate */ }
                        }
                    }
                    const phaseGate = guardFailures.length ? { stable: false, acceptancePassed: false, outputs: guardFailures.map((failure) => ({
                            command: failure.split(':')[0], exitCode: 1, stdout: '', stderr: failure,
                            passed: false, durationMs: 0, aborted: false,
                        })) } : focused ? { stable: false, acceptancePassed: false, outputs: [focused] } : await gates.run(phaseChecks, phase.phase_id);
                    const detOutputs = phaseGate.outputs;
                    const gateArtifact = writeJsonArtifact(workspaceCwd, runDir, phaseGateName(retryCtx.attemptNumber), {
                        planVersion: state.plan.version, phase: phase.phase_id, focused: Boolean(focused), outputs: detOutputs,
                    });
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
                            ignoreProviderBudget: true,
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
                            pending_gate_failures: detFailureDetails.slice(0, 6).map((f) => ({ ...f, output: f.output.slice(-4_000) })),
                            attempt_history: [...phase.attempt_history, attemptRec],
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
                    const route = focused && state.mode === 'orchestrator'
                        ? { tier: 'medium', reasons: ['focused_signature_retry'] }
                        : classifyVerifierTier({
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
                            allowSmallSkip: phase.kind === 'mutation' && phaseGate.acceptancePassed && !diff.truncated &&
                                diff.excludedStatLines.length === 0 && preCheckDiff.diffSha256 === diff.diffSha256,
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
                        warmCoderFiles.delete(coderSessionKey);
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
                    // Verifiers get harness ground truth, never Coder history. Gate side effects may
                    // require recomputing a normal repair diff; a focused probe may not change it at all.
                    if (preCheckDiff.diffSha256 !== diff.diffSha256) {
                        if (focused) {
                            forceFullAttempt = true;
                            skipCoderForVerifierResume = true;
                            continue;
                        }
                        if (retryCtx.priorAttemptRef) {
                            fixDiff = await computePhaseDiff(workspaceCwd, runDir, state.workspace.vcs_mode, retryCtx.priorAttemptRef).catch(() => null);
                        }
                    }
                    const cumulativeDiffRef = focused && priorGateEvidenceRef
                        ? writeJsonArtifact(workspaceCwd, runDir, `phase_${phase.phase_id}_diff_${retryCtx.attemptNumber}`, diff)
                        : undefined;
                    const verifierPrompt = buildVerifierUserMessage({
                        ...(cumulativeDiffRef && priorGateEvidenceRef ? { narrowRetry: { cumulativeDiffRef, priorGateEvidenceRef } } : {}),
                        ...planContext(phase),
                        workspaceDigest: runRef('workspace-tree.txt'),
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
                        fileState: newFileState(),
                        signal,
                        validator: validateVerifierOutput,
                        ...providerOptions(verifierKey, 'verifier'),
                        maxSteps: 5,
                        onLog: (l) => eventBus.emit({ type: 'node_status', role: 'verifier', status: 'active', logLine: l }),
                    });
                    if (verRes.aborted)
                        return handleAbort();
                    if (!verRes.ok) {
                        if (focused) {
                            forceFullAttempt = true;
                            skipCoderForVerifierResume = true;
                            continue;
                        }
                        return failRun(verRes.error);
                    }
                    const verdict = verRes.value;
                    const effectiveBlockingDefects = filterEffectiveBlockingDefects(verdict.defects, isRetryLocked ? retryCtx.priorDefects : null);
                    const hasBlockingDefect = effectiveBlockingDefects.length > 0;
                    if (focused && !hasBlockingDefect && verdict.verdict !== 'PASS') {
                        forceFullAttempt = true;
                        skipCoderForVerifierResume = true;
                        continue;
                    }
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
                        warmCoderFiles.delete(coderSessionKey);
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
                        ignoreProviderBudget: true,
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
                    if (attemptRef && phaseGate.stable && !phase.is_phase_zero && !diff.truncated && retryDefects.length === 1) {
                        const finding = retryDefects[0];
                        const file = finding.location.replace(/:\d+(?::\d+)?(?:-\d+)?$/, '');
                        if (finding.category === 'contract_violation' && finding.required_fix.includes('->') &&
                            file.endsWith('.py') && phase.owned_paths.includes(file) && !state.workspace.locked_contract_paths.includes(file)) {
                            const context = await gates.repairContext(phaseChecks, file);
                            if (context)
                                gates.saveEvidence(repairContextName(attemptNum), {
                                    planVersion: state.plan.version, attemptRef, file, context,
                                    gateSha256: crypto.createHash('sha256').update(readArtifactText(workspaceCwd, gateArtifact)).digest('hex'),
                                });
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
                    // The active findings live in state, not in a trimmable retry message.
                    updatePhase({
                        ...phase,
                        status: 'in_progress',
                        local_retry_count: phase.local_retry_count + 1,
                        pending_gate_failures: undefined,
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
                }
            }
            // ------------------------------------------------------------------
            // 4. FINAL INTEGRATION VERIFICATION
            // ------------------------------------------------------------------
            const unresolved = unresolvedPhaseDetail(state.phases);
            if (unresolved)
                return failRun(unresolved);
            if (state.integration_verification.required && state.integration_verification.status !== 'passed') {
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
                while (state.integration_verification.required && state.integration_verification.status !== 'passed') {
                    if (unresolvedPhaseDetail(state.phases))
                        continue execution;
                    emitTransition('INTEGRATION_VERIFYING');
                    if (state.integration_verification.repair_pending) {
                        let repair;
                        try {
                            repair = JSON.parse(readArtifactText(workspaceCwd, runRef('artifacts/pending_integration_repair.json')));
                        }
                        catch {
                            return failRun('The checkpoint has no readable integration repair input.');
                        }
                        if (repair.attempt !== state.integration_verification.retries)
                            return failRun('The integration repair input is out of date.');
                        const result = await runIntegrationRepair(repair);
                        if (result === 'aborted')
                            return handleAbort();
                        if (result === 'blocked')
                            return state;
                        priorIntegrationDefects = state.integration_verification.blocking_defects ?? [];
                        priorIntegrationRef = state.integration_verification.attempt_ref ?? null;
                        continue;
                    }
                    const { outputs: intOutputs } = await gates.run(workspaceChecks(state.integration_verification.commands), null);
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
                        ...planContext(),
                        workspaceDigest: runRef('workspace-tree.txt'),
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
                            fileState: newFileState(),
                            signal,
                            validator: validateVerifierOutput,
                            ...providerOptions('verifier_high', 'verifier'),
                            maxSteps: 6,
                            idleTimeoutMs: 120_000,
                            onLog: (l) => eventBus.emit({ type: 'node_status', role: 'verifier', status: 'active', logLine: l }),
                        });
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
                    const attemptRef = await captureCheckpoint(workspaceCwd, runDir, state.workspace.vcs_mode, `integration_attempt_${nextRetry}`, signal).catch(() => null);
                    const repair = {
                        attempt: nextRetry,
                        defects: intEffectiveBlocking.length > 0 ? intEffectiveBlocking : intVer.ok ? intVer.value.defects : [],
                        deterministicFailures: detFails,
                    };
                    writeJsonArtifact(workspaceCwd, runDir, 'pending_integration_repair', repair);
                    state = saveRunState(runDir, { ...state, integration_verification: {
                            ...state.integration_verification,
                            repair_pending: true,
                            status: 'running',
                            retries: nextRetry,
                            last_report_path: reportRel,
                            blocking_defects: intEffectiveBlocking,
                            attempt_ref: attemptRef,
                        } });
                }
            }
            // ------------------------------------------------------------------
            // 5. COMPLETED
            // ------------------------------------------------------------------
            const incomplete = unresolvedPhaseDetail(state.phases);
            if (incomplete)
                return failRun(incomplete);
            if (state.integration_verification.required && state.integration_verification.status !== 'passed') {
                return failRun('Required integration verification has not passed.');
            }
            break execution;
        }
        state = saveRunState(runDir, { ...state, failure_detail: undefined, budget_pause: undefined });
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
        if (err instanceof ProviderBudgetExceededError) {
            const blockers = providerBudgetBlockers(state, minimumDeniedTokens);
            state = budgetBlockedState({ ...state,
                budget_pause: { return_to: state.fsm_state, minimum_tokens: minimumDeniedTokens },
            }, blockers.length ? blockers : [err.message]);
            state = emitTransition('BLOCKED_NEEDS_USER');
            eventBus.emit({ type: 'run_finished', fsmState: 'BLOCKED_NEEDS_USER', interruptedRole: activeAgentRole,
                summary: [state.userQuestion, state.circuit_breaker.trip_reason].filter(Boolean).join('\n') });
            return state;
        }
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
    async function runIntegrationRepair(repair) {
        let handedOff = false;
        let escalation = null;
        activeAgentRole = coderRole;
        const result = await runRoleSession({
            role: 'coder', binding: getBinding('coder'), config, effort,
            systemPrompt: CODER_SYSTEM_PROMPT,
            userPrompt: [environmentHeader, `## Original Goal\n${state.user_goal}`, `## Approved Plan Reference\n${runRef('PLAN.md')}`,
                state.ownerResolution ? `## Owner Resolution\n${state.ownerResolution}` : '', buildCoderRetryUserMessage(repair)].join('\n\n'),
            registry: createCoderRegistry({
                authoritativeChecks: workspaceChecks(state.integration_verification.commands),
                onPassOver: () => { handedOff = true; },
                onEscalateBlocker: (payload) => { escalation = payload; },
            }),
            workspaceCwd, fileState: newFileState(), signal, ...providerOptions('coder', coderRole), maxSteps: 14,
            shouldStopAfterToolBatch: () => handedOff || escalation !== null,
            onBeforeFileMutate,
            onToolOutput: ({ output }) => eventBus.emit({ type: 'node_status', role: coderRole, status: 'active', outputText: output }),
            onLog: (l) => eventBus.emit({ type: 'node_status', role: coderRole, status: 'active', logLine: l }),
        });
        if (result.aborted)
            return 'aborted';
        state = saveRunState(runDir, { ...state, integration_verification: { ...state.integration_verification, repair_pending: false } });
        const esc = escalation;
        const phase = state.phases.at(-1);
        if (esc && phase)
            return handleEscalation({ ...esc,
                reason: esc.reason, affectedContracts: esc.affected_contracts, suggestedChange: esc.suggested_change,
                phase, recentDefects: repair.defects, deterministicFailures: repair.deterministicFailures,
            });
        return 'repaired';
    }
    async function handleEscalation(escParams, resuming = false) {
        const blockerSignature = hashErrorSignature(escParams.reason + '\n' +
            (escParams.deterministicFailures ?? []).map((f) => `${f.command}\n${f.output}`).join('\n'));
        const signatures = state.blockerSignatures ?? [];
        if ((!resuming && signatures.at(-1) === blockerSignature) || state.circuit_breaker.tripped) {
            blockForOwner(`Repeated blocker: ${escParams.reason}`);
            return 'blocked';
        }
        if (!resuming)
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
        if (!resuming) {
            const { phase, ...handoff } = escParams;
            writeJsonArtifact(workspaceCwd, runDir, 'pending_escalation', { ...handoff, phaseId: phase.phase_id });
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
            fileState: newFileState(),
            signal,
            ...providerOptions('orchestrator', rootRole),
            maxSteps: 10,
            shouldStopAfterToolBatch: () => revisedPlan !== null || submittedDecision !== null,
            onLog: (l) => eventBus.emit({
                type: 'node_status',
                role: 'orchestrator',
                status: 'escalated',
                logLine: l,
            }),
        });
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
        let invalidReplanDetail = '';
        if (!revisedPlan) {
            const parsed = extractJsonFromText(escSession.finalText);
            if (parsed.ok) {
                const envelope = parsed.value;
                const checked = validateOrchestratorPlanPayload(envelope?.nextAction === 'replan' ? envelope.plan : parsed.value, { allowUnlockedPaths, workspaceRoot: workspaceCwd });
                if (checked.ok)
                    revisedPlan = checked.value;
                else
                    invalidReplanDetail = checked.errors.join('; ');
            }
        }
        if (!revisedPlan) {
            blockForOwner(`Orchestrator could not produce a valid revised plan: ${[escParams.reason, invalidReplanDetail].filter(Boolean).join(' — ')}`);
            return 'blocked';
        }
        const revisedIds = new Set(revisedPlan.phases.map((p) => p.phase_id));
        const retainedVerified = state.phases.filter((p) => p.status === 'verified' && !revisedIds.has(p.phase_id));
        const chosenRevisedPlan = normalizePlan({ ...revisedPlan, phases: [...retainedVerified, ...revisedPlan.phases] });
        const rebuiltPhases = buildPhasesFromPlan(chosenRevisedPlan, state.mode, state.phases);
        const graphErrors = phaseDependencyErrors(rebuiltPhases);
        if (graphErrors.length) {
            blockForOwner(`Invalid effective replan: ${graphErrors.join(' ')}`);
            return 'blocked';
        }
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
        warmCoderSessions.clear();
        warmCoderFiles.clear();
        for (const ph of rebuiltPhases) {
            if (ph.status !== 'verified') {
                clearCoderSessionMessages(runDir, ph.phase_id);
            }
        }
        const integrationRequired = state.mode === 'orchestrator' &&
            (chosenRevisedPlan.sizing_tier === 'large' || chosenRevisedPlan.integration_checks.length > 0);
        latestPlanPayload = chosenRevisedPlan;
        writeJsonArtifact(workspaceCwd, runDir, `plan_v${state.plan.version + 1}`, chosenRevisedPlan);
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
    if (state.fsm_state === 'FAILED' && state.failure_detail)
        lines.push('', `**Failure:** ${state.failure_detail}`);
    if (state.fsm_state === 'BLOCKED_NEEDS_USER') {
        if (state.userQuestion)
            lines.push('', `**Input needed:** ${state.userQuestion}`);
        if (state.missingInputs?.length)
            lines.push('', ...state.missingInputs.map((input) => `- ${input}`));
        if (state.missingInputs?.some((input) => input.startsWith(BUDGET_INPUT_PREFIX))) {
            lines.push('', `To authorize higher ceilings on this run: \`/${state.mode} resume ${state.run_id} [--max-calls N] [--max-tokens N]\`.`);
        }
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
