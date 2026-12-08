import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatFileSize } from '../../files.js';
import { readImageFromPath, readPdfFromPath } from '../../media.js';
import { quotePosixShell } from '../../sshTransport.js';
import { hashReadOutput } from '../fileState.js';
import { resolveToolPath, toDisplayRelPath } from '../paths.js';
const DEFAULT_READ_LIMIT = 2000;
const MAX_READ_BYTES_UNBOUNDED = 5 * 1024 * 1024;
const MAX_MULTIMEDIA_BYTES = 10 * 1024 * 1024;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MAX_OUTPUT_CHARS = 50 * 1024;
const MAX_LINE_CHARS = 2000;
const MAX_DIR_ENTRIES = 200;
function hasNulBytes(filePath) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const buf = Buffer.alloc(8192);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        for (let i = 0; i < bytesRead; i++) {
            if (buf[i] === 0)
                return true;
        }
        return false;
    }
    finally {
        fs.closeSync(fd);
    }
}
export const readTool = {
    name: 'read',
    description: 'Read a file (1-based line numbers) or list immediate entries of a directory. Always read a file before editing or overwriting it.',
    activityKind: 'read',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
            path: {
                type: 'string',
                description: 'Relative or absolute path to a file or directory.',
            },
            offset: {
                type: 'integer',
                minimum: 1,
                description: 'Optional 1-based starting line number.',
            },
            limit: {
                type: 'integer',
                minimum: 1,
                description: 'Optional maximum number of lines to return (default 2000).',
            },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: (input, ctx) => {
        const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
        return { target: toDisplayRelPath(absPath, ctx.workspaceCwd) };
    },
    toClassifierInput: (input) => `read ${String(input.path ?? '')}`,
    validateInput: (input) => {
        if (typeof input.path !== 'string' || !input.path.trim()) {
            return 'Parameter "path" must be a non-empty string.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const rawPath = String(input.path ?? '');
        if (ctx.isSshWorkspace && ctx.sshClient) {
            const remotePath = ctx.sshClient.resolveRemotePath(rawPath);
            const offset = typeof input.offset === 'number' ? Math.max(1, Math.trunc(input.offset)) : undefined;
            const limit = typeof input.limit === 'number' ? Math.max(1, Math.trunc(input.limit)) : undefined;
            const dirCheck = await ctx.sshClient.exec(`test -d ${quotePosixShell(remotePath)} && ls -1Ap ${quotePosixShell(remotePath)}`, { cwd: '~', signal: ctx.signal });
            if (dirCheck.exitCode === 0) {
                const entries = dirCheck.stdout.split(/\r?\n/).filter(Boolean).slice(0, MAX_DIR_ENTRIES);
                return {
                    output: `Remote directory ${remotePath} (${entries.length} entries):\n${entries.join('\n')}`,
                    activityTitle: `${remotePath}/ (ssh)`,
                    skipOutputTruncation: true,
                };
            }
            const res = await ctx.sshClient.readFile(remotePath);
            if (!res.ok) {
                return { output: res.error, isError: true, activityTitle: `${remotePath} (ssh error)` };
            }
            const allLines = res.content.split(/\r?\n/);
            const startIdx = (offset ?? 1) - 1;
            const maxLines = limit ?? DEFAULT_READ_LIMIT;
            if (startIdx >= allLines.length) {
                return {
                    output: `Offset ${offset ?? 1} exceeds file length (${allLines.length} lines) in ${remotePath}.`,
                    isError: true,
                    activityTitle: `${remotePath} (offset out of range)`,
                };
            }
            const slice = allLines.slice(startIdx, startIdx + maxLines).map((l, i) => `${startIdx + i + 1}: ${l}`);
            ctx.fileState.recordRead(remotePath, {
                mtimeMs: Date.now(),
                size: Buffer.byteLength(res.content, 'utf8'),
                content: res.content,
                isPartial: false,
                offset,
                limit,
            });
            return {
                output: slice.join('\n'),
                activityTitle: `${remotePath} (${allLines.length} lines, ssh)`,
                skipOutputTruncation: true,
            };
        }
        const absPath = resolveToolPath(rawPath, ctx.workspaceCwd);
        const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
        let stat;
        try {
            stat = fs.statSync(absPath);
        }
        catch {
            return {
                output: `Path not found: ${relPath}`,
                isError: true,
                activityTitle: `${relPath} (not found)`,
            };
        }
        if (stat.isDirectory()) {
            const entries = fs.readdirSync(absPath, { withFileTypes: true }).sort((a, b) => {
                if (a.isDirectory() !== b.isDirectory())
                    return a.isDirectory() ? -1 : 1;
                return a.name.localeCompare(b.name);
            });
            const shown = entries.slice(0, MAX_DIR_ENTRIES).map((entry) => {
                if (entry.isDirectory())
                    return `[dir] ${entry.name}/`;
                let sz = '';
                try {
                    sz = ` (${formatFileSize(fs.statSync(path.join(absPath, entry.name)).size)})`;
                }
                catch {
                    sz = '';
                }
                return `[file] ${entry.name}${sz}`;
            });
            const more = entries.length > MAX_DIR_ENTRIES
                ? `\n... (${entries.length - MAX_DIR_ENTRIES} more entries omitted)`
                : '';
            return {
                output: `Directory ${relPath} (${entries.length} entries):\n${shown.join('\n')}${more}`,
                activityTitle: `${relPath}/ (${entries.length} entries)`,
                skipOutputTruncation: true,
            };
        }
        const offset = typeof input.offset === 'number' ? Math.max(1, Math.trunc(input.offset)) : undefined;
        const limit = typeof input.limit === 'number' ? Math.max(1, Math.trunc(input.limit)) : undefined;
        const ext = path.extname(absPath).toLowerCase();
        if (IMAGE_EXTS.has(ext) || ext === '.pdf') {
            try {
                const att = ext === '.pdf'
                    ? readPdfFromPath(absPath, MAX_MULTIMEDIA_BYTES)
                    : readImageFromPath(absPath, ctx.workspaceCwd, MAX_MULTIMEDIA_BYTES);
                const dims = att.width && att.height ? `, ${att.width}x${att.height}` : '';
                return {
                    output: `Loaded ${att.kind} "${relPath}" (${att.mediaType}, ${formatFileSize(stat.size)}${dims}).`,
                    activityTitle: `${relPath} (${att.kind})`,
                    attachments: [att],
                    skipOutputTruncation: true,
                };
            }
            catch (err) {
                return {
                    output: `Failed to read ${ext === '.pdf' ? 'PDF' : 'image'} "${relPath}": ${err instanceof Error ? err.message : String(err)}`,
                    isError: true,
                    activityTitle: `${relPath} (media error)`,
                };
            }
        }
        if (offset === undefined && limit === undefined && stat.size > MAX_READ_BYTES_UNBOUNDED) {
            return {
                output: `File "${relPath}" is ${formatFileSize(stat.size)} (> 5 MB). Pass offset and limit to read a slice.`,
                isError: true,
                activityTitle: `${relPath} (too large)`,
            };
        }
        if (hasNulBytes(absPath)) {
            return {
                output: `Cannot display binary file "${relPath}" (${formatFileSize(stat.size)}).`,
                isError: true,
                activityTitle: `${relPath} (binary)`,
            };
        }
        const rawBytes = fs.readFileSync(absPath);
        const rawText = rawBytes.toString('utf8');
        const allLines = rawText.split(/\r?\n/);
        const startIdx = (offset ?? 1) - 1;
        const maxLines = limit ?? DEFAULT_READ_LIMIT;
        if (startIdx >= allLines.length) {
            return {
                output: `Offset ${offset ?? 1} exceeds file length (${allLines.length} lines) in ${relPath}.`,
                isError: true,
                activityTitle: `${relPath} (offset out of range)`,
            };
        }
        const endIdx = Math.min(startIdx + maxLines, allLines.length);
        const formatted = [];
        let totalChars = 0;
        let lastShownLine = startIdx;
        let lineTruncated = false;
        let truncatedByChars = false;
        for (let i = startIdx; i < endIdx; i++) {
            let line = allLines[i];
            if (line.length > MAX_LINE_CHARS) {
                lineTruncated = true;
                line = line.slice(0, MAX_LINE_CHARS) + '… [line truncated]';
            }
            const rendered = `${i + 1}: ${line}`;
            if (totalChars + rendered.length + 1 > MAX_OUTPUT_CHARS && formatted.length > 0) {
                truncatedByChars = true;
                break;
            }
            formatted.push(rendered);
            totalChars += rendered.length + 1;
            lastShownLine = i + 1;
        }
        const isPartial = startIdx > 0 || lastShownLine < allLines.length;
        ctx.fileState.recordRead(absPath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            content: stat.size <= 2 * 1024 * 1024 ? rawText : '',
            isPartial: stat.size > 2 * 1024 * 1024 ? true : false,
            offset,
            limit,
        });
        const footer = lastShownLine < allLines.length
            ? `\n[Showing lines ${startIdx + 1}-${lastShownLine} of ${allLines.length}${truncatedByChars ? ' (50 KiB cap)' : ''}; call read with offset=${lastShownLine + 1} for more]`
            : '';
        const nestedInstructions = ctx.onFileReadDiscoverInstructions?.(absPath);
        const instrSuffix = nestedInstructions ? `\n\n${nestedInstructions}` : '';
        const output = `${formatted.join('\n')}${footer}${instrSuffix}`;
        let readEvidence;
        if (!lineTruncated && lastShownLine === endIdx && formatted.length > 0) {
            const range = {
                absPath,
                version: createHash('sha256').update(rawBytes).digest('hex'),
                startLine: startIdx + 1,
                endLine: endIdx,
            };
            if (!nestedInstructions && ctx.hasReadEvidence?.(range)) {
                return {
                    output: `[File unchanged since last read: ${relPath} (lines ${range.startLine}-${range.endLine})]`,
                    activityTitle: `${relPath} (unchanged)`,
                    skipOutputTruncation: true,
                };
            }
            readEvidence = { ...range, outputHash: hashReadOutput(output) };
        }
        return {
            output,
            activityTitle: isPartial
                ? `${relPath} (lines ${startIdx + 1}-${lastShownLine})`
                : `${relPath} (${allLines.length} lines)`,
            skipOutputTruncation: true,
            ...(readEvidence ? { readEvidence } : {}),
        };
    },
};
