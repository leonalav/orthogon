import fs from 'node:fs';
import { resolveToolPath, toDisplayRelPath } from '../paths.js';
function toJupyterSourceLines(raw) {
    if (!raw)
        return [];
    const normalized = raw.replace(/\r\n/g, '\n');
    const parts = normalized.split('\n');
    return parts.map((line, idx) => (idx < parts.length - 1 ? `${line}\n` : line)).filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
}
export const notebookEditTool = {
    name: 'notebook_edit',
    description: 'Edit a Jupyter Notebook (.ipynb) cell by cell_index or cell_id: replace cell source/type, insert a new cell, or delete a cell.',
    activityKind: 'edit',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'action'],
        properties: {
            path: { type: 'string', description: 'Path to the .ipynb file.' },
            action: {
                type: 'string',
                enum: ['replace', 'insert', 'delete'],
                description: 'Cell edit action.',
            },
            cell_index: {
                type: 'integer',
                minimum: 0,
                description: '0-based cell index (for replace/delete, or insertion position for insert).',
            },
            cell_id: {
                type: 'string',
                description: 'Optional Jupyter cell id to target instead of cell_index.',
            },
            cell_type: {
                type: 'string',
                enum: ['code', 'markdown'],
                description: 'Cell type (default "code" on insert).',
            },
            source: {
                type: 'string',
                description: 'New cell source text (required for replace and insert).',
            },
        },
    },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    formatApprovalPreview: (input, ctx) => {
        const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
        const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
        return {
            target: relPath,
            detail: `notebook ${String(input.action ?? 'replace')} cell ${input.cell_id ?? input.cell_index ?? 0}`,
        };
    },
    toClassifierInput: (input) => `notebook_edit ${String(input.path ?? '')} ${String(input.action ?? '')}`,
    validateInput: (input, ctx) => {
        const rawPath = String(input.path ?? '').trim();
        if (!rawPath)
            return 'Parameter "path" must be non-empty.';
        const action = String(input.action ?? '').toLowerCase();
        if (!['replace', 'insert', 'delete'].includes(action)) {
            return 'Parameter "action" must be replace, insert, or delete.';
        }
        if ((action === 'replace' || action === 'insert') && typeof input.source !== 'string') {
            return `Parameter "source" is required for action "${action}".`;
        }
        const absPath = resolveToolPath(rawPath, ctx.workspaceCwd);
        if (!fs.existsSync(absPath)) {
            return `Notebook not found: ${toDisplayRelPath(absPath, ctx.workspaceCwd)}`;
        }
        const check = ctx.fileState.checkEditable(absPath);
        if (!check.ok)
            return check.reason;
        return null;
    },
    execute: async (input, ctx) => {
        const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
        const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
        const action = String(input.action ?? 'replace').toLowerCase();
        const check = ctx.fileState.checkEditable(absPath);
        if (!check.ok) {
            return { output: check.reason, isError: true, activityTitle: `${relPath} (stale)` };
        }
        let doc;
        try {
            doc = JSON.parse(fs.readFileSync(absPath, 'utf8'));
            if (!doc || !Array.isArray(doc.cells)) {
                throw new Error('Missing "cells" array');
            }
        }
        catch (err) {
            return {
                output: `Invalid .ipynb JSON in ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
                isError: true,
                activityTitle: `${relPath} (invalid ipynb)`,
            };
        }
        let idx = typeof input.cell_index === 'number' ? Math.trunc(input.cell_index) : -1;
        if (typeof input.cell_id === 'string' && input.cell_id.trim()) {
            const byId = doc.cells.findIndex((c) => c.id === input.cell_id);
            if (byId >= 0)
                idx = byId;
            else if (action !== 'insert') {
                return {
                    output: `Cell id "${input.cell_id}" not found in ${relPath}.`,
                    isError: true,
                    activityTitle: `${relPath} (cell not found)`,
                };
            }
        }
        if (action === 'insert') {
            const insertAt = idx >= 0 ? Math.min(idx, doc.cells.length) : doc.cells.length;
            const cellType = input.cell_type === 'markdown' ? 'markdown' : 'code';
            const newCell = {
                cell_type: cellType,
                metadata: {},
                source: toJupyterSourceLines(String(input.source ?? '')),
                ...(cellType === 'code' ? { outputs: [], execution_count: null } : {}),
            };
            doc.cells.splice(insertAt, 0, newCell);
            idx = insertAt;
        }
        else {
            if (idx < 0 || idx >= doc.cells.length) {
                return {
                    output: `Cell index ${idx} out of range (0..${Math.max(0, doc.cells.length - 1)}) in ${relPath}.`,
                    isError: true,
                    activityTitle: `${relPath} (bad index)`,
                };
            }
            if (action === 'delete') {
                doc.cells.splice(idx, 1);
            }
            else {
                const cur = doc.cells[idx];
                const nextType = input.cell_type === 'code' || input.cell_type === 'markdown'
                    ? input.cell_type
                    : cur.cell_type;
                doc.cells[idx] = {
                    ...cur,
                    cell_type: nextType,
                    source: toJupyterSourceLines(String(input.source ?? '')),
                    ...(nextType === 'code' && !Array.isArray(cur.outputs)
                        ? { outputs: [], execution_count: null }
                        : {}),
                };
            }
        }
        await ctx.onBeforeFileMutate?.(absPath);
        const serialized = JSON.stringify(doc, null, 2) + '\n';
        fs.writeFileSync(absPath, serialized, 'utf8');
        const st = fs.statSync(absPath);
        ctx.fileState.recordWrite(absPath, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            content: serialized,
        });
        return {
            output: `Notebook ${relPath}: ${action} at cell ${idx} (total ${doc.cells.length} cells).`,
            activityTitle: `${relPath} (${action} cell ${idx})`,
        };
    },
};
