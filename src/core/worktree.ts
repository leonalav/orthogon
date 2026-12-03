import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface GitWorktreeEntry {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
}

function runGit(args: string[], cwd: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: (stdout ?? '').trim(),
          stderr: (stderr ?? '').trim(),
        });
      },
    );
  });
}

export async function listWorktrees(cwd: string): Promise<
  { ok: true; worktrees: GitWorktreeEntry[] } | { ok: false; error: string }
> {
  const res = await runGit(['worktree', 'list', '--porcelain'], cwd);
  if (!res.ok) {
    return { ok: false, error: res.stderr || 'Not a git repository or git unavailable.' };
  }

  const worktrees: GitWorktreeEntry[] = [];
  let cur: Partial<GitWorktreeEntry> | null = null;
  const flush = () => {
    if (cur && cur.path) {
      worktrees.push({
        path: cur.path,
        head: cur.head ?? '',
        branch: cur.branch ?? null,
        bare: Boolean(cur.bare),
      });
    }
    cur = null;
  };

  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      cur = { path: line.slice('worktree '.length).trim(), branch: null, bare: false };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    } else if (cur && line.trim() === 'bare') {
      cur.bare = true;
    }
  }
  flush();
  return { ok: true, worktrees };
}

export async function createWorktree(
  cwd: string,
  rawName: string,
  baseBranch?: string,
): Promise<{ ok: true; worktreePath: string; branch: string } | { ok: false; error: string }> {
  const cleanName = rawName.trim().replace(/[^a-zA-Z0-9._/-]/g, '-').replace(/^-+|-+$/g, '');
  if (!cleanName) {
    return { ok: false, error: 'Invalid worktree name.' };
  }

  const rootRes = await runGit(['rev-parse', '--show-toplevel'], cwd);
  if (!rootRes.ok || !rootRes.stdout) {
    return { ok: false, error: 'Current workspace is not a git repository.' };
  }
  const repoRoot = path.resolve(rootRes.stdout);
  const safeFolder = cleanName.replace(/\//g, '-');
  const targetDir = path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}-${safeFolder}`);

  if (fs.existsSync(targetDir)) {
    return { ok: false, error: `Target directory already exists: ${targetDir}` };
  }

  const branchExists = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${cleanName}`], repoRoot);
  const args = branchExists.ok
    ? ['worktree', 'add', targetDir, cleanName]
    : baseBranch?.trim()
      ? ['worktree', 'add', '-b', cleanName, targetDir, baseBranch.trim()]
      : ['worktree', 'add', '-b', cleanName, targetDir];

  const addRes = await runGit(args, repoRoot);
  if (!addRes.ok) {
    return { ok: false, error: addRes.stderr || addRes.stdout || 'git worktree add failed.' };
  }

  return { ok: true, worktreePath: targetDir, branch: cleanName };
}

export async function removeWorktree(
  cwd: string,
  targetPath: string,
  force = false,
): Promise<{ ok: true; removedPath: string } | { ok: false; error: string }> {
  const resolved = path.resolve(cwd, targetPath);
  const args = force
    ? ['worktree', 'remove', '--force', resolved]
    : ['worktree', 'remove', resolved];
  const res = await runGit(args, cwd);
  if (!res.ok) {
    return { ok: false, error: res.stderr || res.stdout || 'git worktree remove failed.' };
  }
  return { ok: true, removedPath: resolved };
}
