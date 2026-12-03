import { execFile, spawn } from 'node:child_process';
const MAX_BUFFER_CHARS = 512 * 1024;
function killTree(pid) {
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
/** Manages background shell processes with ring-buffered output and tree cleanup. */
export class BackgroundProcessManager {
    tasks = new Map();
    seq = 1;
    onChange;
    constructor(onChange) {
        this.onChange = onChange;
    }
    setOnChange(cb) {
        this.onChange = cb;
    }
    start(command, cwd) {
        const id = `bg_${this.seq++}_${Date.now().toString(36)}`;
        const isWin = process.platform === 'win32';
        const exe = isWin ? 'powershell.exe' : 'bash';
        const args = isWin
            ? ['-NoProfile', '-NonInteractive', '-Command', command]
            : ['-lc', command];
        const child = spawn(exe, args, {
            cwd,
            env: {
                ...process.env,
                PAGER: 'cat',
                GIT_PAGER: 'cat',
                MANPAGER: 'cat',
                CI: '1',
                NO_COLOR: '1',
                TERM: 'dumb',
            },
            windowsHide: true,
            detached: !isWin,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const info = {
            id,
            command,
            cwd,
            pid: child.pid,
            status: 'running',
            exitCode: null,
            startedAtMs: Date.now(),
            outputBytes: 0,
        };
        const entry = { info, child, outputBuffer: '' };
        this.tasks.set(id, entry);
        const append = (chunk) => {
            const text = chunk.toString('utf8');
            info.outputBytes += chunk.length;
            entry.outputBuffer += text;
            if (entry.outputBuffer.length > MAX_BUFFER_CHARS) {
                entry.outputBuffer = entry.outputBuffer.slice(-MAX_BUFFER_CHARS);
            }
            this.onChange?.();
        };
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);
        child.on('error', (err) => {
            entry.outputBuffer += `\n[spawn error: ${err.message}]`;
            if (info.status === 'running') {
                info.status = 'exited';
                info.exitCode = 1;
                info.endedAtMs = Date.now();
                this.onChange?.();
            }
        });
        child.on('close', (code) => {
            if (info.status === 'running') {
                info.status = 'exited';
                info.exitCode = code ?? 0;
                info.endedAtMs = Date.now();
                this.onChange?.();
            }
        });
        this.onChange?.();
        return { ...info };
    }
    getOutput(id, tailLines = 120) {
        const entry = this.tasks.get(id);
        if (!entry)
            return null;
        const raw = entry.outputBuffer;
        const lines = raw ? raw.split(/\r?\n/) : [];
        const safeTail = Math.max(1, Math.min(2000, tailLines));
        const sliced = lines.length > safeTail ? lines.slice(-safeTail).join('\n') : raw;
        return {
            task: { ...entry.info },
            output: sliced.trimEnd(),
        };
    }
    stop(id) {
        const entry = this.tasks.get(id);
        if (!entry)
            return false;
        if (entry.info.status === 'running') {
            entry.info.status = 'killed';
            entry.info.endedAtMs = Date.now();
            if (entry.child.pid) {
                killTree(entry.child.pid);
            }
            else {
                try {
                    entry.child.kill('SIGKILL');
                }
                catch {
                    // ignore
                }
            }
            this.onChange?.();
            return true;
        }
        return false;
    }
    list() {
        return Array.from(this.tasks.values())
            .map((t) => ({ ...t.info }))
            .sort((a, b) => b.startedAtMs - a.startedAtMs);
    }
    runningCount() {
        let n = 0;
        for (const t of this.tasks.values()) {
            if (t.info.status === 'running')
                n++;
        }
        return n;
    }
    stopAll() {
        for (const [id, entry] of this.tasks.entries()) {
            if (entry.info.status === 'running') {
                this.stop(id);
            }
        }
    }
}
