import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { TOOL_NAME_ALIASES } from './inputRepair.js';
import { normalizePathForCompare } from './paths.js';
export function hashReadOutput(output) {
    return createHash('sha256').update(output, 'utf16le').digest('hex');
}
/**
 * Index only successful, intact read results in the transcript sent to the model.
 * A checkpoint or compactor may copy metadata while changing the body; verify
 * the body rather than treating that metadata, a tool call or a summary as proof.
 */
export function buildConversationReadEvidence(messages) {
    const rangesByPath = new Map();
    const pendingCalls = new Map();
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
        if (!toolName || toolName !== message.toolName ||
            (toolName !== 'read' && TOOL_NAME_ALIASES[toolName.toLowerCase()] !== 'read') ||
            message.isError || !evidence || typeof evidence.absPath !== 'string' || typeof evidence.version !== 'string' ||
            !Number.isSafeInteger(evidence.startLine) || evidence.startLine < 1 ||
            !Number.isSafeInteger(evidence.endLine) || evidence.endLine < evidence.startLine ||
            typeof message.content !== 'string' || hashReadOutput(message.content) !== evidence.outputHash) {
            continue;
        }
        const key = normalizePathForCompare(evidence.absPath);
        const ranges = rangesByPath.get(key);
        if (ranges)
            ranges.push(evidence);
        else
            rangesByPath.set(key, [evidence]);
    }
    return (range) => rangesByPath.get(normalizePathForCompare(range.absPath))?.some((seen) => seen.version === range.version && seen.startLine <= range.startLine && seen.endLine >= range.endLine) ?? false;
}
const DEFAULT_MAX_ENTRIES = 100;
/** LRU cache of disk snapshots for read-before-edit, not proof of tool-result delivery. */
export class FileStateCache {
    maxEntries;
    entries = new Map();
    constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
        this.maxEntries = Math.max(10, maxEntries);
    }
    keyFor(absPath) {
        return normalizePathForCompare(absPath);
    }
    touch(key, value) {
        if (this.entries.has(key)) {
            this.entries.delete(key);
        }
        else if (this.entries.size >= this.maxEntries) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey !== undefined) {
                this.entries.delete(oldestKey);
            }
        }
        this.entries.set(key, value);
    }
    get(absPath) {
        const key = this.keyFor(absPath);
        const existing = this.entries.get(key);
        if (!existing)
            return undefined;
        this.touch(key, existing);
        return existing;
    }
    recordRead(absPath, info) {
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
    recordWrite(absPath, info) {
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
    isUnchangedRead(absPath, mtimeMs, offset, limit) {
        const entry = this.get(absPath);
        if (!entry)
            return false;
        return (Math.abs(entry.mtimeMs - mtimeMs) < 1 &&
            entry.offset === offset &&
            entry.limit === limit);
    }
    /**
     * Verify a file was read previously and has not been modified externally since.
     * Uses content-equality fallback if mtime drifted (common with Windows AV/cloud-sync).
     */
    checkEditable(absPath) {
        const entry = this.get(absPath);
        if (!entry) {
            return {
                ok: false,
                reason: `File "${absPath}" has not been read in this session. Call read on it before editing or overwriting.`,
            };
        }
        let stat;
        try {
            stat = fs.statSync(absPath);
        }
        catch {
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
            }
            catch {
                // Fall through to stale error
            }
        }
        return {
            ok: false,
            reason: `File "${absPath}" was modified externally since it was last read. Call read again to refresh its contents before editing.`,
        };
    }
    clear() {
        this.entries.clear();
    }
}
