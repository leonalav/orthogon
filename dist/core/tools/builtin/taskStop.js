export const taskStopTool = {
    name: 'task_stop',
    description: 'Stop a running background shell task by task_id.',
    activityKind: 'run',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['task_id'],
        properties: {
            task_id: { type: 'string', description: 'Background task ID to terminate.' },
        },
    },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    formatApprovalPreview: (input) => ({
        target: `stop task ${String(input.task_id ?? '')}`,
    }),
    toClassifierInput: (input) => `task_stop ${String(input.task_id ?? '')}`,
    validateInput: (input) => {
        if (typeof input.task_id !== 'string' || !input.task_id.trim()) {
            return 'Parameter "task_id" must be a non-empty string.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        if (!ctx.processManager) {
            return {
                output: 'Background process manager is not available.',
                isError: true,
                activityTitle: 'task_stop (unavailable)',
            };
        }
        const id = String(input.task_id ?? '').trim();
        const existing = ctx.processManager.getOutput(id, 20);
        if (!existing) {
            return {
                output: `Background task "${id}" not found.`,
                isError: true,
                activityTitle: `task_stop ${id} (not found)`,
            };
        }
        const stopped = ctx.processManager.stop(id);
        return {
            output: stopped
                ? `Stopped background task ${id} (${existing.task.command}).`
                : `Background task ${id} was already ${existing.task.status}.`,
            activityTitle: stopped ? `stopped ${id}` : `${id} (${existing.task.status})`,
        };
    },
};
