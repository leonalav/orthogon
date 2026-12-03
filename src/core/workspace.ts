import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type SshAuthMethod = 'agent' | 'key' | 'password';

export interface SshWorkspaceTarget {
  user: string;
  host: string;
  port: number;
  remotePath: string;
  authMethod: SshAuthMethod;
  identityFile?: string;
}

export interface WorkspaceInfo {
  cwd: string;
  displayPath: string;
  dirName: string;
  gitBranch: string | null;
  gitDirty: boolean;
  isGitRepo: boolean;
  fileCount: number;
  ssh?: SshWorkspaceTarget;
}

function runGit(args: string[], cwd: string): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1200,
    }).trim();
  } catch {
    return null;
  }
}

export function expandTilde(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return os.homedir() || process.cwd();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function shortenHome(targetPath: string): string {
  const home = os.homedir();
  if (!home) return targetPath;
  const normalizedHome = path.resolve(home);
  const normalizedTarget = path.resolve(targetPath);
  if (
    normalizedTarget === normalizedHome ||
    normalizedTarget.toLowerCase().startsWith((normalizedHome + path.sep).toLowerCase())
  ) {
    return '~' + normalizedTarget.slice(normalizedHome.length);
  }
  return targetPath;
}

/** Inspect the local working directory for git state and shallow entry count. */
export function inspectWorkspace(cwd: string = process.cwd()): WorkspaceInfo {
  const resolved = path.resolve(expandTilde(cwd));
  const dirName = path.basename(resolved) || resolved;
  const displayPath = shortenHome(resolved);

  const insideWorkTree = runGit(['rev-parse', '--is-inside-work-tree'], resolved);
  const isGitRepo = insideWorkTree === 'true';

  let gitBranch: string | null = null;
  let gitDirty = false;
  if (isGitRepo) {
    gitBranch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], resolved) || 'HEAD';
    const status = runGit(['status', '--porcelain'], resolved);
    gitDirty = Boolean(status && status.length > 0);
  }

  let fileCount = 0;
  try {
    const entries = fs.readdirSync(resolved);
    fileCount = entries.filter((name) => !name.startsWith('.')).length;
  } catch {
    fileCount = 0;
  }

  return {
    cwd: resolved,
    displayPath,
    dirName,
    gitBranch,
    gitDirty,
    isGitRepo,
    fileCount,
  };
}

/** Format an SSH target into a WorkspaceInfo (using remote probe metadata when available). */
export function createSshWorkspaceInfo(
  target: SshWorkspaceTarget,
  probe?: { remoteCwd?: string; gitBranch?: string | null; isGitRepo?: boolean; fileCount?: number },
): WorkspaceInfo {
  const cleanUser = target.user.trim() || 'user';
  const cleanHost = target.host.trim() || 'remote';
  const portPart = target.port && target.port !== 22 ? `:${target.port}` : '';
  const cleanRemote = probe?.remoteCwd?.trim() || target.remotePath.trim() || '~';
  const normalizedTarget: SshWorkspaceTarget = {
    ...target,
    user: cleanUser,
    host: cleanHost,
    port: target.port || 22,
    remotePath: cleanRemote,
  };

  const posixBase = path.posix.basename(cleanRemote.replace(/\/+$/, '')) || cleanHost;
  const dirName = posixBase === '~' || posixBase === '/' ? cleanHost : posixBase;

  return {
    cwd: process.cwd(),
    displayPath: `ssh://${cleanUser}@${cleanHost}${portPart}:${cleanRemote}`,
    dirName,
    gitBranch: probe ? (probe.gitBranch ?? null) : 'ssh-preview',
    gitDirty: false,
    isGitRepo: probe ? Boolean(probe.isGitRepo) : false,
    fileCount: probe ? (probe.fileCount ?? 0) : 0,
    ssh: normalizedTarget,
  };
}

export interface DirectoryListing {
  resolvedDir: string;
  browseDir: string;
  exists: boolean;
  parent: string | null;
  children: string[];
}

const SKIP_BROWSE_DIRS = new Set(['.git', 'node_modules']);

/**
 * Inspect `inputPath` for local directory browsing: checks existence and lists
 * sorted immediate child directories of `browseDir` (or nearest valid parent,
 * filtering by typed partial basename when `exists` is false).
 */
export function listChildDirectories(inputPath: string): DirectoryListing {
  const resolvedDir = path.resolve(expandTilde(inputPath || '.'));
  let exists = false;
  try {
    exists = fs.statSync(resolvedDir).isDirectory();
  } catch {
    exists = false;
  }

  let browseDir = resolvedDir;
  if (!exists) {
    let candidate = path.dirname(resolvedDir);
    while (candidate) {
      try {
        if (fs.statSync(candidate).isDirectory()) {
          browseDir = candidate;
          break;
        }
      } catch {
        // continue climbing
      }
      const nextParent = path.dirname(candidate);
      if (nextParent === candidate) break;
      candidate = nextParent;
    }
  }

  const parentCandidate = path.dirname(browseDir);
  const parent = parentCandidate !== browseDir ? parentCandidate : null;

  let children: string[] = [];
  try {
    const entries = fs.readdirSync(browseDir, { withFileTypes: true });
    children = entries
      .filter((e) => e.isDirectory() && !SKIP_BROWSE_DIRS.has(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    children = [];
  }

  if (
    !exists &&
    path.dirname(resolvedDir).toLowerCase() === browseDir.toLowerCase()
  ) {
    const partial = path.basename(resolvedDir).trim().toLowerCase();
    if (partial) {
      children = children
        .filter((name) => name.toLowerCase().includes(partial))
        .sort((a, b) => {
          const aPref = a.toLowerCase().startsWith(partial) ? 0 : 1;
          const bPref = b.toLowerCase().startsWith(partial) ? 0 : 1;
          if (aPref !== bPref) return aPref - bPref;
          return a.localeCompare(b);
        });
    }
  }

  return {
    resolvedDir,
    browseDir,
    exists,
    parent,
    children,
  };
}

/** Staged initialization steps shown under the 1.png boot splash. */
export function getBootSteps(info: WorkspaceInfo): string[] {
  const repoHint = info.ssh
    ? `ssh:${info.ssh.host}`
    : info.isGitRepo && info.gitBranch
      ? `git:${info.gitBranch}`
      : info.dirName;
  return [
    'loading visual assets',
    `inspecting workspace (${repoHint})`,
    'detecting terminal graphics',
    'initializing session',
  ];
}
