import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { THEME } from '../theme.js';
function truncateLine(text, maxLen) {
    if (maxLen <= 1)
        return '';
    if (text.length <= maxLen)
        return text;
    return text.slice(0, maxLen - 1) + '…';
}
export const TasksBar = ({ tasks, width, onReadOutput, onStopTask, onClose, }) => {
    const [cursor, setCursor] = useState(0);
    const [previewId, setPreviewId] = useState(null);
    const safeWidth = Math.max(44, width);
    const panelWidth = safeWidth - 2;
    const innerWidth = Math.max(20, panelWidth - 4);
    const clampedCursor = Math.min(cursor, Math.max(0, tasks.length - 1));
    const selected = tasks[clampedCursor];
    useInput((input, key) => {
        if (key.escape) {
            onClose();
            return;
        }
        if (tasks.length === 0)
            return;
        if (key.upArrow) {
            setCursor((prev) => (prev - 1 + tasks.length) % tasks.length);
            return;
        }
        if (key.downArrow) {
            setCursor((prev) => (prev + 1) % tasks.length);
            return;
        }
        if (key.return && selected) {
            setPreviewId((prev) => (prev === selected.id ? null : selected.id));
            return;
        }
        if (input.toLowerCase() === 'x' && selected && selected.status === 'running') {
            onStopTask(selected.id);
        }
    }, { isActive: true });
    const headerTitle = `▸ BACKGROUND TASKS (${tasks.length})`;
    const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - 2);
    const previewLines = previewId
        ? onReadOutput(previewId)
            .split(/\r?\n/)
            .filter((l) => l.length > 0)
            .slice(-5)
        : [];
    return (_jsxs(Box, { flexDirection: "column", paddingX: 1, width: safeWidth, children: [_jsxs(Text, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u250C\u2500 " }), _jsx(Text, { color: THEME.accent, bold: true, children: headerTitle }), _jsx(Text, { color: THEME.inkSubtle, children: ' ' + '─'.repeat(dashes) + '─┐' })] }), tasks.length === 0 ? (_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: THEME.inkMuted, children: "No background tasks in this session." })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] })) : (tasks.slice(0, 6).map((t, idx) => {
                const isCur = idx === clampedCursor;
                const elapsedSec = Math.max(0, Math.round(((t.endedAtMs ?? Date.now()) - t.startedAtMs) / 1000));
                const statusColor = t.status === 'running'
                    ? THEME.ok
                    : t.status === 'killed'
                        ? THEME.warn
                        : t.exitCode === 0
                            ? THEME.inkSecondary
                            : THEME.err;
                const rowText = `${isCur ? '▸' : ' '} ${t.id} [${t.status}${t.exitCode !== null ? `:${t.exitCode}` : ''}] ${elapsedSec}s · ${t.command}`;
                return (_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: isCur ? THEME.accent : statusColor, children: truncateLine(rowText, innerWidth) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }, t.id));
            })), previewLines.length > 0 ? (_jsxs(_Fragment, { children: [_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: THEME.accentDim, children: `Tail (${previewId}):` })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), previewLines.map((line, i) => (_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: THEME.inkSecondary, children: truncateLine(`  ${line}`, innerWidth) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }, `prev-${i}`)))] })) : null, _jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: THEME.inkMuted, children: truncateLine('↑/↓ select · Enter tail output · [x] stop running · Esc close', innerWidth) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), _jsx(Text, { color: THEME.inkSubtle, children: '└' + '─'.repeat(Math.max(2, panelWidth - 2)) + '┘' })] }));
};
