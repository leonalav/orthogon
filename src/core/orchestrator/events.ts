import type { FsmState, RunMode, SizingTier, VerifierTier } from './schema.js';

export type NodeVisualStatus =
  | 'idle'
  | 'active'
  | 'passed'
  | 'retrying'
  | 'escalated'
  | 'failed'
  | 'blocked'
  | 'skipped';

export type TreeNodeRole =
  | 'orchestrator'
  | 'researcher'
  | 'explorer'
  | 'plan_reviewer'
  | 'coder'
  | 'verifier'
  | 'planner'
  | 'executor';

export interface ActiveEdgeHighlight {
  from: TreeNodeRole;
  to: TreeNodeRole;
  label: string;
  style: 'normal' | 'diff' | 'retry' | 'escalate';
}

export interface AgentNodeState {
  role: TreeNodeRole;
  label: string;
  status: NodeVisualStatus;
  modelAlias: string | null;
  tokens: number;
  detail: string;
  currentAction: string;
  logs: string[];
  detailedLogs: string[];
}

export interface HierarchyTreeViewState {
  runId: string;
  mode: RunMode;
  fsmState: FsmState;
  sizingTier: SizingTier;
  phaseIndex: number;
  phaseTotal: number;
  activePhaseId: string | null;
  activePhaseTitle: string | null;
  retryCount: number;
  maxRetries: number;
  verifierTier: VerifierTier | 'auto';
  totalCostUsd: number;
  activeEdge: ActiveEdgeHighlight | null;
  nodes: Record<TreeNodeRole, AgentNodeState>;
}

export type OrchestratorEvent =
  | {
      type: 'run_started';
      runId: string;
      mode: RunMode;
      models: Record<string, string | null>;
    }
  | {
      type: 'fsm_transition';
      fsmState: FsmState;
      sizingTier?: SizingTier;
      phaseIndex?: number;
      phaseTotal?: number;
      activePhaseId?: string | null;
      activePhaseTitle?: string | null;
    }
  | {
      type: 'node_status';
      role: TreeNodeRole;
      status: NodeVisualStatus;
      detail?: string;
      currentAction?: string;
      modelAlias?: string | null;
      tokensDelta?: number;
      costDeltaUsd?: number;
      logLine?: string;
      outputText?: string;
    }
  | {
      type: 'edge_active';
      edge: ActiveEdgeHighlight | null;
      retryCount?: number;
      maxRetries?: number;
      verifierTier?: VerifierTier | 'auto';
    }
  | {
      type: 'deterministic_gate';
      scope: 'phase' | 'integration';
      phaseId: string | null;
      output: import('./roleRunner.js').DeterministicCommandOutput;
      reused: boolean;
    }
  | {
      type: 'run_finished';
      health?: import('./schema.js').TelemetryState['health'];
      fsmState: FsmState;
      summary: string;
      interruptedRole?: TreeNodeRole;
    };

export type OrchestratorEventListener = (event: OrchestratorEvent) => void;

export class OrchestratorEventBus {
  private readonly listeners = new Set<OrchestratorEventListener>();

  subscribe(listener: OrchestratorEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: OrchestratorEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from engine execution
      }
    }
  }
}

function makeNode(
  role: TreeNodeRole,
  label: string,
  modelAlias: string | null,
  status: NodeVisualStatus = 'idle',
  detail = 'idle',
): AgentNodeState {
  return {
    role,
    label,
    status,
    modelAlias,
    tokens: 0,
    detail,
    currentAction: detail,
    logs: [],
    detailedLogs: [],
  };
}

function formatOutputBlockLines(outputText: string, maxLines = 24): string[] {
  const normalized = outputText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  while (lines.length > 0 && lines[0].trim() === '') {
    lines.shift();
  }
  if (lines.length === 0) return [];
  const head = lines.slice(0, maxLines).map((l) => `  │ ${l}`);
  if (lines.length > maxLines) {
    head.push(`  │ … (+${lines.length - maxLines} more lines)`);
  }
  return head;
}

export function createInitialTreeViewState(params: {
  runId: string;
  mode: RunMode;
  models: Record<string, string | null>;
}): HierarchyTreeViewState {
  const { runId, mode, models } = params;
  const pickAlias = (key: string): string | null => models[key] ?? null;
  const verifierAlias =
    mode === 'orchestrator'
      ? pickAlias('verifier_medium') || pickAlias('verifier_high')
      : pickAlias('verifier');

  const researcherAlias = pickAlias('researcher');
  const explorerAlias = pickAlias('explorer');

  const nodes: Record<TreeNodeRole, AgentNodeState> = {
    orchestrator: makeNode('orchestrator', 'ORCHESTRATOR', pickAlias('orchestrator')),
    researcher: makeNode(
      'researcher',
      'RESEARCHER',
      researcherAlias,
      researcherAlias ? 'idle' : 'skipped',
      researcherAlias ? 'idle' : 'off',
    ),
    explorer: makeNode(
      'explorer',
      'EXPLORER',
      explorerAlias,
      explorerAlias ? 'idle' : 'skipped',
      explorerAlias ? 'idle' : 'off',
    ),
    plan_reviewer: makeNode('plan_reviewer', 'PLAN REVIEW', pickAlias('plan_reviewer')),
    coder: makeNode('coder', 'CODER', pickAlias('coder')),
    verifier: makeNode(
      'verifier',
      'VERIFIER',
      verifierAlias,
      mode === 'plan' && !verifierAlias ? 'skipped' : 'idle',
      mode === 'plan' && !verifierAlias ? 'off' : 'waiting',
    ),
    planner: makeNode('planner', 'PLANNER', pickAlias('planner')),
    executor: makeNode('executor', 'EXECUTOR', pickAlias('executor')),
  };

  return {
    runId,
    mode,
    fsmState: 'INIT',
    sizingTier: mode === 'plan' ? 'small' : 'unclassified',
    phaseIndex: 0,
    phaseTotal: 0,
    activePhaseId: null,
    activePhaseTitle: null,
    retryCount: 0,
    maxRetries: mode === 'plan' ? 2 : 3,
    verifierTier: mode === 'orchestrator' ? 'auto' : verifierAlias ? 'medium' : 'skipped',
    totalCostUsd: 0,
    activeEdge: null,
    nodes,
  };
}

export function applyOrchestratorEvent(
  state: HierarchyTreeViewState,
  event: OrchestratorEvent,
): HierarchyTreeViewState {
  if (event.type === 'run_started') {
    return createInitialTreeViewState({
      runId: event.runId,
      mode: event.mode,
      models: event.models,
    });
  }

  if (event.type === 'fsm_transition') {
    return {
      ...state,
      fsmState: event.fsmState,
      ...(event.sizingTier !== undefined ? { sizingTier: event.sizingTier } : {}),
      ...(event.phaseIndex !== undefined ? { phaseIndex: event.phaseIndex } : {}),
      ...(event.phaseTotal !== undefined ? { phaseTotal: event.phaseTotal } : {}),
      ...(event.activePhaseId !== undefined ? { activePhaseId: event.activePhaseId } : {}),
      ...(event.activePhaseTitle !== undefined
        ? { activePhaseTitle: event.activePhaseTitle }
        : {}),
    };
  }

  if (event.type === 'edge_active') {
    return {
      ...state,
      activeEdge: event.edge,
      ...(event.retryCount !== undefined ? { retryCount: event.retryCount } : {}),
      ...(event.maxRetries !== undefined ? { maxRetries: event.maxRetries } : {}),
      ...(event.verifierTier !== undefined ? { verifierTier: event.verifierTier } : {}),
    };
  }

  if (event.type === 'node_status') {
    const prev = state.nodes[event.role];
    const nextLogs = event.logLine
      ? [...prev.logs, event.logLine].slice(-200)
      : prev.logs;
    const outputLines = event.outputText ? formatOutputBlockLines(event.outputText) : [];
    const appendedDetailed = [
      ...(event.logLine ? [event.logLine] : []),
      ...outputLines,
    ];
    const nextDetailedLogs =
      appendedDetailed.length > 0
        ? [...prev.detailedLogs, ...appendedDetailed].slice(-800)
        : prev.detailedLogs;
    return {
      ...state,
      totalCostUsd: state.totalCostUsd + (event.costDeltaUsd ?? 0),
      nodes: {
        ...state.nodes,
        [event.role]: {
          ...prev,
          status: event.status,
          ...(event.detail !== undefined ? { detail: event.detail } : {}),
          ...(event.currentAction !== undefined
            ? { currentAction: event.currentAction }
            : event.logLine
              ? { currentAction: event.logLine }
              : event.detail !== undefined
                ? { currentAction: event.detail }
                : {}),
          ...(event.modelAlias !== undefined ? { modelAlias: event.modelAlias } : {}),
          tokens: prev.tokens + (event.tokensDelta ?? 0),
          logs: nextLogs,
          detailedLogs: nextDetailedLogs,
        },
      },
    };
  }

  if (event.type === 'deterministic_gate') return state;

  // run_finished
  const rootRole: TreeNodeRole = state.mode === 'orchestrator' ? 'orchestrator' : 'planner';
  const rootStatus: NodeVisualStatus =
    event.fsmState === 'COMPLETED'
      ? 'passed'
      : event.fsmState === 'FAILED'
        ? 'failed'
        : 'blocked';
  const updatedNodes = { ...state.nodes };
  for (const roleKey of Object.keys(updatedNodes) as TreeNodeRole[]) {
    const node = updatedNodes[roleKey];
    if (event.interruptedRole && roleKey === event.interruptedRole) {
      const errLine = `✕ Interrupted: ${event.summary}`;
      updatedNodes[roleKey] = {
        ...node,
        status: 'failed',
        detail: 'interrupted',
        currentAction: `Interrupted: ${event.summary.slice(0, 80)}`,
        logs: [...node.logs, errLine].slice(-200),
        detailedLogs: [...node.detailedLogs, errLine].slice(-800),
      };
    } else if (roleKey === rootRole) {
      updatedNodes[roleKey] = {
        ...node,
        status: rootStatus,
        detail: event.summary,
        currentAction: event.summary,
        logs: [...node.logs, event.summary].slice(-200),
        detailedLogs: [...node.detailedLogs, event.summary].slice(-800),
      };
    } else if (node.status === 'active' || node.status === 'retrying') {
      updatedNodes[roleKey] = {
        ...node,
        status: event.fsmState === 'COMPLETED' ? 'passed' : 'blocked',
        detail: event.fsmState === 'COMPLETED' ? 'done' : 'paused',
        currentAction: event.fsmState === 'COMPLETED' ? 'Done' : 'Paused',
      };
    }
  }
  return {
    ...state,
    fsmState: event.fsmState,
    activeEdge: null,
    nodes: updatedNodes,
  };
}
