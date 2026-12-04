import type { InterruptResumeRequest } from '../../ui/components/InterruptResumeBar.js';
import type { AgentMode } from '../../ui/components/StatusBar.js';
import {
  type ChatEntry,
  type ChatSessionRecord,
  deriveFallbackTitle,
  type OrchestratorTelemetrySnapshot,
} from '../sessions.js';
import {
  createInitialTreeViewState,
  type HierarchyTreeViewState,
  type NodeVisualStatus,
  type TreeNodeRole,
} from './events.js';
import type { AgentRunState, RunMode } from './schema.js';
import {
  type ContinuationCheckpoint,
  getRunDir,
  listRunStates,
  loadContinuationCheckpoint,
  loadRunState,
  NON_TERMINAL_FSM_STATES,
  readDecisionsMarkdown,
  readPlanMarkdown,
} from './stateStore.js';

const VALID_TREE_ROLES: readonly TreeNodeRole[] = [
  'orchestrator',
  'researcher',
  'explorer',
  'plan_reviewer',
  'coder',
  'verifier',
  'planner',
  'executor',
];

function isValidTreeRole(raw: unknown): raw is TreeNodeRole {
  return typeof raw === 'string' && VALID_TREE_ROLES.includes(raw as TreeNodeRole);
}

/** Find the most recent `orchestratorRunId` attached to any entry in a chat session. */
export function findLatestSessionOrchestratorRunId(entries: readonly ChatEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const rid = entries[i]?.orchestratorRunId;
    if (typeof rid === 'string' && rid.trim()) {
      return rid.trim();
    }
  }
  return null;
}

function summarizeRunTelemetry(state: AgentRunState): OrchestratorTelemetrySnapshot {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let calls = 0;
  for (const roleStats of Object.values(state.telemetry.by_role)) {
    inputTokens += roleStats.input_tokens;
    outputTokens += roleStats.output_tokens;
    cachedInputTokens += roleStats.cached_input_tokens;
    calls += roleStats.calls;
  }
  return {
    costUsd: state.telemetry.total_cost_usd,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    calls,
  };
}

/**
 * Merge orchestrator/plan telemetry into a ChatSessionRecord idempotently by runId.
 * Safe to invoke on both interruption and resumed completion without double counting.
 */
export function mergeOrchestratorUsageIntoSession(
  session: ChatSessionRecord,
  state: AgentRunState,
): ChatSessionRecord {
  const curr = summarizeRunTelemetry(state);
  const prev = session.orchestratorTelemetrySynced?.[state.run_id] ?? {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    calls: 0,
  };

  const dCost = Math.max(0, curr.costUsd - prev.costUsd);
  const dIn = Math.max(0, curr.inputTokens - prev.inputTokens);
  const dOut = Math.max(0, curr.outputTokens - prev.outputTokens);
  const dCache = Math.max(0, curr.cachedInputTokens - prev.cachedInputTokens);
  const dCalls = Math.max(0, curr.calls - prev.calls);

  let maxRoleFootprint = 0;
  for (const roleStats of Object.values(state.telemetry.by_role)) {
    const fp = roleStats.input_tokens + roleStats.cached_input_tokens + roleStats.output_tokens;
    if (fp > maxRoleFootprint) maxRoleFootprint = fp;
  }

  const nextUsage = {
    ...session.usage,
    turns: session.usage.turns + dCalls,
    inputTokens: session.usage.inputTokens + dIn,
    outputTokens: session.usage.outputTokens + dOut,
    cacheReadTokens: session.usage.cacheReadTokens + dCache,
    totalCostUsd: session.usage.totalCostUsd + dCost,
    lastTurnActiveContextTokens:
      maxRoleFootprint > 0 ? maxRoleFootprint : session.usage.lastTurnActiveContextTokens,
  };

  const grandTokens =
    nextUsage.inputTokens +
    nextUsage.cacheReadTokens +
    nextUsage.cacheWriteTokens +
    nextUsage.outputTokens +
    nextUsage.reasoningTokens;

  const shouldTitle =
    !session.titleGenerated &&
    (session.title === 'New Chat' || session.title === 'Untitled Chat') &&
    state.user_goal.trim().length > 0;

  return {
    ...session,
    mode: state.mode === 'orchestrator' ? 'ORCHESTRATOR' : 'PLAN',
    title: shouldTitle ? deriveFallbackTitle(state.user_goal) : session.title,
    costUsd: nextUsage.totalCostUsd,
    totalTokens: grandTokens,
    usage: nextUsage,
    orchestratorTelemetrySynced: {
      ...(session.orchestratorTelemetrySynced ?? {}),
      [state.run_id]: curr,
    },
  };
}

function inferRoleFromState(
  state: AgentRunState,
  cp?: ContinuationCheckpoint | null,
): TreeNodeRole {
  if (isValidTreeRole(cp?.activeRole)) {
    return cp.activeRole;
  }
  const rootRole: TreeNodeRole = state.mode === 'orchestrator' ? 'orchestrator' : 'planner';
  const coderRole: TreeNodeRole = state.mode === 'orchestrator' ? 'coder' : 'executor';
  switch (state.fsm_state) {
    case 'DISCOVERING':
      if (state.discovery.explorer_artifacts.length === 0 && state.models.explorer) {
        return 'explorer';
      }
      if (
        state.mode === 'orchestrator' &&
        state.discovery.researcher_artifacts.length === 0 &&
        state.models.researcher
      ) {
        return 'researcher';
      }
      return rootRole;
    case 'REVIEWING_PLAN':
      return 'plan_reviewer';
    case 'VERIFYING_PHASE':
    case 'INTEGRATION_VERIFYING':
      return 'verifier';
    case 'EXECUTING_PHASE':
      return coderRole;
    default:
      return rootRole;
  }
}

/** Rebuild an OrchestratorTreePanel view state from persisted AgentRunState + continuation.json. */
export function reconstructTreeFromRunState(
  state: AgentRunState,
  cp?: ContinuationCheckpoint | null,
): HierarchyTreeViewState {
  const tree = createInitialTreeViewState({
    runId: state.run_id,
    mode: state.mode,
    models: state.models,
  });

  const rootRole: TreeNodeRole = state.mode === 'orchestrator' ? 'orchestrator' : 'planner';
  const coderRole: TreeNodeRole = state.mode === 'orchestrator' ? 'coder' : 'executor';

  const roleTokens = (roleKey: string): number => {
    const r = state.telemetry.by_role[roleKey];
    if (!r) return 0;
    return r.input_tokens + r.output_tokens + r.cached_input_tokens;
  };

  tree.fsmState = state.fsm_state;
  tree.sizingTier = state.sizing_tier;
  tree.phaseTotal = state.phases.length;
  tree.activePhaseId = state.active_phase_id ?? null;
  const activeIdx = state.active_phase_id
    ? state.phases.findIndex((p) => p.phase_id === state.active_phase_id)
    : -1;
  tree.phaseIndex =
    activeIdx >= 0
      ? activeIdx + 1
      : state.phases.filter((p) => p.status === 'verified' || p.status === 'skipped').length;
  tree.totalCostUsd = state.telemetry.total_cost_usd;

  tree.nodes[rootRole].tokens = roleTokens(rootRole);
  tree.nodes.explorer.tokens = roleTokens('explorer');
  tree.nodes.researcher.tokens = roleTokens('researcher');
  tree.nodes.plan_reviewer.tokens = roleTokens('plan_reviewer');
  tree.nodes[coderRole].tokens = roleTokens(coderRole);
  tree.nodes.verifier.tokens =
    state.mode === 'orchestrator'
      ? roleTokens('verifier_medium') + roleTokens('verifier_high')
      : roleTokens('verifier');

  if (state.discovery.explorer_artifacts.length > 0) {
    tree.nodes.explorer.status = 'passed';
    tree.nodes.explorer.detail = `${state.discovery.explorer_artifacts.length} artifact(s)`;
    tree.nodes.explorer.currentAction = 'Discovery complete';
  }
  if (state.discovery.researcher_artifacts.length > 0) {
    tree.nodes.researcher.status = 'passed';
    tree.nodes.researcher.detail = `${state.discovery.researcher_artifacts.length} artifact(s)`;
    tree.nodes.researcher.currentAction = 'Research complete';
  }
  if (state.plan.reviewer_status === 'approved') {
    tree.nodes.plan_reviewer.status = 'passed';
    tree.nodes.plan_reviewer.detail = `approved (${state.plan.review_iterations})`;
  } else if (state.plan.reviewer_status === 'skipped') {
    tree.nodes.plan_reviewer.status = 'skipped';
    tree.nodes.plan_reviewer.detail = 'skipped';
  } else if (state.plan.reviewer_status === 'exhausted') {
    tree.nodes.plan_reviewer.status = 'escalated';
    tree.nodes.plan_reviewer.detail = `exhausted (${state.plan.review_iterations})`;
  }

  if (state.fsm_state === 'COMPLETED') {
    tree.nodes[rootRole].status = 'passed';
    tree.nodes[rootRole].detail = `Completed ${state.phases.length} phase(s)`;
    tree.nodes[coderRole].status = 'passed';
    tree.nodes[coderRole].detail = 'done';
    if (tree.nodes.verifier.status !== 'skipped') {
      tree.nodes.verifier.status = 'passed';
      tree.nodes.verifier.detail = 'PASS';
    }
    return tree;
  }

  const rootStatus: NodeVisualStatus =
    state.fsm_state === 'FAILED' ? 'failed' : 'blocked';
  tree.nodes[rootRole].status = rootStatus;
  tree.nodes[rootRole].detail =
    state.fsm_state === 'ABORTED' ? 'paused' : state.fsm_state.toLowerCase();

  const activeRole = inferRoleFromState(state, cp);
  const isInterrupted =
    NON_TERMINAL_FSM_STATES.has(state.fsm_state) || state.fsm_state === 'FAILED';
  const nodeStatus: NodeVisualStatus = isInterrupted ? 'failed' : 'blocked';
  const nodeDetail = state.fsm_state === 'ABORTED' ? 'paused' : 'interrupted';

  tree.nodes[activeRole] = {
    ...tree.nodes[activeRole],
    status: nodeStatus,
    detail: nodeDetail,
    currentAction: cp?.lastAction || `${nodeDetail} (${state.fsm_state})`,
    logs: cp?.recentActions ? [...cp.recentActions] : tree.nodes[activeRole].logs,
    detailedLogs: cp?.recentActions ? [...cp.recentActions] : tree.nodes[activeRole].detailedLogs,
  };

  return tree;
}

/** Build an InterruptResumeRequest when a persisted run stopped in an interrupted/failed state. */
export function buildInterruptResumeRequestFromRunState(
  state: AgentRunState,
  cp?: ContinuationCheckpoint | null,
): InterruptResumeRequest | null {
  if (!NON_TERMINAL_FSM_STATES.has(state.fsm_state) && state.fsm_state !== 'FAILED') {
    return null;
  }
  const role = inferRoleFromState(state, cp);
  return {
    runId: state.run_id,
    mode: state.mode,
    role,
    fsmState: state.fsm_state,
    phaseId: cp?.phaseId ?? state.active_phase_id ?? null,
    error: cp?.lastAction || `Run stopped in ${state.fsm_state}`,
  };
}

function extractModeGoalFromEntryText(text: string): { mode: RunMode; goal: string } | null {
  const m = text.trim().match(/^\/(orchestrator|orch|plan)\s+(.+)$/is);
  if (!m) return null;
  const mode: RunMode = m[1].toLowerCase() === 'plan' ? 'plan' : 'orchestrator';
  const goal = m[2].replace(/\s*--auto\b/gi, '').trim();
  if (!goal || /^(resume|status|runs|list|config|configure|inspect)\b/i.test(goal)) {
    return null;
  }
  return { mode, goal };
}

/** Resolve associated orchestrator/plan run state, tree, interrupt banner, and inferred mode when resuming a chat session. */
export function resolveSessionResumeTarget(
  session: ChatSessionRecord,
  workspaceCwd: string,
): {
  runState: AgentRunState | null;
  checkpoint: ContinuationCheckpoint | null;
  tree: HierarchyTreeViewState | null;
  interruptRequest: InterruptResumeRequest | null;
  inferredMode: AgentMode;
} {
  let runState: AgentRunState | null = null;
  let checkpoint: ContinuationCheckpoint | null = null;

  const directRunId = findLatestSessionOrchestratorRunId(session.entries);
  if (directRunId) {
    const rDir = getRunDir(workspaceCwd, directRunId);
    runState = loadRunState(rDir);
    if (runState) {
      checkpoint = loadContinuationCheckpoint(rDir);
    }
  }

  // Fallback for legacy unlinked sessions (e.g. session saved before orchestratorRunId linking)
  if (!runState) {
    let latestModePrompt: { mode: RunMode; goal: string } | null = null;
    for (let i = session.entries.length - 1; i >= 0; i--) {
      const e = session.entries[i];
      if (e.role === 'user') {
        const parsed = extractModeGoalFromEntryText(e.text);
        if (parsed) {
          latestModePrompt = parsed;
          break;
        }
      }
    }

    if (latestModePrompt) {
      const allRuns = listRunStates(workspaceCwd);
      for (const r of allRuns) {
        if (r.mode !== latestModePrompt.mode) continue;
        const rDir = getRunDir(workspaceCwd, r.run_id);
        const cp = loadContinuationCheckpoint(rDir);
        const goalNorm = r.user_goal.trim();
        const promptNorm = latestModePrompt.goal.trim();
        if (
          cp?.sessionId === session.id ||
          goalNorm === promptNorm ||
          goalNorm.startsWith(promptNorm.slice(0, 64)) ||
          promptNorm.startsWith(goalNorm.slice(0, 64))
        ) {
          runState = r;
          checkpoint = cp;
          break;
        }
      }
    }
  }

  const tree = runState ? reconstructTreeFromRunState(runState, checkpoint) : null;
  const interruptRequest = runState
    ? buildInterruptResumeRequestFromRunState(runState, checkpoint)
    : null;

  let inferredMode: AgentMode = session.mode;
  if (runState) {
    if (session.mode === 'ORCHESTRATOR' || runState.fsm_state !== 'COMPLETED') {
      inferredMode = runState.mode === 'orchestrator' ? 'ORCHESTRATOR' : 'PLAN';
    }
  } else if (
    session.entries.some(
      (e) => e.role === 'user' && /^\/(orchestrator|orch)\b/i.test(e.text.trim()),
    ) &&
    session.mode === 'CODE'
  ) {
    inferredMode = 'ORCHESTRATOR';
  }

  return { runState, checkpoint, tree, interruptRequest, inferredMode };
}

/** Pick the best run ID to resume for `/orchestrator resume` or `/plan resume`. */
export function pickOrchestratorResumeRunId(params: {
  explicitRunId?: string;
  targetMode: RunMode;
  sessionEntries: readonly ChatEntry[];
  workspaceRuns: readonly AgentRunState[];
}): string | null {
  const { explicitRunId, targetMode, sessionEntries, workspaceRuns } = params;
  if (explicitRunId?.trim()) {
    return explicitRunId.trim();
  }

  const runById = new Map(workspaceRuns.map((r) => [r.run_id, r]));
  const sessionRunId = findLatestSessionOrchestratorRunId(sessionEntries);
  const sessionRun = sessionRunId ? runById.get(sessionRunId) : undefined;

  if (sessionRun && sessionRun.mode === targetMode && sessionRun.fsm_state !== 'COMPLETED') {
    return sessionRun.run_id;
  }

  const latestIncomplete = workspaceRuns.find(
    (r) => r.mode === targetMode && r.fsm_state !== 'COMPLETED',
  );
  if (latestIncomplete) {
    return latestIncomplete.run_id;
  }

  if (sessionRun && sessionRun.mode === targetMode) {
    return sessionRun.run_id;
  }

  return workspaceRuns.find((r) => r.mode === targetMode)?.run_id ?? null;
}

const RESUME_FOLLOWUP_RE =
  /^(continue|resume|retry|keep going|go on|proceed|try again|pick up|carry on)$/;

/** Decide whether a follow-up prompt in ORCHESTRATOR mode resumes an incomplete run or starts a context-aware continuation run. */
export function classifyOrchestratorFollowUp(params: {
  input: string;
  latestRun: AgentRunState | null;
}): { kind: 'resume_run'; runId: string; userReply?: string } | { kind: 'new_continuation_run'; goal: string } {
  const trimmed = params.input.trim();
  if (params.latestRun?.fsm_state === 'BLOCKED_NEEDS_USER' && !/^\/(?:cancel|new)\b/i.test(trimmed)) {
    return { kind: 'resume_run', runId: params.latestRun.run_id, userReply: trimmed };
  }
  const normalized = trimmed.toLowerCase().replace(/[.!?,;:]+$/g, '').trim();
  if (
    params.latestRun &&
    params.latestRun.fsm_state !== 'COMPLETED' &&
    RESUME_FOLLOWUP_RE.test(normalized)
  ) {
    return { kind: 'resume_run', runId: params.latestRun.run_id };
  }
  return { kind: 'new_continuation_run', goal: trimmed };
}

/** Build a compact conversation + prior-run summary for follow-up /orchestrator goals. */
export function buildOrchestratorConversationContext(
  entries: readonly ChatEntry[],
  workspaceCwd: string,
  maxChars = 8000,
): string {
  const relevant = entries
    .filter((e) => {
      if (e.role === 'user') {
        return e.turnKind !== 'command';
      }
      if (e.role === 'assistant') {
        return Boolean(e.text.trim());
      }
      if (e.role === 'system') {
        return /error|interrupted|stopped|aborted|resum|reverted|failed/i.test(e.text);
      }
      return false;
    })
    .slice(-10);

  const lines: string[] = [];
  for (const e of relevant) {
    const label = e.role === 'user' ? 'User' : e.role === 'assistant' ? 'Assistant' : 'System';
    lines.push(`- **${label}:** ${e.text.trim().slice(0, 1200)}`);
  }

  const latestRunId = findLatestSessionOrchestratorRunId(entries);
  if (latestRunId) {
    const rDir = getRunDir(workspaceCwd, latestRunId);
    const runState = loadRunState(rDir);
    if (runState) {
      lines.push('');
      lines.push(`### Prior Run Summary (${runState.run_id})`);
      lines.push(`- Mode: /${runState.mode} · State: ${runState.fsm_state} · Original Goal: ${runState.user_goal}`);
      if (runState.phases.length > 0) {
        lines.push(
          `- Phases: ${runState.phases.map((p) => `${p.phase_id}(${p.status})`).join(', ')}`,
        );
      }
      const planMd = readPlanMarkdown(rDir).trim();
      if (planMd) {
        lines.push('', '#### Prior PLAN.md (excerpt)', planMd.slice(0, 2500));
      }
      const decisionsMd = readDecisionsMarkdown(rDir).trim();
      if (decisionsMd) {
        lines.push('', '#### Prior DECISIONS.md (excerpt)', decisionsMd.slice(0, 1500));
      }
    }
  }

  const joined = lines.join('\n').trim();
  if (joined.length <= maxChars) return joined;
  return joined.slice(0, maxChars - 24) + '\n... [context truncated]';
}
