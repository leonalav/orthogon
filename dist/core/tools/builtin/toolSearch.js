export const toolSearchTool = {
    name: 'tool_search',
    description: 'Search and activate deferred tools (such as large MCP server toolsets) by keyword so their schemas become available on the next step.',
    activityKind: 'search',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
            query: {
                type: 'string',
                description: 'Keyword(s) or tool name fragment (use "*" to list all deferred tools).',
            },
            limit: {
                type: 'integer',
                minimum: 1,
                description: 'Maximum tools to activate (default 8).',
            },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: (input) => ({
        target: `tool_search "${String(input.query ?? '')}"`,
    }),
    toClassifierInput: () => '',
    validateInput: (input) => {
        if (typeof input.query !== 'string' || !input.query.trim()) {
            return 'Parameter "query" must be a non-empty string.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        if (!ctx.registry) {
            return {
                output: 'Tool registry unavailable in execution context.',
                isError: true,
                activityTitle: 'tool_search (unavailable)',
            };
        }
        const query = String(input.query ?? '').trim();
        const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(25, Math.trunc(input.limit))) : 8;
        const matches = ctx.registry.searchDeferred(query).slice(0, limit);
        if (matches.length === 0) {
            const remaining = ctx.registry.listDeferredSummary();
            return {
                output: remaining.length === 0
                    ? 'No deferred tools are registered.'
                    : `No deferred tools matched "${query}". Available deferred tools: ${remaining.map((d) => d.name).join(', ')}`,
                activityTitle: `tool_search "${query}" (0 matches)`,
            };
        }
        const activated = ctx.registry.activateDeferred(matches.map((m) => m.name));
        const lines = matches.map((t) => {
            const props = Object.keys(t.inputSchema.properties ?? {});
            return `- ${t.name}: ${t.description}${props.length > 0 ? ` (params: ${props.join(', ')})` : ''}`;
        });
        return {
            output: `Activated ${activated.length} tool(s) for upcoming steps:\n${lines.join('\n')}`,
            activityTitle: `tool_search "${query}" (+${activated.length} tools)`,
        };
    },
};
