import fs from 'node:fs';
import { normalizePathForCompare } from './paths.js';

export interface FileStateEntry {
  absPath: string;
  mtimeMs: number;
  size: number;
  content: string;
  isPartial: boolean;
  offset?: number;
  limit?: number;
  recordedAt: number;
}

const DEFAULT_MAX_ENTRIES = 100;

/** Per-session LRU cache tracking read/write file snapshots for read-before-edit and read dedup. */
export class FileStateCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, FileStateEntry>();

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = Math.max(10, maxEntries);
  }

  private keyFor(absPath: string): string {
    return normalizePathForCompare(absPath);
  }

  private touch(key: string, value: FileStateEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, value);
  }

  get(absPath: string): FileStateEntry | undefined {
    const key = this.keyFor(absPath);
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    this.touch(key, existing);
    return existing;
  }

  recordRead(
    absPath: string,
    info: {
      mtimeMs: number;
      size: number;
      content: string;
      isPartial: boolean;
      offset?: number;
      limit?: number;
    },
  ): void {
    const key = this.keyFor(absPath);
    this.touch(key, {
      absPath,
      mtimeMs: info.mtimeMs,
      size: info.size,
      content: info.content,
      isPartial: info.isPartial,
      offset: info.offset,
      limit: info.limit,
      recordedAt: Date.now(),
    });
  }

  recordWrite(
    absPath: string,
    info: {
      mtimeMs: number;
      size: number;
      content: string;
    },
  ): void {
    const key = this.keyFor(absPath);
    this.touch(key, {
      absPath,
      mtimeMs: info.mtimeMs,
      size: info.size,
      content: info.content,
      isPartial: false,
      recordedAt: Date.now(),
    });
  }

  isUnchangedRead(
    absPath: string,
    mtimeMs: number,
    offset?: number,
    limit?: number,
  ): boolean {
    const entry = this.get(absPath);
    if (!entry) return false;
    return (
      Math.abs(entry.mtimeMs - mtimeMs) < 1 &&
      entry.offset === offset &&
      entry.limit === limit
    );
  }

  /**
   * Verify a file was read previously and has not been modified externally since.
   * Uses content-equality fallback if mtime drifted (common with Windows AV/cloud-sync).
   */
  checkEditable(absPath: string): { ok: true } | { ok: false; reason: string } {
    const entry = this.get(absPath);
    if (!entry) {
      return {
        ok: false,
        reason: `File "${absPath}" has not been read in this session. Call read on it before editing or overwriting.`,
      };
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      return {
        ok: false,
        reason: `File "${absPath}" no longer exists on disk.`,
      };
    }

    if (Math.abs(stat.mtimeMs - entry.mtimeMs) < 1 && stat.size === entry.size) {
      return { ok: true };
    }

    // Fallback: compare raw disk bytes/text if full content was cached
    if (!entry.isPartial && stat.size <= 2 * 1024 * 1024) {
      try {
        const diskContent = fs.readFileSync(absPath, 'utf8');
        if (diskContent === entry.content) {
          this.recordWrite(absPath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            content: diskContent,
          });
          return { ok: true };
        }
      } catch {
        // Fall through to stale error
      }
    }

    return {
      ok: false,
      reason: `File "${absPath}" was modified externally since it was last read. Call read again to refresh its contents before editing.`,
    };
  }

  clear(): void {
    this.entries.clear();
  }
}
