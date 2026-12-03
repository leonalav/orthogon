import { createWorktree, listWorktrees, removeWorktree } from '../../worktree.js';
export const worktreeListTool = {
    name: 'worktree_list',
    description: 'List all git worktrees associated with the current repository.',
    activityKind: 'read',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: () => ({ target: 'git worktree list' }),
    toClassifierInput: () => '',
    execute: async (_input, ctx) => {
        const res = await listWorktrees(ctx.workspaceCwd);
        if (!res.ok) {
            return { output: res.error, isError: true, activityTitle: 'worktree_list (error)' };
        }
        const lines = res.worktrees.map((w) => `- ${w.path} [${w.branch ?? (w.bare ? 'bare' : 'detached')}] (${w.head.slice(0, 7)})`);
        return {
            output: lines.join('\n') || 'No git worktrees found.',
            activityTitle: `worktree_list (${res.worktrees.length})`,
        };
    },
};
export const worktreeCreateTool = {
    name: 'worktree_create',
    description: 'Create an isolated git worktree directory and branch for parallel or risky edits.',
    activityKind: 'run',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
            name: { type: 'string', description: 'Branch/worktree name (e.g. "feat-auth").' },
            base_branch: { type: 'string', description: 'Optional base branch or commit.' },
        },
    },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    formatApprovalPreview: (input) => ({
        target: `worktree create ${String(input.name ?? '')}`,
    }),
    toClassifierInput: (input) => `worktree_create ${String(input.name ?? '')} ${String(input.base_branch ?? '')}`,
    validateInput: (input) => {
        if (typeof input.name !== 'string' || !input.name.trim()) {
            return 'Parameter "name" must be a non-empty string.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const res = await createWorktree(ctx.workspaceCwd, String(input.name ?? ''), typeof input.base_branch === 'string' ? input.base_branch : undefined);
        if (!res.ok) {
            return { output: res.error, isError: true, activityTitle: 'worktree_create (failed)' };
        }
        return {
            output: `Created git worktree at ${res.worktreePath} (branch: ${res.branch}).`,
            activityTitle: `worktree ${res.branch}`,
        };
    },
};
export const worktreeRemoveTool = {
    name: 'worktree_remove',
    description: 'Remove an existing git worktree directory.',
    activityKind: 'run',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
            path: { type: 'string', description: 'Path to the git worktree directory to remove.' },
            force: { type: 'boolean', description: 'Force removal even with uncommitted changes.' },
        },
    },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    formatApprovalPreview: (input) => ({
        target: `worktree remove ${String(input.path ?? '')}`,
    }),
    toClassifierInput: (input) => `worktree_remove ${String(input.path ?? '')}`,
    validateInput: (input) => {
        if (typeof input.path !== 'string' || !input.path.trim()) {
            return 'Parameter "path" must be a non-empty string.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const res = await removeWorktree(ctx.workspaceCwd, String(input.path ?? ''), input.force === true);
        if (!res.ok) {
            return { output: res.error, isError: true, activityTitle: 'worktree_remove (failed)' };
        }
        return {
            output: `Removed git worktree ${res.removedPath}.`,
            activityTitle: `removed worktree`,
        };
    },
};
