import { spawn } from 'node:child_process';
import type { SshWorkspaceTarget } from './workspace.js';

export function buildSshBaseArgs(target: SshWorkspaceTarget): string[] {
  const args: string[] = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=accept-new',
  ];
  if (target.port && target.port !== 22) {
    args.push('-p', String(target.port));
  }
  if (target.authMethod === 'key' && target.identityFile?.trim()) {
    args.push('-i', target.identityFile.trim());
  }
  args.push(`${target.user}@${target.host}`);
  return args;
}

export function quotePosixShell(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface SshProbeResult {
  ok: true;
  remoteCwd: string;
  gitBranch: string | null;
  isGitRepo: boolean;
  fileCount: number;
}

/** Remote SSH command and file transport backing SSH workspace execution. */
export class SshWorkspaceClient {
  readonly target: SshWorkspaceTarget;

  constructor(target: SshWorkspaceTarget) {
    this.target = target;
  }

  resolveRemotePath(rawPath: string, baseDir?: string): string {
    const trimmed = rawPath.trim();
    const root = baseDir?.trim() || this.target.remotePath || '~';
    if (!trimmed || trimmed === '.') return root;
    if (trimmed.startsWith('/') || trimmed.startsWith('~/') || trimmed === '~') {
      return trimmed;
    }
    if (root === '~') return `~/${trimmed}`;
    return `${root.replace(/\/+$/, '')}/${trimmed}`;
  }

  exec(
    command: string,
    opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; stdinData?: string },
  ): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
    const remoteDir = opts?.cwd ?? this.target.remotePath;
    const wrappedCmd =
      remoteDir && remoteDir !== '~'
        ? `cd ${quotePosixShell(remoteDir)} && ${command}`
        : command;
    const args = [...buildSshBaseArgs(this.target), wrappedCmd];
    const timeoutMs = opts?.timeoutMs ?? 60_000;

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];

      const child = spawn('ssh', args, {
        stdio: [opts?.stdinData !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode: code ?? (timedOut || aborted ? 1 : 0),
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          timedOut,
          aborted,
        });
      };

      const onAbort = () => {
        aborted = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(1);
      };
      opts?.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(1);
      }, timeoutMs);

      child.stdout?.on('data', (d: Buffer) => outChunks.push(d));
      child.stderr?.on('data', (d: Buffer) => errChunks.push(d));
      child.on('error', (err) => {
        errChunks.push(Buffer.from(err.message));
        finish(1);
      });
      child.on('close', (code) => finish(code));

      if (opts?.stdinData !== undefined) {
        try {
          child.stdin?.write(opts.stdinData);
          child.stdin?.end();
        } catch {
          // ignore
        }
      }
    });
  }

  async probe(): Promise<SshProbeResult | { ok: false; error: string }> {
    const script = [
      'pwd',
      'git rev-parse --is-inside-work-tree 2>/dev/null || echo false',
      'git rev-parse --abbrev-ref HEAD 2>/dev/null || true',
      'ls -1A 2>/dev/null | wc -l',
    ].join('; ');
    const res = await this.exec(script, { timeoutMs: 12_000 });
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      return {
        ok: false,
        error: res.stderr.trim() || `SSH connection failed (exit ${res.exitCode}).`,
      };
    }
    const lines = res.stdout.split(/\r?\n/).map((l) => l.trim());
    const remoteCwd = lines[0] || this.target.remotePath;
    const isGitRepo = lines[1] === 'true';
    const gitBranch = isGitRepo ? lines[2] || 'HEAD' : null;
    const fileCount = Number.parseInt(lines[3] || '0', 10) || 0;
    return { ok: true, remoteCwd, isGitRepo, gitBranch, fileCount };
  }

  async readFile(remotePath: string): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
    const targetPath = this.resolveRemotePath(remotePath);
    const res = await this.exec(`cat -- ${quotePosixShell(targetPath)}`, { cwd: '~' });
    if (res.exitCode !== 0) {
      return { ok: false, error: res.stderr.trim() || `Failed to read remote file: ${targetPath}` };
    }
    return { ok: true, content: res.stdout };
  }

  async writeFile(
    remotePath: string,
    content: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const targetPath = this.resolveRemotePath(remotePath);
    const cmd = `mkdir -p "$(dirname -- ${quotePosixShell(targetPath)})" && cat > ${quotePosixShell(targetPath)}`;
    const res = await this.exec(cmd, { cwd: '~', stdinData: content });
    if (res.exitCode !== 0) {
      return { ok: false, error: res.stderr.trim() || `Failed to write remote file: ${targetPath}` };
    }
    return { ok: true };
  }
}
