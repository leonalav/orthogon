export const askUserTool = {
    name: 'ask_user',
    description: 'Ask the user a structured multiple-choice (or custom free-text) clarification question when requirements or trade-offs are ambiguous.',
    activityKind: 'thinking',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'options'],
        properties: {
            question: { type: 'string', description: 'Concise question to display to the user.' },
            options: {
                type: 'array',
                items: { type: 'string' },
                description: '2-5 concrete answer choices (an "Other / custom" option is also available in the UI).',
            },
            multi_select: {
                type: 'boolean',
                description: 'Allow selecting multiple choices instead of one.',
            },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => false,
    formatApprovalPreview: (input) => ({
        target: `ask_user: ${String(input.question ?? '').slice(0, 60)}`,
    }),
    toClassifierInput: () => '',
    validateInput: (input) => {
        if (typeof input.question !== 'string' || !input.question.trim()) {
            return 'Parameter "question" must be a non-empty string.';
        }
        if (!Array.isArray(input.options) || input.options.length === 0) {
            return 'Parameter "options" must be a non-empty array of strings.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const question = String(input.question ?? '').trim();
        const options = (Array.isArray(input.options) ? input.options : [])
            .map((o) => String(o ?? '').trim())
            .filter(Boolean);
        const multiSelect = input.multi_select === true;
        if (!ctx.onAskUser) {
            return {
                output: 'Interactive ask_user prompt is unavailable in this execution context.',
                isError: true,
                activityTitle: 'ask_user (unavailable)',
            };
        }
        const res = await ctx.onAskUser({ question, options, multiSelect });
        if (res.cancelled) {
            return {
                output: 'User cancelled the question prompt.',
                isError: true,
                activityTitle: 'ask_user (cancelled)',
            };
        }
        const chosen = [...res.selected];
        if (res.customText?.trim()) {
            chosen.push(res.customText.trim());
        }
        const answerText = chosen.length > 0 ? chosen.join(', ') : '(no selection)';
        return {
            output: `User answered: ${answerText}`,
            activityTitle: `asked user -> ${answerText.slice(0, 48)}`,
        };
    },
};
