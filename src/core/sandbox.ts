import { execFileSync } from 'node:child_process';
import path from 'node:path';

export type SandboxMode = 'off' | 'auto' | 'docker';

export type SandboxBackend =
  | 'host'
  | 'bwrap'
  | 'sandbox-exec'
  | 'docker'
  | 'windows-restricted';

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  hasBwrap: boolean;
  hasSandboxExec: boolean;
  hasDocker: boolean;
  recommendedBackend: Exclude<SandboxBackend, 'host'>;
}

function commandExists(cmd: string): boolean {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 1200,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function detectSandboxCapabilities(): SandboxCapabilities {
  const platform = process.platform;
  const hasBwrap = platform === 'linux' && commandExists('bwrap');
  const hasSandboxExec = platform === 'darwin' && commandExists('sandbox-exec');
  const hasDocker = commandExists('docker');
  const recommendedBackend: SandboxCapabilities['recommendedBackend'] = hasBwrap
    ? 'bwrap'
    : hasSandboxExec
      ? 'sandbox-exec'
      : platform === 'win32'
        ? 'windows-restricted'
        : hasDocker
          ? 'docker'
          : 'windows-restricted';

  return {
    platform,
    hasBwrap,
    hasSandboxExec,
    hasDocker,
    recommendedBackend,
  };
}

function buildRestrictedEnv(base: NodeJS.ProcessEnv, workdir: string, stripSecrets: boolean): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== 'string') continue;
    if (
      stripSecrets &&
      /^(AWS_|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN)/i.test(
        k,
      )
    ) {
      continue;
    }
    out[k] = v;
  }
  out.PAGER = 'cat';
  out.GIT_PAGER = 'cat';
  out.MANPAGER = 'cat';
  out.CI = '1';
  out.NO_COLOR = '1';
  out.TERM = 'dumb';
  out.PIP_PROGRESS_BAR = 'off';
  out.ORTHOGON_SANDBOX_ROOT = workdir;
  return out;
}

/** Build the executable, arguments, and environment for a command under `mode`. */
export function buildSandboxedSpawn(
  command: string,
  workdir: string,
  mode: SandboxMode = 'off',
  caps: SandboxCapabilities = detectSandboxCapabilities(),
): {
  exe: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  backend: SandboxBackend;
} {
  const isWin = caps.platform === 'win32';
  const resolvedWorkdir = path.resolve(workdir);

  if (mode === 'off') {
    return {
      exe: isWin ? 'powershell.exe' : 'bash',
      args: isWin
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-lc', command],
      env: buildRestrictedEnv(process.env, resolvedWorkdir, false),
      backend: 'host',
    };
  }

  if (mode === 'docker') {
    const image = process.env.ORTHOGON_SANDBOX_IMAGE?.trim() || 'node:22-slim';
    return {
      exe: 'docker',
      args: [
        'run',
        '--rm',
        '-v',
        `${resolvedWorkdir}:/workspace`,
        '-w',
        '/workspace',
        image,
        'sh',
        '-lc',
        command,
      ],
      env: buildRestrictedEnv(process.env, resolvedWorkdir, true),
      backend: 'docker',
    };
  }

  // mode === 'auto'
  if (caps.hasBwrap) {
    return {
      exe: 'bwrap',
      args: [
        '--ro-bind',
        '/',
        '/',
        '--bind',
        resolvedWorkdir,
        resolvedWorkdir,
        '--tmpfs',
        '/tmp',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        '--die-with-parent',
        '--chdir',
        resolvedWorkdir,
        'bash',
        '-lc',
        command,
      ],
      env: buildRestrictedEnv(process.env, resolvedWorkdir, true),
      backend: 'bwrap',
    };
  }

  if (caps.hasSandboxExec) {
    const escaped = resolvedWorkdir.replace(/["\\]/g, '\\$&');
    const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "${escaped}") (subpath "/tmp") (subpath "/private/tmp") (subpath "/var/tmp"))`;
    return {
      exe: 'sandbox-exec',
      args: ['-p', profile, 'bash', '-lc', command],
      env: buildRestrictedEnv(process.env, resolvedWorkdir, true),
      backend: 'sandbox-exec',
    };
  }

  if (isWin) {
    return {
      exe: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', command],
      env: buildRestrictedEnv(process.env, resolvedWorkdir, true),
      backend: 'windows-restricted',
    };
  }

  return {
    exe: 'bash',
    args: ['-lc', command],
    env: buildRestrictedEnv(process.env, resolvedWorkdir, true),
    backend: 'windows-restricted',
  };
}
