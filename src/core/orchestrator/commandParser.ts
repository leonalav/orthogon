import type { RunMode } from './schema.js';

export type ParsedModeCommand =
  | { kind: 'config'; mode: RunMode }
  | { kind: 'status'; mode: RunMode }
  | { kind: 'resume'; mode: RunMode; runId?: string }
  | { kind: 'inspect'; mode: RunMode; role?: string }
  | { kind: 'run'; mode: RunMode; goal: string; autoApprove: boolean }
  | { kind: 'bare'; mode: RunMode };

/**
 * Parse arguments passed to `/orchestrator ...` or `/plan ...`.
 */
export function parseModeCommandArgs(mode: RunMode, rawArg: string): ParsedModeCommand {
  const trimmed = rawArg.trim();
  if (!trimmed) {
    return { kind: 'bare', mode };
  }

  const tokens = trimmed.split(/\s+/);
  const first = tokens[0].toLowerCase();

  if ((first === 'config' || first === 'configure') && tokens.length === 1) {
    return { kind: 'config', mode };
  }
  if ((first === 'status' || first === 'runs' || first === 'list') && tokens.length === 1) {
    return { kind: 'status', mode };
  }
  if (first === 'resume') {
    const runId = tokens.slice(1).join(' ').trim() || undefined;
    return { kind: 'resume', mode, runId };
  }
  if (first === 'inspect') {
    const role = tokens.slice(1).join(' ').trim() || undefined;
    return { kind: 'inspect', mode, role };
  }

  let autoApprove = false;
  const goalTokens: string[] = [];
  for (const tok of tokens) {
    if (tok === '--auto') {
      autoApprove = true;
    } else {
      goalTokens.push(tok);
    }
  }

  const goal = goalTokens.join(' ').trim();
  if (!goal) {
    return { kind: 'bare', mode };
  }

  return {
    kind: 'run',
    mode,
    goal,
    autoApprove,
  };
}
