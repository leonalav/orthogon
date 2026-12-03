export const taskOutputTool = {
    name: 'task_output',
    description: 'Inspect the status and recent stdout/stderr tail of a background shell task started with shell(background=true).',
    activityKind: 'run',
    truncationMode: 'head-tail',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['task_id'],
        properties: {
            task_id: { type: 'string', description: 'Background task ID returned by shell.' },
            tail_lines: {
                type: 'integer',
                minimum: 1,
                description: 'Number of trailing output lines to return (default 120).',
            },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: (input) => ({
        target: `task_output ${String(input.task_id ?? '')}`,
    }),
    toClassifierInput: () => '',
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
                activityTitle: 'task_output (unavailable)',
            };
        }
        const id = String(input.task_id ?? '').trim();
        const tail = typeof input.tail_lines === 'number' ? Math.trunc(input.tail_lines) : 120;
        const res = ctx.processManager.getOutput(id, tail);
        if (!res) {
            return {
                output: `Background task "${id}" not found.`,
                isError: true,
                activityTitle: `task_output ${id} (not found)`,
            };
        }
        const exitInfo = res.task.exitCode !== null ? ` (exit ${res.task.exitCode})` : '';
        return {
            output: `Task ${res.task.id} [${res.task.status}${exitInfo}] — ${res.task.command}\n${res.output || '(no output yet)'}`,
            activityTitle: `task ${res.task.id} (${res.task.status})`,
        };
    },
};
