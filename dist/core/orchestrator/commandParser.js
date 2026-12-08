/**
 * Parse arguments passed to `/orchestrator ...` or `/plan ...`.
 */
export function parseModeCommandArgs(mode, rawArg) {
    const trimmed = rawArg.trim();
    if (!trimmed) {
        return { kind: 'bare', mode };
    }
    const tokens = trimmed.split(/\s+/);
    const first = tokens[0].toLowerCase();
    if ((first === 'config' || first === 'configure') && tokens.length === 1) {
        return { kind: 'config', mode };
    }
    if ((first === 'status' || first === 'runs' || first === 'list') && tokens.length === 1) {
        return { kind: 'status', mode };
    }
    if (first === 'resume') {
        let runId;
        const budgetOverride = {};
        const invalid = () => ({ kind: 'invalid', mode,
            message: `Usage: /${mode} resume [run_id] [--max-calls N] [--max-tokens N] (positive integer ceilings).` });
        for (let i = 1; i < tokens.length; i++) {
            const token = tokens[i];
            const key = token === '--max-calls' ? 'maxTotalSteps' : token === '--max-tokens' ? 'maxTokenBudget' : null;
            if (!key) {
                if (runId || token.startsWith('-'))
                    return invalid();
                runId = token;
                continue;
            }
            const raw = tokens[++i];
            const value = Number(raw);
            if (budgetOverride[key] !== undefined || !/^\d+$/.test(raw ?? '') || !Number.isSafeInteger(value) || value < 1)
                return invalid();
            budgetOverride[key] = value;
        }
        return { kind: 'resume', mode, runId, ...(Object.keys(budgetOverride).length ? { budgetOverride } : {}) };
    }
    if (first === 'inspect') {
        const role = tokens.slice(1).join(' ').trim() || undefined;
        return { kind: 'inspect', mode, role };
    }
    let autoApprove = false;
    const goalTokens = [];
    for (const tok of tokens) {
        if (tok === '--auto') {
            autoApprove = true;
        }
        else {
            goalTokens.push(tok);
        }
    }
    const goal = goalTokens.join(' ').trim();
    if (!goal) {
        return { kind: 'bare', mode };
    }
    return {
        kind: 'run',
        mode,
        goal,
        autoApprove,
    };
}
