import fs from 'node:fs';
import { resolveToolPath, toDisplayRelPath } from '../paths.js';
function normalizeLf(text) {
    return text.replace(/\r\n/g, '\n');
}
function normalizeUnicodeTypography(text) {
    return text
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/\u00A0/g, ' ');
}
function findLineNumbersOfMatches(haystack, needle) {
    const lines = [];
    let pos = 0;
    while (true) {
        const idx = haystack.indexOf(needle, pos);
        if (idx < 0)
            break;
        const lineNo = haystack.slice(0, idx).split('\n').length;
        lines.push(lineNo);
        pos = idx + needle.length;
    }
    return lines;
}
function findLineTrimmedMatches(content, oldStr) {
    const contentLines = content.split('\n');
    const needleLines = oldStr.split('\n').map((l) => l.trimEnd());
    if (needleLines.length === 0)
        return [];
    // Precompute character start offsets for each line in content
    const lineOffsets = [];
    let acc = 0;
    for (let i = 0; i < contentLines.length; i++) {
        lineOffsets.push(acc);
        acc += contentLines[i].length + 1; // +1 for '\n'
    }
    const matches = [];
    for (let i = 0; i <= contentLines.length - needleLines.length; i++) {
        let ok = true;
        for (let j = 0; j < needleLines.length; j++) {
            if (contentLines[i + j].trimEnd() !== needleLines[j]) {
                ok = false;
                break;
            }
        }
        if (ok) {
            const startOffset = lineOffsets[i];
            const lastIdx = i + needleLines.length - 1;
            const endOffset = lineOffsets[lastIdx] + contentLines[lastIdx].length;
            matches.push({ startOffset, endOffset, lineNo: i + 1 });
        }
    }
    return matches;
}
function findBestMissSnippet(content, oldStr) {
    const contentLines = content.split('\n');
    const needleLines = oldStr.split('\n').filter((l) => l.trim().length > 0);
    if (needleLines.length === 0 || contentLines.length === 0)
        return null;
    const needleTokens = new Set(oldStr
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter((t) => t.length >= 2));
    if (needleTokens.size === 0)
        return null;
    const winSize = Math.min(contentLines.length, Math.max(1, needleLines.length));
    let bestScore = 0;
    let bestIdx = 0;
    for (let i = 0; i <= contentLines.length - winSize; i++) {
        const windowText = contentLines.slice(i, i + winSize).join(' ').toLowerCase();
        let score = 0;
        for (const tok of needleTokens) {
            if (windowText.includes(tok))
                score++;
        }
        if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
        }
    }
    if (bestScore === 0)
        return null;
    const start = Math.max(0, bestIdx - 1);
    const end = Math.min(contentLines.length, bestIdx + winSize + 1);
    const snippet = contentLines
        .slice(start, end)
        .map((l, idx) => `${start + idx + 1}: ${l}`)
        .join('\n');
    return { lineNo: start + 1, snippet };
}
export function computeLineDiffStats(beforeLf, afterLf) {
    const a = beforeLf.split('\n');
    const b = afterLf.split('\n');
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
        prefix++;
    }
    let suffix = 0;
    while (suffix < a.length - prefix &&
        suffix < b.length - prefix &&
        a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
        suffix++;
    }
    const removedLines = a.slice(prefix, a.length - suffix);
    const addedLines = b.slice(prefix, b.length - suffix);
    const preview = [];
    for (const line of removedLines.slice(0, 3)) {
        preview.push(`- ${line}`);
    }
    for (const line of addedLines.slice(0, 3)) {
        preview.push(`+ ${line}`);
    }
    return {
        added: addedLines.length,
        removed: removedLines.length,
        preview,
    };
}
function applyEditToContent(rawFileContent, oldRaw, newRaw, replaceAll) {
    const usesCrlf = rawFileContent.includes('\r\n') && !rawFileContent.replace(/\r\n/g, '').includes('\r');
    const contentLf = normalizeLf(rawFileContent);
    const oldLf = normalizeLf(oldRaw);
    const newLf = normalizeLf(newRaw);
    let nextLf = null;
    let matchCount = 0;
    // Tier 1: Exact substring match on LF-normalized text
    const exactLines = findLineNumbersOfMatches(contentLf, oldLf);
    if (exactLines.length > 0) {
        if (exactLines.length > 1 && !replaceAll) {
            return {
                ok: false,
                error: `Found ${exactLines.length} occurrences of old_string at lines ${exactLines.join(', ')}. Provide more surrounding context or set replace_all=true.`,
            };
        }
        matchCount = exactLines.length;
        nextLf = replaceAll
            ? contentLf.split(oldLf).join(newLf)
            : contentLf.replace(oldLf, () => newLf);
    }
    // Tier 2: Unicode quote/dash normalization
    if (nextLf === null) {
        const normContent = normalizeUnicodeTypography(contentLf);
        const normOld = normalizeUnicodeTypography(oldLf);
        const normLines = findLineNumbersOfMatches(normContent, normOld);
        if (normLines.length > 0) {
            if (normLines.length > 1 && !replaceAll) {
                return {
                    ok: false,
                    error: `Found ${normLines.length} occurrences of old_string (Unicode normalized) at lines ${normLines.join(', ')}. Provide more context or set replace_all=true.`,
                };
            }
            matchCount = normLines.length;
            const normNew = normalizeUnicodeTypography(newLf);
            let out = '';
            let cursor = 0;
            while (true) {
                const idx = normContent.indexOf(normOld, cursor);
                if (idx < 0) {
                    out += contentLf.slice(cursor);
                    break;
                }
                out += contentLf.slice(cursor, idx) + normNew;
                cursor = idx + normOld.length;
                if (!replaceAll) {
                    out += contentLf.slice(cursor);
                    break;
                }
            }
            nextLf = out;
        }
    }
    // Tier 3: Line-wise trailing-whitespace normalization
    if (nextLf === null) {
        const trimmedMatches = findLineTrimmedMatches(contentLf, oldLf);
        if (trimmedMatches.length > 0) {
            if (trimmedMatches.length > 1 && !replaceAll) {
                return {
                    ok: false,
                    error: `Found ${trimmedMatches.length} occurrences of old_string at lines ${trimmedMatches.map((m) => m.lineNo).join(', ')}. Provide more context or set replace_all=true.`,
                };
            }
            matchCount = trimmedMatches.length;
            const targets = replaceAll ? trimmedMatches : [trimmedMatches[0]];
            let out = '';
            let cursor = 0;
            for (const m of targets) {
                out += contentLf.slice(cursor, m.startOffset) + newLf;
                cursor = m.endOffset;
            }
            out += contentLf.slice(cursor);
            nextLf = out;
        }
    }
    if (nextLf === null) {
        const already = findLineNumbersOfMatches(contentLf, newLf);
        if (already.length > 0) {
            return {
                ok: false,
                error: `old_string was not found, and new_string already appears at line ${already[0]} — this edit may already be applied.`,
            };
        }
        const hint = findBestMissSnippet(contentLf, oldLf);
        const hintText = hint
            ? `\n\nDid you mean around line ${hint.lineNo}:\n${hint.snippet}`
            : '';
        return {
            ok: false,
            error: `old_string not found in file.${hintText}`,
        };
    }
    const stats = computeLineDiffStats(contentLf, nextLf);
    const nextRaw = usesCrlf ? nextLf.replace(/\n/g, '\r\n') : nextLf;
    return {
        ok: true,
        nextRaw,
        matchCount,
        added: stats.added,
        removed: stats.removed,
    };
}
export const editTool = {
    name: 'edit',
    description: 'Edit an existing file by replacing old_string with new_string. Requires reading the file first. Fails if old_string is ambiguous unless replace_all=true.',
    activityKind: 'edit',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'old_string', 'new_string'],
        properties: {
            path: { type: 'string', description: 'Path to the existing file to modify.' },
            old_string: { type: 'string', description: 'Exact text to find and replace.' },
            new_string: { type: 'string', description: 'Replacement text.' },
            replace_all: {
                type: 'boolean',
                description: 'Replace all occurrences instead of requiring a unique match.',
            },
        },
    },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    formatApprovalPreview: (input, ctx) => {
        const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
        const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
        const oldStr = normalizeLf(String(input.old_string ?? ''));
        const newStr = normalizeLf(String(input.new_string ?? ''));
        const stats = computeLineDiffStats(oldStr, newStr);
        return {
            target: relPath,
            diffStats: { added: stats.added, removed: stats.removed },
            diffPreview: stats.preview.slice(0, 6),
        };
    },
    toClassifierInput: (input) => {
        const oldLines = String(input.old_string ?? '').split(/\r?\n/).length;
        const newLines = String(input.new_string ?? '').split(/\r?\n/).length;
        return `edit ${String(input.path ?? '')} (-${oldLines}/+${newLines} lines)`;
    },
    validateInput: (input, ctx) => {
        const rawPath = String(input.path ?? '').trim();
        if (!rawPath)
            return 'Parameter "path" must be a non-empty string.';
        const oldStr = String(input.old_string ?? '');
        const newStr = String(input.new_string ?? '');
        if (!oldStr)
            return 'Parameter "old_string" must not be empty. Use write to create a new file.';
        if (oldStr === newStr)
            return '"old_string" and "new_string" are identical.';
        if (ctx.isSshWorkspace && ctx.sshClient) {
            const remotePath = ctx.sshClient.resolveRemotePath(rawPath);
            const check = ctx.fileState.checkEditable(remotePath);
            if (!check.ok)
                return check.reason;
            return null;
        }
        const absPath = resolveToolPath(rawPath, ctx.workspaceCwd);
        if (!fs.existsSync(absPath)) {
            return `File not found: ${toDisplayRelPath(absPath, ctx.workspaceCwd)}. Use write to create a new file.`;
        }
        const check = ctx.fileState.checkEditable(absPath);
        if (!check.ok)
            return check.reason;
        return null;
    },
    execute: async (input, ctx) => {
        const oldStr = String(input.old_string ?? '');
        const newStr = String(input.new_string ?? '');
        const replaceAll = input.replace_all === true;
        if (ctx.isSshWorkspace && ctx.sshClient) {
            const remotePath = ctx.sshClient.resolveRemotePath(String(input.path ?? ''));
            const check = ctx.fileState.checkEditable(remotePath);
            if (!check.ok) {
                return { output: check.reason, isError: true, activityTitle: `${remotePath} (stale)` };
            }
            const readRes = await ctx.sshClient.readFile(remotePath);
            if (!readRes.ok) {
                return { output: readRes.error, isError: true, activityTitle: `${remotePath} (ssh read error)` };
            }
            const applied = applyEditToContent(readRes.content, oldStr, newStr, replaceAll);
            if (!applied.ok) {
                return {
                    output: `${applied.error} (${remotePath})`,
                    isError: true,
                    activityTitle: `${remotePath} (no match)`,
                };
            }
            const writeRes = await ctx.sshClient.writeFile(remotePath, applied.nextRaw);
            if (!writeRes.ok) {
                return { output: writeRes.error, isError: true, activityTitle: `${remotePath} (ssh write error)` };
            }
            ctx.fileState.recordWrite(remotePath, {
                mtimeMs: Date.now(),
                size: Buffer.byteLength(applied.nextRaw, 'utf8'),
                content: applied.nextRaw,
            });
            return {
                output: `Edited remote ${remotePath} (${applied.matchCount} replacement${applied.matchCount === 1 ? '' : 's'}, +${applied.added}/-${applied.removed}).`,
                activityTitle: `${remotePath} (ssh)`,
                diffStats: { added: applied.added, removed: applied.removed },
            };
        }
        const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
        const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
        const check = ctx.fileState.checkEditable(absPath);
        if (!check.ok) {
            return {
                output: check.reason,
                isError: true,
                activityTitle: `${relPath} (stale)`,
            };
        }
        const rawBefore = fs.readFileSync(absPath, 'utf8');
        const applied = applyEditToContent(rawBefore, oldStr, newStr, replaceAll);
        if (!applied.ok) {
            return {
                output: `${applied.error} (${relPath})`,
                isError: true,
                activityTitle: `${relPath} (no match)`,
            };
        }
        await ctx.onBeforeFileMutate?.(absPath);
        fs.writeFileSync(absPath, applied.nextRaw, 'utf8');
        const statAfter = fs.statSync(absPath);
        ctx.fileState.recordWrite(absPath, {
            mtimeMs: statAfter.mtimeMs,
            size: statAfter.size,
            content: applied.nextRaw,
        });
        return {
            output: `Edited ${relPath} (${applied.matchCount} replacement${applied.matchCount === 1 ? '' : 's'}, +${applied.added}/-${applied.removed}).`,
            activityTitle: relPath,
            diffStats: { added: applied.added, removed: applied.removed },
        };
    },
};
