import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { buildSandboxedSpawn } from '../../sandbox.js';
import { resolveToolPath, toDisplayRelPath, normalizePathForCompare } from '../paths.js';
import { detectBlockedInteractiveCommand, isReadOnlyShellCommand, } from '../shellSafety.js';
const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
function killProcessTree(pid) {
    if (!Number.isFinite(pid) || pid <= 0)
        return;
    if (process.platform === 'win32') {
        try {
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {
                // ignore cleanup errors
            });
        }
        catch {
            // ignore
        }
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
    }
    catch {
        try {
            process.kill(pid, 'SIGKILL');
        }
        catch {
            // ignore
        }
    }
}
export const shellTool = {
    name: 'shell',
    description: 'Execute a shell command (PowerShell on Windows, bash/sh on POSIX). Avoid interactive editors/pagers.',
    activityKind: 'run',
    truncationMode: 'head-tail',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['command'],
        properties: {
            command: { type: 'string', description: 'Shell command to execute.' },
            cwd: { type: 'string', description: 'Optional working directory (defaults to workspace).' },
            timeout_ms: {
                type: 'integer',
                minimum: MIN_TIMEOUT_MS,
                description: 'Optional timeout in milliseconds (default 120000, max 600000).',
            },
            background: {
                type: 'boolean',
                description: 'Set true to run long-lived servers/watchers in the background and return task_id immediately (inspect via task_output, stop via task_stop).',
            },
        },
    },
    isReadOnly: (input) => (input.background === true ? false : isReadOnlyShellCommand(String(input.command ?? ''))),
    isConcurrencySafe: (input) => input.background === true ? false : isReadOnlyShellCommand(String(input.command ?? '')),
    formatApprovalPreview: (input, ctx) => {
        const cmd = String(input.command ?? '').trim();
        const cwdLabel = input.cwd
            ? toDisplayRelPath(resolveToolPath(String(input.cwd), ctx.workspaceCwd), ctx.workspaceCwd)
            : undefined;
        return {
            target: cmd,
            ...(cwdLabel && cwdLabel !== '.' ? { detail: `cwd: ${cwdLabel}` } : {}),
        };
    },
    toClassifierInput: (input) => {
        const cmd = String(input.command ?? '').trim();
        const cwd = input.cwd ? ` (cwd: ${String(input.cwd)})` : '';
        return `shell: ${cmd}${cwd}`;
    },
    validateInput: (input, ctx) => {
        const cmd = String(input.command ?? '');
        const blocked = detectBlockedInteractiveCommand(cmd);
        if (blocked)
            return blocked;
        if (input.cwd !== undefined && !ctx.isSshWorkspace) {
            const targetCwd = resolveToolPath(String(input.cwd), ctx.workspaceCwd);
            if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
                return `Working directory not found: ${String(input.cwd)}`;
            }
        }
        return null;
    },
    execute: async (input, ctx) => {
        const command = String(input.command ?? '').trim();
        if (ctx.sessionId.startsWith('orch_') &&
            /\bpip(?:3)?\s+install\s+(?:[^;&|\n]*\s)?(?:-e|--editable)(?:\s+|=)\.(?:\s|$|[;&|])/i.test(command) &&
            normalizePathForCompare(resolveToolPath(String(input.cwd ?? '.'), ctx.workspaceCwd)) === normalizePathForCompare(ctx.workspaceCwd)) {
            return { output: 'Run packaging/import checks in a temporary directory or ephemeral wheel build with PYTHONPATH; editable installs in the workspace root generate artifacts.',
                isError: true, activityTitle: 'Packaging check requires temporary directory' };
        }
        const rawTimeout = typeof input.timeout_ms === 'number' ? Math.trunc(input.timeout_ms) : DEFAULT_TIMEOUT_MS;
        const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, rawTimeout));
        const shortTitle = command.length > 64 ? command.slice(0, 61) + '…' : command;
        if (ctx.isSshWorkspace && ctx.sshClient) {
            const remoteCwd = input.cwd
                ? ctx.sshClient.resolveRemotePath(String(input.cwd))
                : undefined;
            const sshRes = await ctx.sshClient.exec(command, {
                cwd: remoteCwd,
                timeoutMs,
                signal: ctx.signal,
            });
            if (sshRes.aborted) {
                return {
                    output: `Remote command aborted.\n${sshRes.stdout}${sshRes.stderr}`.trim(),
                    isError: true,
                    activityTitle: `${shortTitle} (ssh aborted)`,
                };
            }
            if (sshRes.timedOut) {
                return {
                    output: `Remote command timed out after ${timeoutMs}ms.\n${sshRes.stdout}${sshRes.stderr}`.trim(),
                    isError: true,
                    activityTitle: `${shortTitle} (ssh timeout)`,
                };
            }
            const combined = [sshRes.stdout.trimEnd(), sshRes.stderr.trimEnd()].filter(Boolean).join('\n');
            return {
                output: combined ? `Exit code: ${sshRes.exitCode}\n${combined}` : `Exit code: ${sshRes.exitCode}`,
                isError: sshRes.exitCode !== 0,
                activityTitle: sshRes.exitCode === 0 ? `${shortTitle} (ssh)` : `${shortTitle} (ssh exit ${sshRes.exitCode})`,
            };
        }
        const workdir = input.cwd
            ? resolveToolPath(String(input.cwd), ctx.workspaceCwd)
            : ctx.workspaceCwd;
        if (input.background === true) {
            if (!ctx.processManager) {
                return {
                    output: 'Background process manager is not available in this context.',
                    isError: true,
                    activityTitle: `${shortTitle} (bg unavailable)`,
                };
            }
            const task = ctx.processManager.start(command, workdir);
            return {
                output: `Started background task ${task.id}${task.pid ? ` (PID ${task.pid})` : ''}: ${command}\nUse task_output(task_id="${task.id}") to read logs and task_stop(task_id="${task.id}") to terminate.`,
                activityTitle: `${shortTitle} (bg:${task.id})`,
                skipOutputTruncation: true,
            };
        }
        if (ctx.signal.aborted) {
            return {
                output: 'Command aborted before start.',
                isError: true,
                activityTitle: `${shortTitle} (aborted)`,
            };
        }
        const isWin = process.platform === 'win32';
        const spawned = buildSandboxedSpawn(command, workdir, ctx.sandboxMode ?? 'off');
        return new Promise((resolve) => {
            let settled = false;
            let timedOut = false;
            let aborted = false;
            let capturedBytes = 0;
            let overflowed = false;
            const chunks = [];
            const child = spawn(spawned.exe, spawned.args, {
                cwd: workdir,
                env: spawned.env,
                windowsHide: true,
                detached: !isWin,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            const appendChunk = (buf) => {
                if (overflowed)
                    return;
                const remaining = MAX_CAPTURE_BYTES - capturedBytes;
                if (buf.length > remaining) {
                    chunks.push(buf.subarray(0, remaining));
                    capturedBytes = MAX_CAPTURE_BYTES;
                    overflowed = true;
                }
                else {
                    chunks.push(buf);
                    capturedBytes += buf.length;
                }
            };
            child.stdout?.on('data', appendChunk);
            child.stderr?.on('data', appendChunk);
            const finish = (exitCode, errMsg) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                ctx.signal.removeEventListener('abort', onAbort);
                const body = Buffer.concat(chunks).toString('utf8').trimEnd();
                const overflowNote = overflowed ? '\n[capture capped at 2 MiB]' : '';
                if (aborted) {
                    resolve({
                        output: `Command aborted by user.\n${body}${overflowNote}`.trim(),
                        isError: true,
                        activityTitle: `${shortTitle} (aborted)`,
                    });
                    return;
                }
                if (timedOut) {
                    resolve({
                        output: `Command timed out after ${timeoutMs}ms.\n${body}${overflowNote}`.trim(),
                        isError: true,
                        activityTitle: `${shortTitle} (timeout)`,
                    });
                    return;
                }
                if (errMsg) {
                    resolve({
                        output: `Failed to execute command: ${errMsg}`,
                        isError: true,
                        activityTitle: `${shortTitle} (spawn error)`,
                    });
                    return;
                }
                const code = exitCode ?? 0;
                const rendered = body
                    ? `Exit code: ${code}\n${body}${overflowNote}`
                    : `Exit code: ${code}`;
                resolve({
                    output: rendered,
                    isError: code !== 0,
                    activityTitle: code === 0 ? shortTitle : `${shortTitle} (exit ${code})`,
                });
            };
            const onAbort = () => {
                aborted = true;
                if (child.pid)
                    killProcessTree(child.pid);
                finish(null);
            };
            ctx.signal.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => {
                timedOut = true;
                if (child.pid)
                    killProcessTree(child.pid);
                // Ensure promise resolves promptly even if stdio handles linger briefly
                setTimeout(() => finish(null), 200);
            }, timeoutMs);
            child.on('error', (err) => finish(null, err.message));
            child.on('close', (code) => finish(code));
        });
    },
};
