import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOrthogonHome } from './customize.js';

export type InstructionScope = 'global' | 'project' | 'local' | 'rules' | 'nested';

export interface InstructionFile {
  path: string;
  relLabel: string;
  scope: InstructionScope;
  content: string;
}

const MAX_TOTAL_INSTRUCTION_BYTES = 32 * 1024;
const MAX_SINGLE_INSTRUCTION_BYTES = 12 * 1024;

function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function readInstructionSnippet(absPath: string): string | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size === 0) return null;
    const raw = fs.readFileSync(absPath, 'utf8').trim();
    if (!raw) return null;
    if (raw.length > MAX_SINGLE_INSTRUCTION_BYTES) {
      return raw.slice(0, MAX_SINGLE_INSTRUCTION_BYTES) + '\n… [truncated]';
    }
    return raw;
  } catch {
    return null;
  }
}

function findGitRoot(startDir: string): string | null {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function collectAncestorChain(rootDir: string, leafDir: string): string[] {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedLeaf = path.resolve(leafDir);
  const rel = path.relative(resolvedRoot, resolvedLeaf);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return [resolvedLeaf];
  }
  const chain: string[] = [resolvedRoot];
  if (!rel) return chain;
  let cur = resolvedRoot;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    chain.push(cur);
  }
  return chain;
}

function pushUniqueFile(
  out: InstructionFile[],
  seen: Set<string>,
  absPath: string,
  relLabel: string,
  scope: InstructionScope,
  budget: { remaining: number },
): void {
  if (budget.remaining <= 0) return;
  const canon = canonicalPath(absPath);
  const key = process.platform === 'win32' ? canon.toLowerCase() : canon;
  if (seen.has(key)) return;
  const content = readInstructionSnippet(absPath);
  if (!content) return;
  seen.add(key);
  const clipped =
    content.length > budget.remaining
      ? content.slice(0, budget.remaining) + '\n… [instruction budget reached]'
      : content;
  budget.remaining = Math.max(0, budget.remaining - clipped.length);
  out.push({
    path: absPath,
    relLabel,
    scope,
    content: clipped,
  });
}

function collectRulesDir(
  out: InstructionFile[],
  seen: Set<string>,
  dirPath: string,
  labelPrefix: string,
  budget: { remaining: number },
): void {
  if (!fs.existsSync(dirPath)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  for (const name of mdFiles) {
    const abs = path.join(dirPath, name);
    pushUniqueFile(out, seen, abs, `${labelPrefix}/${name}`, 'rules', budget);
  }
}

/**
 * Discover user, project ancestor, local, and rules-directory instruction files
 * (`AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.orthogonalis/rules/*.md`, `.claude/rules/*.md`).
 */
export function discoverProjectInstructions(workspaceCwd: string): InstructionFile[] {
  const out: InstructionFile[] = [];
  const seen = new Set<string>();
  const budget = { remaining: MAX_TOTAL_INSTRUCTION_BYTES };
  const resolvedCwd = path.resolve(workspaceCwd);
  const orthogonHome = getOrthogonHome();
  const homeDir = os.homedir();

  // 1. Global user instructions
  pushUniqueFile(
    out,
    seen,
    path.join(orthogonHome, 'AGENTS.md'),
    '~/.orthogonalis/AGENTS.md',
    'global',
    budget,
  );
  pushUniqueFile(
    out,
    seen,
    path.join(homeDir, '.claude', 'CLAUDE.md'),
    '~/.claude/CLAUDE.md',
    'global',
    budget,
  );
  collectRulesDir(out, seen, path.join(orthogonHome, 'rules'), '~/.orthogonalis/rules', budget);

  // 2. Project ancestor walk from git root (or CWD) down to CWD
  const gitRoot = findGitRoot(resolvedCwd);
  const chain = gitRoot ? collectAncestorChain(gitRoot, resolvedCwd) : [resolvedCwd];

  for (const dir of chain) {
    const relDir = path.relative(resolvedCwd, dir) || '.';
    const prefix = relDir === '.' ? '' : `${relDir.split(path.sep).join('/')}/`;
    pushUniqueFile(out, seen, path.join(dir, 'AGENTS.md'), `${prefix}AGENTS.md`, 'project', budget);
    pushUniqueFile(out, seen, path.join(dir, 'CLAUDE.md'), `${prefix}CLAUDE.md`, 'project', budget);
    pushUniqueFile(
      out,
      seen,
      path.join(dir, '.orthogonalis', 'AGENTS.md'),
      `${prefix}.orthogonalis/AGENTS.md`,
      'project',
      budget,
    );
    pushUniqueFile(
      out,
      seen,
      path.join(dir, '.claude', 'CLAUDE.md'),
      `${prefix}.claude/CLAUDE.md`,
      'project',
      budget,
    );
    pushUniqueFile(
      out,
      seen,
      path.join(dir, 'CLAUDE.local.md'),
      `${prefix}CLAUDE.local.md`,
      'local',
      budget,
    );
    collectRulesDir(
      out,
      seen,
      path.join(dir, '.orthogonalis', 'rules'),
      `${prefix}.orthogonalis/rules`,
      budget,
    );
    collectRulesDir(
      out,
      seen,
      path.join(dir, '.claude', 'rules'),
      `${prefix}.claude/rules`,
      budget,
    );
  }

  return out;
}

/**
 * Discover nested subdirectory `AGENTS.md` / `CLAUDE.md` files along the path from
 * `workspaceCwd` to `absFilePath`'s directory, skipping already-loaded paths.
 */
export function discoverNestedInstructionsForFile(
  absFilePath: string,
  workspaceCwd: string,
  alreadyLoaded: Set<string>,
): InstructionFile[] {
  const resolvedCwd = path.resolve(workspaceCwd);
  const fileDir = path.dirname(path.resolve(absFilePath));
  const rel = path.relative(resolvedCwd, fileDir);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return [];
  }

  const out: InstructionFile[] = [];
  const budget = { remaining: 12 * 1024 };
  let cur = resolvedCwd;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    const relPrefix = path.relative(resolvedCwd, cur).split(path.sep).join('/');
    for (const candidateName of ['AGENTS.md', 'CLAUDE.md']) {
      const candidate = path.join(cur, candidateName);
      pushUniqueFile(
        out,
        alreadyLoaded,
        candidate,
        `${relPrefix}/${candidateName}`,
        'nested',
        budget,
      );
    }
  }
  return out;
}
