import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import path from 'node:path';
const stages = {
    setup: ['Set up', 'none'], read: ['Read the files', 'deep'], rules: ['Rules list', 'normal'],
    solve: ['Complete deliverables', 'normal'],
    'safe-draft': ['Safe draft', 'normal'], improve: ['Improve', 'normal'], review: ['Fresh-eyes check', 'deep'],
    fix: ['Fix', 'normal'], alternatives: ['Try alternatives', 'normal'], 'hand-in': ['Hand-in check', 'none'], done: ['Hand-in check', 'none'],
};
export function EngineerModeScreen({ view, onCancel, onClose }) {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (!view.running)
            return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [view.running]);
    useInput((input, key) => {
        if (!key.escape && !(key.ctrl && input === 'c'))
            return;
        if (view.running)
            onCancel();
        else
            onClose();
    });
    const state = view.state;
    const [stage, thinking] = stages[state?.stage ?? 'setup'];
    const stopwatch = state ? Math.max(state.elapsedMs, view.running ? now - state.createdWall : 0) : 0;
    const remains = state ? Math.ceil(Math.max(0, state.schedule.deadline - stopwatch) / 1000) : undefined;
    const rules = state?.manifest?.rules ?? [];
    const unchecked = rules.filter(rule => rule.status === 'unchecked' || rule.status === 'unresolved');
    const failed = rules.filter(rule => rule.status === 'failed');
    const remainingSpend = state?.limits.usd === undefined ? 'no dollar cap' : '$' + Math.max(0, state.limits.usd - state.spend.usd).toFixed(4) + ' remaining';
    return _jsxs(Box, { flexDirection: "column", paddingX: 1, children: [_jsx(Text, { bold: true, children: "Engineering Mode" }), _jsxs(Text, { children: [state?.profile === 'contest' ? 'Contest mode' : 'Lab mode', " \u00B7 ", stage, " \u00B7 Thinking ", thinking] }), _jsxs(Text, { children: [remains === undefined ? 'Starting' : `${Math.floor(remains / 60)}m ${remains % 60}s remaining`, ' · ', state?.spend.tokens ?? 0, " tokens \u00B7 $", (state?.spend.usd ?? 0).toFixed(4), " charged \u00B7 ", remainingSpend] }), view.runId && _jsxs(Text, { dimColor: true, children: ["Run ", view.runId] }), _jsxs(Text, { children: ["Unchecked rules ", unchecked.length, " \u00B7 Failed rules ", failed.length, " \u00B7 Open findings ", state?.findings.length ?? 0] }), [...unchecked, ...failed].map(rule => _jsxs(Text, { children: [rule.id, " \u00B7 ", rule.status, " \u00B7 ", rule.requirement] }, rule.id)), state?.findings.map(finding => _jsxs(Text, { children: [finding.severity, " \u00B7 ", finding.explanation] }, finding.id)), state?.files.map(file => _jsx(Text, { children: path.join(state.outputRoot, file.path) }, file.path)), state?.manifest && _jsxs(Text, { children: ["Hand-in ", state.manifest.status, " \u00B7 ", state.manifest.failures.length, " outstanding"] }), state?.issues.map(issue => _jsx(Text, { children: issue }, issue)), view.error && _jsx(Text, { color: "red", children: view.error }), _jsx(Text, { dimColor: true, children: view.running ? 'Esc cancels the run' : 'Esc returns to chat' })] });
}
