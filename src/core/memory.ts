import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getOrthogonHome } from './customize.js';

const MAX_INDEX_LINES = 200;
const MAX_INDEX_BYTES = 16 * 1024;
const MAX_MEMORY_FILE_BYTES = 64 * 1024;

/** Return deterministic, normalized per-project memory directory under `~/.orthogonalis/projects/<hash>/memory`. */
export function getProjectMemoryDir(workspaceCwd: string): string {
  const resolved = path.resolve(workspaceCwd);
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return path.join(getOrthogonHome(), 'projects', hash, 'memory');
}

/** Sanitize a memory filename so traversal outside the memory directory is impossible. */
export function sanitizeMemoryFileName(rawName: string): string | null {
  const trimmed = rawName.trim().replace(/\\/g, '/');
  if (!trimmed) return null;
  const base = path.posix.basename(trimmed);
  if (!base || base === '.' || base === '..') return null;
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!clean) return null;
  return clean.toLowerCase().endsWith('.md') ? clean : `${clean}.md`;
}

export function listMemoryFiles(workspaceCwd: string): string[] {
  const dir = getProjectMemoryDir(workspaceCwd);
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
      .map((e) => e.name)
      .sort((a, b) => {
        if (a === 'MEMORY.md') return -1;
        if (b === 'MEMORY.md') return 1;
        return a.localeCompare(b);
      });
  } catch {
    return [];
  }
}

export function loadMemoryIndex(workspaceCwd: string): {
  memoryDir: string;
  indexContent: string;
  files: string[];
} {
  const memoryDir = getProjectMemoryDir(workspaceCwd);
  const files = listMemoryFiles(workspaceCwd);
  const indexPath = path.join(memoryDir, 'MEMORY.md');
  let indexContent = '';
  if (fs.existsSync(indexPath)) {
    try {
      const raw = fs.readFileSync(indexPath, 'utf8');
      const lines = raw.split(/\r?\n/).slice(0, MAX_INDEX_LINES).join('\n');
      indexContent =
        lines.length > MAX_INDEX_BYTES
          ? lines.slice(0, MAX_INDEX_BYTES) + '\n… [truncated]'
          : lines;
    } catch {
      indexContent = '';
    }
  }
  return { memoryDir, indexContent: indexContent.trim(), files };
}

export function readMemoryFile(workspaceCwd: string, rawName = 'MEMORY.md'): {
  ok: true;
  name: string;
  content: string;
} | { ok: false; error: string } {
  const name = sanitizeMemoryFileName(rawName);
  if (!name) return { ok: false, error: `Invalid memory file name: "${rawName}".` };
  const target = path.join(getProjectMemoryDir(workspaceCwd), name);
  if (!fs.existsSync(target)) {
    return { ok: false, error: `Memory file "${name}" not found.` };
  }
  try {
    const content = fs.readFileSync(target, 'utf8').slice(0, MAX_MEMORY_FILE_BYTES);
    return { ok: true, name, content };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read "${name}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function writeMemoryFile(
  workspaceCwd: string,
  rawName: string,
  content: string,
): { ok: true; name: string; path: string; bytes: number } | { ok: false; error: string } {
  const name = sanitizeMemoryFileName(rawName);
  if (!name) return { ok: false, error: `Invalid memory file name: "${rawName}".` };
  const dir = getProjectMemoryDir(workspaceCwd);
  const target = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const normalized = content.length > MAX_MEMORY_FILE_BYTES
    ? content.slice(0, MAX_MEMORY_FILE_BYTES)
    : content;
  fs.writeFileSync(target, normalized, { encoding: 'utf8', mode: 0o600 });
  return {
    ok: true,
    name,
    path: target,
    bytes: Buffer.byteLength(normalized, 'utf8'),
  };
}

export function deleteMemoryFile(
  workspaceCwd: string,
  rawName: string,
): { ok: true; name: string } | { ok: false; error: string } {
  const name = sanitizeMemoryFileName(rawName);
  if (!name) return { ok: false, error: `Invalid memory file name: "${rawName}".` };
  const target = path.join(getProjectMemoryDir(workspaceCwd), name);
  if (!fs.existsSync(target)) {
    return { ok: false, error: `Memory file "${name}" not found.` };
  }
  fs.unlinkSync(target);
  return { ok: true, name };
}
