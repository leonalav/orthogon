import fs from 'node:fs';
import path from 'node:path';
import { computeLineDiffStats } from './edit.js';
import { resolveToolPath, toDisplayRelPath } from '../paths.js';
function cleanDiffPath(raw) {
    const trimmed = raw.trim().replace(/^["']|["']$/g, '');
    if (trimmed === '/dev/null')
        return '/dev/null';
    return trimmed.replace(/^[ab]\//, '');
}
/** Parse either `*** Begin Patch` or standard unified diff (`---`/`+++`/`@@`) text. */
export function parseMultiFilePatch(rawPatch) {
    const text = rawPatch.replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const patches = [];
    if (lines.some((l) => l.trim() === '*** Begin Patch')) {
        let i = 0;
        while (i < lines.length) {
            const line = lines[i];
            if (line.startsWith('*** Add File:')) {
                const relPath = line.slice('*** Add File:'.length).trim();
                i++;
                const addLines = [];
                while (i < lines.length && !lines[i].startsWith('*** ')) {
                    const l = lines[i];
                    addLines.push(l.startsWith('+') ? l.slice(1) : l);
                    i++;
                }
                patches.push({ kind: 'add', relPath, addContent: addLines.join('\n'), hunks: [] });
                continue;
            }
            if (line.startsWith('*** Delete File:')) {
                const relPath = line.slice('*** Delete File:'.length).trim();
                patches.push({ kind: 'delete', relPath, hunks: [] });
                i++;
                continue;
            }
            if (line.startsWith('*** Update File:')) {
                const relPath = line.slice('*** Update File:'.length).trim();
                i++;
                const hunks = [];
                let curHunk = [];
                while (i < lines.length && !lines[i].startsWith('*** ')) {
                    const l = lines[i];
                    if (l.startsWith('@@')) {
                        if (curHunk.length > 0)
                            hunks.push({ lines: curHunk });
                        curHunk = [];
                    }
                    else if (l.startsWith('+') || l.startsWith('-') || l.startsWith(' ')) {
                        curHunk.push({ tag: l[0], text: l.slice(1) });
                    }
                    else if (l === '\\ No newline at end of file') {
                        // ignore marker
                    }
                    else if (curHunk.length > 0) {
                        curHunk.push({ tag: ' ', text: l });
                    }
                    i++;
                }
                if (curHunk.length > 0)
                    hunks.push({ lines: curHunk });
                patches.push({ kind: 'update', relPath, hunks });
                continue;
            }
            i++;
        }
        return patches;
    }
    // Standard unified diff parser
    let i = 0;
    while (i < lines.length) {
        const l = lines[i];
        if (l.startsWith('--- ')) {
            const oldPath = cleanDiffPath(l.slice(4).split('\t')[0]);
            const next = lines[i + 1] ?? '';
            if (!next.startsWith('+++ ')) {
                i++;
                continue;
            }
            const newPath = cleanDiffPath(next.slice(4).split('\t')[0]);
            i += 2;
            const hunks = [];
            while (i < lines.length && !lines[i].startsWith('--- ') && !lines[i].startsWith('diff --git ')) {
                const hl = lines[i];
                if (hl.startsWith('@@')) {
                    i++;
                    const hunkLines = [];
                    while (i < lines.length &&
                        !lines[i].startsWith('@@') &&
                        !lines[i].startsWith('--- ') &&
                        !lines[i].startsWith('diff --git ')) {
                        const c = lines[i];
                        if (c.startsWith('+') || c.startsWith('-') || c.startsWith(' ')) {
                            hunkLines.push({ tag: c[0], text: c.slice(1) });
                        }
                        else if (c === '') {
                            // skip trailing empty line at EOF of patch text
                        }
                        i++;
                    }
                    if (hunkLines.length > 0)
                        hunks.push({ lines: hunkLines });
                    continue;
                }
                i++;
            }
            if (oldPath === '/dev/null' && newPath !== '/dev/null') {
                const addContent = hunks
                    .flatMap((h) => h.lines.filter((x) => x.tag === '+' || x.tag === ' ').map((x) => x.text))
                    .join('\n');
                patches.push({ kind: 'add', relPath: newPath, addContent, hunks: [] });
            }
            else if (newPath === '/dev/null' && oldPath !== '/dev/null') {
                patches.push({ kind: 'delete', relPath: oldPath, hunks: [] });
            }
            else if (newPath !== '/dev/null') {
                patches.push({ kind: 'update', relPath: newPath, hunks });
            }
            continue;
        }
        i++;
    }
    return patches;
}
function applyHunksToText(beforeLf, hunks) {
    const fileLines = beforeLf.split('\n');
    let cursor = 0;
    for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
        const hunk = hunks[hIdx];
        const oldSeq = hunk.lines.filter((l) => l.tag === ' ' || l.tag === '-').map((l) => l.text);
        const newSeq = hunk.lines.filter((l) => l.tag === ' ' || l.tag === '+').map((l) => l.text);
        if (oldSeq.length === 0) {
            fileLines.splice(cursor, 0, ...newSeq);
            cursor += newSeq.length;
            continue;
        }
        let matchAt = -1;
        // Exact match starting from cursor, then fallback from 0
        for (const startPos of [cursor, 0]) {
            for (let pos = startPos; pos <= fileLines.length - oldSeq.length; pos++) {
                let eq = true;
                for (let k = 0; k < oldSeq.length; k++) {
                    if (fileLines[pos + k] !== oldSeq[k]) {
                        eq = false;
                        break;
                    }
                }
                if (eq) {
                    matchAt = pos;
                    break;
                }
            }
            if (matchAt >= 0)
                break;
        }
        // Trailing-whitespace-trimmed fallback
        if (matchAt < 0) {
            for (let pos = 0; pos <= fileLines.length - oldSeq.length; pos++) {
                let eq = true;
                for (let k = 0; k < oldSeq.length; k++) {
                    if (fileLines[pos + k].trimEnd() !== oldSeq[k].trimEnd()) {
                        eq = false;
                        break;
                    }
                }
                if (eq) {
                    matchAt = pos;
                    break;
                }
            }
        }
        if (matchAt < 0) {
            return {
                ok: false,
                error: `Hunk #${hIdx + 1} could not match context starting with "${oldSeq[0].slice(0, 60)}"`,
            };
        }
        fileLines.splice(matchAt, oldSeq.length, ...newSeq);
        cursor = matchAt + newSeq.length;
    }
    return { ok: true, nextLf: fileLines.join('\n') };
}
export const patchTool = {
    name: 'patch',
    description: 'Atomically apply a multi-file patch (supports unified diff ---/+++/@@ or *** Begin Patch format). Dry-run validates all files and hunks before writing anything to disk.',
    activityKind: 'edit',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['patch'],
        properties: {
            patch: {
                type: 'string',
                description: 'Unified diff or *** Begin Patch payload spanning one or more files.',
            },
        },
    },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    formatApprovalPreview: (input) => {
        const parsed = parseMultiFilePatch(String(input.patch ?? ''));
        const targets = parsed.map((p) => `${p.kind}:${p.relPath}`).slice(0, 4).join(', ');
        return {
            target: parsed.length > 0 ? `patch (${parsed.length} file${parsed.length === 1 ? '' : 's'})` : 'patch',
            detail: targets || 'Multi-file patch',
        };
    },
    toClassifierInput: (input) => {
        const parsed = parseMultiFilePatch(String(input.patch ?? ''));
        return `patch ${parsed.map((p) => `${p.kind}:${p.relPath}`).join(', ')}`;
    },
    validateInput: (input) => {
        const raw = String(input.patch ?? '');
        if (!raw.trim())
            return 'Parameter "patch" must be a non-empty string.';
        const parsed = parseMultiFilePatch(raw);
        if (parsed.length === 0) {
            return 'Could not parse any file changes from patch. Use unified diff (---/+++/@@) or *** Begin Patch format.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const parsed = parseMultiFilePatch(String(input.patch ?? ''));
        if (parsed.length === 0) {
            return { output: 'No file changes found in patch.', isError: true, activityTitle: 'patch (empty)' };
        }
        const staged = [];
        for (const p of parsed) {
            const absPath = resolveToolPath(p.relPath, ctx.workspaceCwd);
            const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
            if (p.kind === 'add') {
                if (fs.existsSync(absPath)) {
                    return {
                        output: `Dry-run failed: target already exists for Add File: ${relPath}`,
                        isError: true,
                        activityTitle: `patch failed (${relPath})`,
                    };
                }
                const content = p.addContent ?? '';
                const lineCount = content ? content.split('\n').length : 0;
                staged.push({
                    kind: 'write',
                    absPath,
                    relPath,
                    nextRaw: content,
                    added: lineCount,
                    removed: 0,
                });
                continue;
            }
            if (!fs.existsSync(absPath)) {
                return {
                    output: `Dry-run failed: file not found: ${relPath}`,
                    isError: true,
                    activityTitle: `patch failed (${relPath})`,
                };
            }
            const check = ctx.fileState.checkEditable(absPath);
            if (!check.ok) {
                return {
                    output: `Dry-run failed for ${relPath}: ${check.reason}`,
                    isError: true,
                    activityTitle: `patch failed (${relPath})`,
                };
            }
            const rawBefore = fs.readFileSync(absPath, 'utf8');
            const usesCrlf = rawBefore.includes('\r\n') && !rawBefore.replace(/\r\n/g, '').includes('\r');
            const beforeLf = rawBefore.replace(/\r\n/g, '\n');
            if (p.kind === 'delete') {
                staged.push({
                    kind: 'delete',
                    absPath,
                    relPath,
                    removedLines: beforeLf.split('\n').length,
                });
                continue;
            }
            const applied = applyHunksToText(beforeLf, p.hunks);
            if (!applied.ok) {
                return {
                    output: `Dry-run failed for ${relPath}: ${applied.error}`,
                    isError: true,
                    activityTitle: `patch failed (${relPath})`,
                };
            }
            const stats = computeLineDiffStats(beforeLf, applied.nextLf);
            const nextRaw = usesCrlf ? applied.nextLf.replace(/\n/g, '\r\n') : applied.nextLf;
            staged.push({
                kind: 'write',
                absPath,
                relPath,
                nextRaw,
                added: stats.added,
                removed: stats.removed,
            });
        }
        // All files validated cleanly — commit atomically
        let totalAdded = 0;
        let totalRemoved = 0;
        const summaryLines = [];
        for (const op of staged) {
            await ctx.onBeforeFileMutate?.(op.absPath);
            if (op.kind === 'delete') {
                fs.unlinkSync(op.absPath);
                totalRemoved += op.removedLines;
                summaryLines.push(`deleted ${op.relPath} (-${op.removedLines})`);
            }
            else {
                fs.mkdirSync(path.dirname(op.absPath), { recursive: true });
                fs.writeFileSync(op.absPath, op.nextRaw, 'utf8');
                const st = fs.statSync(op.absPath);
                ctx.fileState.recordWrite(op.absPath, {
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                    content: op.nextRaw,
                });
                totalAdded += op.added;
                totalRemoved += op.removed;
                summaryLines.push(`updated ${op.relPath} (+${op.added}/-${op.removed})`);
            }
        }
        return {
            output: `Applied patch to ${staged.length} file(s):\n${summaryLines.map((l) => `- ${l}`).join('\n')}`,
            activityTitle: `patch (${staged.length} file${staged.length === 1 ? '' : 's'})`,
            diffStats: { added: totalAdded, removed: totalRemoved },
        };
    },
};
