import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getOrthogonHome } from './customize.js';

export type HookEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'PreCompact'
  | 'Stop';

export interface HookRule {
  matcher?: string;
  command: string;
  timeoutMs?: number;
  enabled?: boolean;
}

export type HooksConfig = Partial<Record<HookEvent, HookRule[]>>;

export interface HookExecutionResult {
  ran: number;
  blocked: boolean;
  reason?: string;
  additionalContext: string[];
  errors: string[];
}

const DEFAULT_HOOK_TIMEOUT_MS = 15_000;

function readHooksFile(filePath: string): HooksConfig {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const rawRoot =
      'hooks' in parsed && (parsed as { hooks?: unknown }).hooks && typeof (parsed as { hooks?: unknown }).hooks === 'object'
        ? ((parsed as { hooks: Record<string, unknown> }).hooks)
        : (parsed as Record<string, unknown>);

    const out: HooksConfig = {};
    for (const [ev, list] of Object.entries(rawRoot)) {
      if (!Array.isArray(list)) continue;
      const rules: HookRule[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        if (typeof obj.command !== 'string' || !obj.command.trim()) continue;
        rules.push({
          command: obj.command.trim(),
          ...(typeof obj.matcher === 'string' && obj.matcher.trim() ? { matcher: obj.matcher.trim() } : {}),
          ...(typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs)
            ? { timeoutMs: Math.max(500, Math.min(60_000, Math.trunc(obj.timeoutMs))) }
            : {}),
          ...(typeof obj.enabled === 'boolean' ? { enabled: obj.enabled } : {}),
        });
      }
      if (rules.length > 0) {
        out[ev as HookEvent] = rules;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Merge user-level (`~/.orthogonalis/hooks.json`) and workspace (`.orthogonalis/hooks.json`) hook rules. */
export function loadHooksConfig(workspaceCwd: string): HooksConfig {
  const globalCfg = readHooksFile(path.join(getOrthogonHome(), 'hooks.json'));
  const projectCfg = readHooksFile(path.join(workspaceCwd, '.orthogonalis', 'hooks.json'));
  const merged: HooksConfig = {};
  const allEvents = new Set<HookEvent>([
    ...(Object.keys(globalCfg) as HookEvent[]),
    ...(Object.keys(projectCfg) as HookEvent[]),
  ]);
  for (const ev of allEvents) {
    const combined = [...(globalCfg[ev] ?? []), ...(projectCfg[ev] ?? [])].filter(
      (r) => r.enabled !== false,
    );
    if (combined.length > 0) merged[ev] = combined;
  }
  return merged;
}

function matchesHookRule(rule: HookRule, toolName?: string): boolean {
  if (!rule.matcher || rule.matcher === '*') return true;
  if (!toolName) return true;
  try {
    const rx = new RegExp(rule.matcher, 'i');
    return rx.test(toolName);
  } catch {
    return toolName.toLowerCase().includes(rule.matcher.toLowerCase());
  }
}

function execSingleHook(
  rule: HookRule,
  payload: Record<string, unknown>,
  workspaceCwd: string,
  signal?: AbortSignal,
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}> {
  const isWin = process.platform === 'win32';
  const exe = isWin ? 'powershell.exe' : 'bash';
  const psCmd =
    isWin && rule.command.trim().startsWith('"')
      ? `& ${rule.command.trim()}`
      : rule.command;
  const args = isWin
    ? ['-NoProfile', '-NonInteractive', '-Command', psCmd]
    : ['-lc', rule.command];
  const timeoutMs = rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';

    const child = spawn(exe, args, {
      cwd: workspaceCwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1', NO_COLOR: '1' },
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, stdout: stdout.trim(), stderr: stderr.trim(), timedOut });
    };

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(null);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 32_768) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 8_192) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(1);
    });
    child.on('close', (code) => finish(code));

    try {
      child.stdin?.write(JSON.stringify(payload) + '\n');
      child.stdin?.end();
    } catch {
      // ignore closed pipe
    }
  });
}

/** Execute all matching lifecycle hooks for `event`. Exit code 2 or `{ decision: "block" }` blocks. */
export async function runHooks(
  event: HookEvent,
  payload: Record<string, unknown>,
  workspaceCwd: string,
  signal?: AbortSignal,
): Promise<HookExecutionResult> {
  const cfg = loadHooksConfig(workspaceCwd);
  const rules = (cfg[event] ?? []).filter((r) =>
    matchesHookRule(r, typeof payload.toolName === 'string' ? payload.toolName : undefined),
  );
  if (rules.length === 0) {
    return { ran: 0, blocked: false, additionalContext: [], errors: [] };
  }

  let ran = 0;
  let blocked = false;
  let reason: string | undefined;
  const additionalContext: string[] = [];
  const errors: string[] = [];

  for (const rule of rules) {
    if (signal?.aborted) break;
    ran++;
    const res = await execSingleHook(rule, { event, ...payload }, workspaceCwd, signal);
    if (res.timedOut) {
      errors.push(`Hook timed out: ${rule.command}`);
      continue;
    }

    if (res.stdout) {
      try {
        const parsed = JSON.parse(res.stdout) as {
          decision?: string;
          reason?: string;
          additionalContext?: string;
        };
        if (typeof parsed.additionalContext === 'string' && parsed.additionalContext.trim()) {
          additionalContext.push(parsed.additionalContext.trim());
        }
        if (parsed.decision === 'block') {
          blocked = true;
          reason = parsed.reason?.trim() || `Blocked by ${event} hook`;
          break;
        }
      } catch {
        // Non-JSON stdout is treated as additional context when exit 0
        if (res.exitCode === 0) {
          additionalContext.push(res.stdout.slice(0, 2000));
        }
      }
    }

    if (res.exitCode === 2) {
      blocked = true;
      reason = res.stderr || res.stdout || `Blocked by ${event} hook (exit 2)`;
      break;
    }
    if (res.exitCode !== 0 && res.exitCode !== null && res.stderr) {
      errors.push(`Hook (${rule.command}) exited ${res.exitCode}: ${res.stderr.slice(0, 200)}`);
    }
  }

  return { ran, blocked, reason, additionalContext, errors };
}
