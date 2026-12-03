import { deleteMemoryFile, listMemoryFiles, readMemoryFile, writeMemoryFile, } from '../../memory.js';
export const memoryTool = {
    name: 'memory',
    description: 'Read, write, list, or delete persistent cross-session project memory files (default index: MEMORY.md). Use to remember durable architecture notes, conventions, and user preferences across sessions.',
    activityKind: 'read',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
            action: {
                type: 'string',
                enum: ['list', 'read', 'write', 'delete'],
                description: 'Memory operation to perform.',
            },
            name: {
                type: 'string',
                description: 'Memory filename (e.g. "MEMORY.md" or "architecture.md"). Required for read/write/delete.',
            },
            content: {
                type: 'string',
                description: 'Markdown content to write when action is "write".',
            },
        },
    },
    isReadOnly: (input) => {
        const act = String(input.action ?? 'list').toLowerCase();
        return act === 'list' || act === 'read';
    },
    isConcurrencySafe: (input) => {
        const act = String(input.action ?? 'list').toLowerCase();
        return act === 'list' || act === 'read';
    },
    formatApprovalPreview: (input) => {
        const act = String(input.action ?? 'list');
        const name = input.name ? String(input.name) : 'MEMORY.md';
        return { target: `memory ${act} ${name}` };
    },
    toClassifierInput: (input) => `memory ${String(input.action ?? '')} ${String(input.name ?? '')}`,
    validateInput: (input) => {
        const action = String(input.action ?? '').toLowerCase();
        if (!['list', 'read', 'write', 'delete'].includes(action)) {
            return 'Parameter "action" must be one of: list, read, write, delete.';
        }
        if ((action === 'write' || action === 'delete') && !String(input.name ?? '').trim()) {
            return `Parameter "name" is required for memory "${action}".`;
        }
        if (action === 'write' && typeof input.content !== 'string') {
            return 'Parameter "content" must be a string for memory "write".';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const action = String(input.action ?? 'list').toLowerCase();
        if (action === 'list') {
            const files = listMemoryFiles(ctx.workspaceCwd);
            return {
                output: files.length > 0
                    ? `Project memory files (${files.length}):\n${files.map((f) => `- ${f}`).join('\n')}`
                    : 'No project memory files saved yet.',
                activityTitle: `memory list (${files.length})`,
            };
        }
        const name = String(input.name ?? 'MEMORY.md');
        if (action === 'read') {
            const res = readMemoryFile(ctx.workspaceCwd, name);
            if (!res.ok) {
                return { output: res.error, isError: true, activityTitle: `memory read (${name})` };
            }
            return { output: res.content || '(empty memory file)', activityTitle: `memory ${res.name}` };
        }
        if (action === 'write') {
            const res = writeMemoryFile(ctx.workspaceCwd, name, String(input.content ?? ''));
            if (!res.ok) {
                return { output: res.error, isError: true, activityTitle: `memory write (${name})` };
            }
            return {
                output: `Saved project memory "${res.name}" (${res.bytes} bytes).`,
                activityTitle: `saved memory ${res.name}`,
            };
        }
        const res = deleteMemoryFile(ctx.workspaceCwd, name);
        if (!res.ok) {
            return { output: res.error, isError: true, activityTitle: `memory delete (${name})` };
        }
        return {
            output: `Deleted project memory "${res.name}".`,
            activityTitle: `deleted memory ${res.name}`,
        };
    },
};
