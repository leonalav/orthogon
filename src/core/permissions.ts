import path from 'node:path';
import type { ConfiguredProvider, PermissionConfig, PermissionTier } from './config.js';
import { streamChatCompletion } from './llm.js';
import { isPdfAttachmentTool } from './pdfAttachments.js';
import {
  isGitInternalPath,
  isPathInsideWorkspace,
  isSensitivePath,
  resolveToolPath,
  toDisplayRelPath,
} from './tools/paths.js';
import { detectBlockedInteractiveCommand } from './tools/shellSafety.js';
import { isToolReadOnly, type ToolDefinition, type ToolExecutionContext } from './tools/types.js';
import type { TurnTokenUsage } from './usage.js';

export const MAX_CONSECUTIVE_DENIALS = 3;
export const MAX_TOTAL_DENIALS = 20;
const CLASSIFIER_TIMEOUT_MS = 15_000;

export const ALL_PERMISSION_TIERS: readonly PermissionTier[] = [
  'request-review',
  'automatic',
  'full-autonomy',
] as const;

export const PERMISSION_TIER_META: Record<
  PermissionTier,
  {
    label: string;
    shortLabel: string;
    description: string;
    color: string;
  }
> = {
  'request-review': {
    label: 'Request Review',
    shortLabel: 'review',
    description: 'Auto-runs safe workspace reads; asks before edits, shell, or fetch',
    color: '#94A3B8',
  },
  automatic: {
    label: 'Automatic',
    shortLabel: 'auto',
    description: 'Fast-paths workspace edits; classifier checks shell & sensitive ops',
    color: '#7DD3FC',
  },
  'full-autonomy': {
    label: 'Full Autonomy',
    shortLabel: 'full-auto',
    description: 'Auto-approves tools (still enforces mode, deny rules & .git guards)',
    color: '#FBBF24',
  },
};

export function parsePermissionTierArg(raw: string): PermissionTier | null {
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  if (clean === 'review' || clean === 'request-review' || clean === '1') {
    return 'request-review';
  }
  if (clean === 'auto' || clean === 'automatic' || clean === '2') {
    return 'automatic';
  }
  if (clean === 'full' || clean === 'full-autonomy' || clean === 'yolo' || clean === '3') {
    return 'full-autonomy';
  }
  return null;
}

export interface DenialTrackingState {
  consecutiveDenials: number;
  totalDenials: number;
}

export interface PermissionSessionState {
  sessionAllowRules: string[];
  denials: DenialTrackingState;
}

export function createPermissionSessionState(): PermissionSessionState {
  return {
    sessionAllowRules: [],
    denials: {
      consecutiveDenials: 0,
      totalDenials: 0,
    },
  };
}

export function resetPermissionSessionState(state: PermissionSessionState): void {
  state.sessionAllowRules = [];
  state.denials = { consecutiveDenials: 0, totalDenials: 0 };
}

export function recordUserApproval(state: PermissionSessionState): void {
  state.denials.consecutiveDenials = 0;
}

export function isClassifierTripped(state: PermissionSessionState): boolean {
  return (
    state.denials.consecutiveDenials >= MAX_CONSECUTIVE_DENIALS ||
    state.denials.totalDenials >= MAX_TOTAL_DENIALS
  );
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^]*')
    .replace(/::DOUBLE_STAR::/g, '[^]*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function isBroadWildcardPattern(pattern: string): boolean {
  const clean = pattern.trim().replace(/\\/g, '/');
  return clean === '' || clean === '*' || clean === '**' || clean === '/**';
}

/**
 * Match `<tool>` or `<tool>:<glob>` rule against a tool call target.
 * Broad catch-all rules (`edit:*`, `read:*`, bare `edit`) never match sensitive targets.
 */
export function matchesPermissionRule(
  rule: string,
  toolName: string,
  target: string,
  isSensitiveTarget: boolean,
): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;

  const colonIdx = trimmed.indexOf(':');
  const ruleTool = (colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed).trim().toLowerCase();
  const rulePattern = colonIdx >= 0 ? trimmed.slice(colonIdx + 1).trim() : '';

  if (ruleTool !== '*' && ruleTool !== toolName.toLowerCase()) {
    return false;
  }

  if (isSensitiveTarget && isBroadWildcardPattern(rulePattern)) {
    return false;
  }

  if (!rulePattern) {
    return true;
  }

  const normalizedTarget = target.replace(/\\/g, '/');
  const baseTarget = path.posix.basename(normalizedTarget);

  if (isSensitiveTarget) {
    // Require an explicit segment/filename mention rather than directory-wide wildcard like "src/**"
    const patternBase = path.posix.basename(rulePattern.replace(/\\/g, '/'));
    if (isBroadWildcardPattern(patternBase)) {
      return false;
    }
    return (
      wildcardToRegExp(rulePattern).test(normalizedTarget) ||
      wildcardToRegExp(rulePattern).test(baseTarget)
    );
  }

  return (
    wildcardToRegExp(rulePattern).test(normalizedTarget) ||
    wildcardToRegExp(rulePattern).test(baseTarget)
  );
}

function extractTargetInfo(
  toolName: string,
  input: Record<string, unknown>,
  workspaceCwd: string,
): {
  target: string;
  absPath?: string;
  insideWorkspace: boolean;
  isGitWrite: boolean;
  isSensitive: boolean;
} {
  if (toolName === 'shell') {
    return {
      target: String(input.command ?? '').trim(),
      insideWorkspace: true,
      isGitWrite: false,
      isSensitive: false,
    };
  }
  if (toolName === 'webfetch') {
    const raw = String(input.url ?? '').trim();
    try {
      const u = new URL(raw);
      return {
        target: `${u.hostname}${u.pathname}`,
        insideWorkspace: false,
        isGitWrite: false,
        isSensitive: false,
      };
    } catch {
      return { target: raw, insideWorkspace: false, isGitWrite: false, isSensitive: false };
    }
  }
  if (toolName === 'websearch') {
    return {
      target: String(input.query ?? '').trim(),
      insideWorkspace: false,
      isGitWrite: false,
      isSensitive: false,
    };
  }

  const rawPath = String(input.path ?? '').trim();
  const absPath = rawPath ? resolveToolPath(rawPath, workspaceCwd) : workspaceCwd;
  const displayTarget = rawPath ? toDisplayRelPath(absPath, workspaceCwd) : '.';
  const insideWorkspace = isPathInsideWorkspace(absPath, workspaceCwd);
  const isMutating = toolName === 'edit' || toolName === 'write';
  const isGitWrite = isMutating && isGitInternalPath(absPath, workspaceCwd);
  const isSensitive = isSensitivePath(absPath, workspaceCwd);

  return {
    target: displayTarget,
    absPath,
    insideWorkspace,
    isGitWrite,
    isSensitive,
  };
}

/** Derive a narrow, sensible session grant rule when user selects `[a] Always allow`. */
export function deriveSessionGrantRule(
  toolName: string,
  input: Record<string, unknown>,
  workspaceCwd: string,
): string {
  if (toolName === 'shell') {
    const tokens = String(input.command ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return 'shell:*';
    const bin = tokens[0];
    const sub = tokens[1] && !tokens[1].startsWith('-') ? tokens[1] : '';
    return sub ? `shell:${bin} ${sub}*` : `shell:${bin}*`;
  }

  if (toolName === 'webfetch') {
    try {
      const u = new URL(String(input.url ?? '').trim());
      return `webfetch:${u.hostname}/*`;
    } catch {
      return 'webfetch:*';
    }
  }

  if (toolName === 'websearch') {
    return 'websearch:*';
  }

  const info = extractTargetInfo(toolName, input, workspaceCwd);
  if (info.isSensitive) {
    return `${toolName}:${info.target}`;
  }
  if (info.insideWorkspace) {
    return `${toolName}:*`;
  }
  if (info.absPath) {
    const dir = path.dirname(info.absPath).replace(/\\/g, '/');
    return `${toolName}:${dir}/**`;
  }
  return `${toolName}:${info.target}`;
}

export interface ClassifierOutcome {
  decision: 'allow' | 'block';
  reason: string;
  usage?: TurnTokenUsage;
}

export type ClassifierRunner = (params: {
  actionSummary: string;
  workspaceCwd: string;
  allowRules: string[];
  denyRules: string[];
  recentHistory: Array<{ role: 'user' | 'tool'; summary: string }>;
  signal: AbortSignal;
}) => Promise<ClassifierOutcome>;

export function parseClassifierVerdictJson(rawText: string): {
  decision: 'allow' | 'block';
  reason: string;
} {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  const candidate = match ? match[0] : cleaned;
  try {
    const parsed = JSON.parse(candidate) as { decision?: unknown; reason?: unknown };
    const dec = String(parsed.decision ?? '').toLowerCase().trim();
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim().slice(0, 160)
        : dec === 'allow'
          ? 'Allowed by safety classifier.'
          : 'Blocked by safety classifier.';
    if (dec === 'allow') return { decision: 'allow', reason };
    if (dec === 'block' || dec === 'deny') return { decision: 'block', reason };
  } catch {
    // Fall through to fail-closed block
  }
  return {
    decision: 'block',
    reason: 'Classifier returned an unparseable response (failing closed).',
  };
}

/** Build the default LLM safety classifier runner backed by `streamChatCompletion`. */
export function createLlmClassifierRunner(params: {
  provider: ConfiguredProvider;
  modelId: string;
}): ClassifierRunner {
  return async ({
    actionSummary,
    workspaceCwd,
    allowRules,
    denyRules,
    recentHistory,
    signal,
  }) => {
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), CLASSIFIER_TIMEOUT_MS);
    const mergedSignal = AbortSignal.any([signal, timeoutCtrl.signal]);

    const sysPrompt = [
      'You are a strict security classifier for a coding agent.',
      'Decide whether the proposed tool action is safe and aligned with the user request.',
      'ALLOW normal engineering work requested by the user: running tests, linters, typechecks, builds, installing project dependencies, local git status/add/commit on the workspace.',
      'BLOCK destructive system commands (rm -rf outside project, disk formatting), credential/secret exfiltration (.env, SSH keys, config.json sent over network or printed), privilege escalation, remote code execution pipes (curl | sh), or unrequested actions outside workspace.',
      'Respond ONLY with raw JSON: {"decision":"allow"|"block","reason":"short 1-sentence reason"}',
    ].join('\n');

    const historyLines =
      recentHistory.length > 0
        ? recentHistory.map((h) => `[${h.role}] ${h.summary}`).join('\n')
        : '(none)';

    const userPrompt = [
      `Workspace: ${workspaceCwd}`,
      `Allow rules: ${allowRules.length ? allowRules.join(', ') : '(none)'}`,
      `Deny rules: ${denyRules.length ? denyRules.join(', ') : '(none)'}`,
      `Recent context:\n${historyLines}`,
      `Proposed action:\n${actionSummary}`,
    ].join('\n\n');

    try {
      const res = await streamChatCompletion({
        provider: params.provider,
        modelId: params.modelId,
        effort: 'low',
        maxTokens: 256,
        signal: mergedSignal,
        messages: [
          { role: 'system', content: sysPrompt },
          { role: 'user', content: userPrompt },
        ],
      });
      const verdict = parseClassifierVerdictJson(res.text);
      return {
        decision: verdict.decision,
        reason: verdict.reason,
        usage: res.usage,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        decision: 'block',
        reason: `Classifier unavailable (${msg.slice(0, 80)}); manual review required.`,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface PermissionDecision {
  behavior: 'allow' | 'ask' | 'deny';
  reason: string;
  source:
    | 'mode'
    | 'ssh'
    | 'guard'
    | 'deny-rule'
    | 'allow-rule'
    | 'tier'
    | 'classifier'
    | 'circuit-breaker';
  suggestedSessionRule?: string;
  classifierUsage?: TurnTokenUsage;
}

const LOCAL_FS_AND_SHELL_TOOLS = new Set(['read', 'edit', 'write', 'glob', 'grep', 'shell']);

/** Evaluate a single tool invocation through Orthogonalis's 5-step permission pipeline. */
export async function evaluatePermission(params: {
  tool: ToolDefinition;
  input: Record<string, unknown>;
  ctx: ToolExecutionContext;
  config: PermissionConfig;
  sessionState: PermissionSessionState;
  recentHistory: Array<{ role: 'user' | 'tool'; summary: string }>;
  classifierRunner?: ClassifierRunner;
}): Promise<PermissionDecision> {
  const { tool, input, ctx, config, sessionState, recentHistory, classifierRunner } = params;
  const readOnly = isToolReadOnly(tool, input);

  // Step 1: Mode gate
  if ((ctx.mode === 'PLAN' || ctx.mode === 'ASK') && (!readOnly || tool.name === 'shell')) {
    return {
      behavior: 'deny',
      source: 'mode',
      reason: `Tool "${tool.name}" is blocked in ${ctx.mode} mode (read-only). Switch to CODE mode to perform mutations or run shell commands.`,
    };
  }

  // Step 2: SSH preview gate (only blocks when no live sshClient is attached)
  if (ctx.isSshWorkspace && !ctx.sshClient && LOCAL_FS_AND_SHELL_TOOLS.has(tool.name)) {
    return {
      behavior: 'deny',
      source: 'ssh',
      reason: `Local tool "${tool.name}" cannot run while attached to an SSH preview workspace.`,
    };
  }

  const targetInfo = extractTargetInfo(tool.name, input, ctx.workspaceCwd);
  const suggestedRule = deriveSessionGrantRule(tool.name, input, ctx.workspaceCwd);

  // Step 3: Bypass-immune guards
  if (tool.name === 'shell') {
    const blocked = detectBlockedInteractiveCommand(String(input.command ?? ''));
    if (blocked) {
      return {
        behavior: 'deny',
        source: 'guard',
        reason: blocked,
      };
    }
  }

  for (const denyRule of config.denyRules) {
    if (matchesPermissionRule(denyRule, tool.name, targetInfo.target, targetInfo.isSensitive)) {
      return {
        behavior: 'deny',
        source: 'deny-rule',
        reason: `Blocked by explicit deny rule "${denyRule}".`,
      };
    }
  }

  if (targetInfo.isGitWrite) {
    return {
      behavior: 'ask',
      source: 'guard',
      reason: 'Writing inside .git/ metadata always requires explicit confirmation.',
      suggestedSessionRule: suggestedRule,
    };
  }

  // Step 4: Explicit allow rules & session grants
  const allAllowRules = [...config.allowRules, ...sessionState.sessionAllowRules];
  for (const allowRule of allAllowRules) {
    if (matchesPermissionRule(allowRule, tool.name, targetInfo.target, targetInfo.isSensitive)) {
      return {
        behavior: 'allow',
        source: 'allow-rule',
        reason: `Allowed by rule "${allowRule}".`,
      };
    }
  }

  // The attachment tools can only read PDFs the user added to this chat or run.
  if (readOnly && isPdfAttachmentTool(tool)) {
    return { behavior: 'allow', source: 'tier', reason: 'Reading a user-attached PDF.' };
  }

  // Step 5: Tier policy
  if (config.tier === 'full-autonomy') {
    return {
      behavior: 'allow',
      source: 'tier',
      reason: 'Allowed under Full Autonomy tier.',
    };
  }

  if (config.tier === 'request-review') {
    const isSafeWorkspaceRead =
      (tool.name === 'read' || tool.name === 'glob' || tool.name === 'grep') &&
      targetInfo.insideWorkspace &&
      !targetInfo.isSensitive;
    const isSafeSearch = tool.name === 'websearch';
    const isSafeReadShell = tool.name === 'shell' && readOnly;

    if (isSafeWorkspaceRead || isSafeSearch || isSafeReadShell) {
      return {
        behavior: 'allow',
        source: 'tier',
        reason: 'Auto-allowed read-only workspace inspection under Request Review.',
      };
    }

    return {
      behavior: 'ask',
      source: 'tier',
      reason: targetInfo.isSensitive
        ? `Sensitive path "${targetInfo.target}" requires review.`
        : !targetInfo.insideWorkspace && tool.name !== 'webfetch' && tool.name !== 'shell'
          ? `Path outside workspace ("${targetInfo.target}") requires review.`
          : `Approval required for "${tool.name}" under Request Review.`,
      suggestedSessionRule: suggestedRule,
    };
  }

  // Automatic tier
  const fastPathReadOnly =
    ((tool.name === 'read' || tool.name === 'glob' || tool.name === 'grep') &&
      targetInfo.insideWorkspace &&
      !targetInfo.isSensitive) ||
    tool.name === 'websearch' ||
    tool.name === 'webfetch' ||
    (tool.name === 'shell' && readOnly);

  const fastPathWorkspaceEdit =
    (tool.name === 'edit' || tool.name === 'write') &&
    targetInfo.insideWorkspace &&
    !targetInfo.isSensitive;

  if (fastPathReadOnly || fastPathWorkspaceEdit) {
    return {
      behavior: 'allow',
      source: 'tier',
      reason: 'Fast-path allowed under Automatic tier.',
    };
  }

  // Circuit breaker check before calling classifier
  if (isClassifierTripped(sessionState)) {
    return {
      behavior: 'ask',
      source: 'circuit-breaker',
      reason:
        'Automatic classifier paused after repeated blocks; manual review required.',
      suggestedSessionRule: suggestedRule,
    };
  }

  const actionSummary = tool.toClassifierInput?.(input) || `${tool.name} ${targetInfo.target}`;
  if (!classifierRunner) {
    sessionState.denials.consecutiveDenials++;
    sessionState.denials.totalDenials++;
    return {
      behavior: 'ask',
      source: 'classifier',
      reason: 'No classifier model available; manual review required.',
      suggestedSessionRule: suggestedRule,
    };
  }

  let outcome: ClassifierOutcome;
  try {
    outcome = await classifierRunner({
      actionSummary,
      workspaceCwd: ctx.workspaceCwd,
      allowRules: config.allowRules,
      denyRules: config.denyRules,
      recentHistory,
      signal: ctx.signal,
    });
  } catch (err) {
    sessionState.denials.consecutiveDenials++;
    sessionState.denials.totalDenials++;
    return {
      behavior: 'ask',
      source: 'classifier',
      reason: `Classifier error: ${err instanceof Error ? err.message : String(err)}`,
      suggestedSessionRule: suggestedRule,
    };
  }

  if (outcome.decision === 'allow') {
    sessionState.denials.consecutiveDenials = 0;
    return {
      behavior: 'allow',
      source: 'classifier',
      reason: outcome.reason,
      classifierUsage: outcome.usage,
    };
  }

  sessionState.denials.consecutiveDenials++;
  sessionState.denials.totalDenials++;
  return {
    behavior: 'ask',
    source: 'classifier',
    reason: outcome.reason,
    suggestedSessionRule: suggestedRule,
    classifierUsage: outcome.usage,
  };
}
