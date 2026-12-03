import fs from 'node:fs';
import path from 'node:path';
import { resolveToolPath, toDisplayRelPath } from '../paths.js';
import { computeLineDiffStats } from './edit.js';
export const writeTool = {
    name: 'write',
    description: 'Create a new file or overwrite an existing file (creating parent directories automatically). If overwriting an existing file, you must read it first.',
    activityKind: 'edit',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'content'],
        properties: {
            path: { type: 'string', description: 'Path to create or overwrite.' },
            content: { type: 'string', description: 'Full file contents to write.' },
        },
    },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    formatApprovalPreview: (input, ctx) => {
        const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
        const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
        const content = String(input.content ?? '');
        const lines = content ? content.split(/\r?\n/) : [];
        const exists = fs.existsSync(absPath);
        if (!exists) {
            return {
                target: relPath,
                detail: 'new file',
                diffStats: { added: lines.length, removed: 0 },
                diffPreview: lines.slice(0, 6).map((l) => `+ ${l}`),
            };
        }
        try {
            const before = fs.readFileSync(absPath, 'utf8');
            const stats = computeLineDiffStats(before.replace(/\r\n/g, '\n'), content.replace(/\r\n/g, '\n'));
            return {
                target: relPath,
                detail: 'overwrite',
                diffStats: { added: stats.added, removed: stats.removed },
                diffPreview: stats.preview.slice(0, 6),
            };
        }
        catch {
            return { target: relPath, detail: 'overwrite' };
        }
    },
    toClassifierInput: (input) => {
        const lines = String(input.content ?? '').split(/\r?\n/).length;
        return `write ${String(input.path ?? '')} (${lines} lines)`;
    },
    validateInput: (input, ctx) => {
        const rawPath = String(input.path ?? '').trim();
        if (!rawPath)
            return 'Parameter "path" must be a non-empty string.';
        if (ctx.isSshWorkspace && ctx.sshClient) {
            return null;
        }
        const absPath = resolveToolPath(rawPath, ctx.workspaceCwd);
        if (fs.existsSync(absPath)) {
            const stat = fs.statSync(absPath);
            if (stat.isDirectory()) {
                return `Cannot overwrite directory "${toDisplayRelPath(absPath, ctx.workspaceCwd)}".`;
            }
            const check = ctx.fileState.checkEditable(absPath);
            if (!check.ok)
                return check.reason;
        }
        return null;
    },
    execute: async (input, ctx) => {
        const content = String(input.content ?? '');
        if (ctx.isSshWorkspace && ctx.sshClient) {
            const remotePath = ctx.sshClient.resolveRemotePath(String(input.path ?? ''));
            const writeRes = await ctx.sshClient.writeFile(remotePath, content);
            if (!writeRes.ok) {
                return { output: writeRes.error, isError: true, activityTitle: `${remotePath} (ssh error)` };
            }
            ctx.fileState.recordWrite(remotePath, {
                mtimeMs: Date.now(),
                size: Buffer.byteLength(content, 'utf8'),
                content,
            });
            const lines = content ? content.split(/\r?\n/).length : 0;
            return {
                output: `Wrote remote file ${remotePath} (${lines} lines).`,
                activityTitle: `${remotePath} (ssh)`,
            };
        }
        const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
        const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
        const existed = fs.existsSync(absPath);
        let beforeLf = '';
        if (existed) {
            const check = ctx.fileState.checkEditable(absPath);
            if (!check.ok) {
                return {
                    output: check.reason,
                    isError: true,
                    activityTitle: `${relPath} (stale)`,
                };
            }
            beforeLf = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
        }
        await ctx.onBeforeFileMutate?.(absPath);
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, content, 'utf8');
        const statAfter = fs.statSync(absPath);
        ctx.fileState.recordWrite(absPath, {
            mtimeMs: statAfter.mtimeMs,
            size: statAfter.size,
            content,
        });
        const afterLf = content.replace(/\r\n/g, '\n');
        const stats = existed
            ? computeLineDiffStats(beforeLf, afterLf)
            : { added: afterLf ? afterLf.split('\n').length : 0, removed: 0 };
        return {
            output: `${existed ? 'Overwrote' : 'Created'} ${relPath} (+${stats.added}/-${stats.removed}).`,
            activityTitle: relPath,
            diffStats: { added: stats.added, removed: stats.removed },
        };
    },
};
