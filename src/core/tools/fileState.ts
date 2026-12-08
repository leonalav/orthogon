import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { LlmMessage } from '../llm.js';
import { TOOL_NAME_ALIASES } from './inputRepair.js';
import { normalizePathForCompare } from './paths.js';

export interface FileReadRange {
  readonly absPath: string;
  /** SHA-256 of the full file bytes, even for a sliced read. */
  readonly version: string;
  /** 1-based, inclusive bounds. */
  readonly startLine: number;
  readonly endLine: number;
}

/** Internal metadata for a result that, if delivered intact, proves a range was read. */
export interface FileReadEvidence extends FileReadRange {
  readonly outputHash: string;
}

export type ReadEvidenceLookup = (range: FileReadRange) => boolean;

export function hashReadOutput(output: string): string {
  return createHash('sha256').update(output, 'utf16le').digest('hex');
}

/**
 * Index only successful, intact read results in the transcript sent to the model.
 * A checkpoint or compactor may copy metadata while changing the body; verify
 * the body rather than treating that metadata, a tool call or a summary as proof.
 */
export function buildConversationReadEvidence(
  messages: readonly (LlmMessage & { readEvidence?: FileReadEvidence })[],
): ReadEvidenceLookup {
  const rangesByPath = new Map<string, FileReadRange[]>();
  const pendingCalls = new Map<string, string>();

  for (const message of messages) {
    if (message.role !== 'tool') {
      pendingCalls.clear();
      if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
        for (const call of message.toolCalls) {
          if (typeof call?.id === 'string' && typeof call.name === 'string') {
            pendingCalls.set(call.id, call.name);
          }
        }
      }
      continue;
    }

    const toolName = pendingCalls.get(message.toolCallId);
    pendingCalls.delete(message.toolCallId);
    const evidence = message.readEvidence;
    if (
      !toolName || toolName !== message.toolName ||
      (toolName !== 'read' && TOOL_NAME_ALIASES[toolName.toLowerCase()] !== 'read') ||
      message.isError || !evidence || typeof evidence.absPath !== 'string' || typeof evidence.version !== 'string' ||
      !Number.isSafeInteger(evidence.startLine) || evidence.startLine < 1 ||
      !Number.isSafeInteger(evidence.endLine) || evidence.endLine < evidence.startLine ||
      typeof message.content !== 'string' || hashReadOutput(message.content) !== evidence.outputHash
    ) {
      continue;
    }

    const key = normalizePathForCompare(evidence.absPath);
    const ranges = rangesByPath.get(key);
    if (ranges) ranges.push(evidence);
    else rangesByPath.set(key, [evidence]);
  }

  return (range) => rangesByPath.get(normalizePathForCompare(range.absPath))?.some((seen) =>
    seen.version === range.version && seen.startLine <= range.startLine && seen.endLine >= range.endLine,
  ) ?? false;
}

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

/** LRU cache of disk snapshots for read-before-edit, not proof of tool-result delivery. */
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

  /** Snapshot-only match; not suitable for omitting a result in a model conversation. */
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
