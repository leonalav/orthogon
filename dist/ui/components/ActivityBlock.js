import { Fragment as _Fragment, jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { THEME } from '../theme.js';
export const STEP_STYLES = {
    thinking: { icon: '◌', label: 'Thought', color: '#A5B4FC' },
    read: { icon: '◇', label: 'Read', color: '#7DD3FC' },
    search: { icon: '◎', label: 'Search', color: '#67E8F9' },
    edit: { icon: '◈', label: 'Edit', color: '#BAE6FD' },
    run: { icon: '▸', label: 'Run', color: '#38BDF8' },
    mcp: { icon: '⬡', label: 'MCP', color: '#A78BFA' },
    lsp: { icon: '❖', label: 'LSP', color: '#34D399' },
    hook: { icon: '⚡', label: 'Hook', color: '#FBBF24' },
};
export function formatElapsedDuration(ms) {
    const safeMs = Math.max(0, ms);
    const secs = safeMs / 1000;
    if (secs < 60) {
        return `${secs.toFixed(1)}s`;
    }
    const mins = Math.floor(secs / 60);
    const rem = Math.floor(secs % 60);
    return `${mins}m ${rem}s`;
}
const LiveDuration = React.memo(({ startedAtMs, fallback }) => {
    const [nowMs, setNowMs] = useState(() => Date.now());
    useEffect(() => {
        if (typeof startedAtMs !== 'number')
            return;
        setNowMs(Date.now());
        const timer = setInterval(() => {
            setNowMs(Date.now());
        }, 100);
        return () => clearInterval(timer);
    }, [startedAtMs]);
    if (typeof startedAtMs === 'number') {
        return _jsx(_Fragment, { children: formatElapsedDuration(nowMs - startedAtMs) });
    }
    return _jsx(_Fragment, { children: fallback });
});
export const ActivityBlock = React.memo(({ activity, collapsed, width, isLatest = false, }) => {
    const safeWidth = Math.max(24, width);
    const toggleHint = isLatest ? ' · Ctrl+O to ' + (collapsed ? 'expand' : 'collapse') : '';
    if (collapsed) {
        return (_jsx(Box, { justifyContent: "space-between", width: safeWidth, paddingLeft: 2, children: _jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "\u25B8" }), _jsx(Text, { color: THEME.inkSecondary, children: activity.summary }), _jsxs(Text, { color: THEME.inkMuted, children: ["(", _jsx(LiveDuration, { startedAtMs: activity.startedAtMs, fallback: activity.totalDuration }), toggleHint, ")"] })] }) }));
    }
    return (_jsxs(Box, { flexDirection: "column", paddingLeft: 2, width: safeWidth, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "\u25BE" }), _jsx(Text, { color: THEME.inkSecondary, bold: true, children: "Activity" }), _jsxs(Text, { color: THEME.inkMuted, children: ["\u00B7 ", activity.steps.length, " step", activity.steps.length === 1 ? '' : 's', " (", _jsx(LiveDuration, { startedAtMs: activity.startedAtMs, fallback: activity.totalDuration }), toggleHint, ")"] })] }), activity.steps.map((step, idx) => {
                const style = STEP_STYLES[step.kind];
                return (_jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { justifyContent: "space-between", width: Math.max(20, safeWidth - 2), children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502" }), _jsx(Text, { color: step.status === 'error' ? THEME.err : style.color, children: style.icon }), _jsx(Text, { color: style.color, bold: true, children: style.label }), _jsx(Text, { color: THEME.inkPrimary, children: step.title }), step.diffStats ? (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.ok, children: `+${step.diffStats.added}` }), _jsx(Text, { color: THEME.err, children: `-${step.diffStats.removed}` })] })) : null] }), typeof step.startedAtMs === 'number' || step.duration ? (_jsx(Text, { color: THEME.inkMuted, children: _jsx(LiveDuration, { startedAtMs: step.startedAtMs, fallback: step.duration ?? '' }) })) : null] }), step.detail ? (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502" }), _jsx(Text, { color: THEME.inkMuted, children: '  ' + step.detail })] })) : null] }, `${step.kind}-${idx}`));
            })] }));
});
