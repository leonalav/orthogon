import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { deleteSession, formatRelativeTime, listSessions, } from '../../core/sessions.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { applyTextKey } from '../components/textEdit.js';
import { THEME } from '../theme.js';
function truncateText(text, maxLen) {
    if (maxLen <= 0)
        return '';
    if (text.length <= maxLen)
        return text;
    if (maxLen <= 1)
        return text.slice(0, maxLen);
    return text.slice(0, maxLen - 1) + '…';
}
export const ResumeScreen = ({ currentSessionId, initialQuery = '', termCols, termRows, onResume, onNewSession, onCancel, }) => {
    const [sessions, setSessions] = useState(() => listSessions());
    const [cursor, setCursor] = useState(0);
    const [filterEdit, setFilterEdit] = useState(() => ({
        value: initialQuery,
        cursor: initialQuery.length,
    }));
    const [isFiltering, setIsFiltering] = useState(false);
    const filtered = useMemo(() => {
        const q = filterEdit.value.trim().toLowerCase();
        if (!q)
            return sessions;
        return sessions.filter((s) => s.title.toLowerCase().includes(q) ||
            (s.modelId ? s.modelId.toLowerCase().includes(q) : false) ||
            s.workspacePath.toLowerCase().includes(q) ||
            s.previewText.toLowerCase().includes(q));
    }, [filterEdit.value, sessions]);
    useEffect(() => {
        if (cursor >= filtered.length) {
            setCursor(Math.max(0, filtered.length - 1));
        }
    }, [cursor, filtered.length]);
    useInput((input, key) => {
        if (isFiltering) {
            if (key.escape || key.return) {
                setIsFiltering(false);
                return;
            }
            const next = applyTextKey(filterEdit, input, key);
            if (next !== null) {
                setFilterEdit(next);
                setCursor(0);
            }
            return;
        }
        if (key.escape) {
            onCancel();
            return;
        }
        if (input === '/') {
            setIsFiltering(true);
            return;
        }
        if (input.toLowerCase() === 'n') {
            onNewSession();
            return;
        }
        if (filtered.length === 0) {
            if (key.return)
                onNewSession();
            return;
        }
        if (key.upArrow) {
            setCursor((c) => Math.max(0, c - 1));
            return;
        }
        if (key.downArrow) {
            setCursor((c) => Math.min(filtered.length - 1, c + 1));
            return;
        }
        if (key.return) {
            const chosen = filtered[cursor];
            if (chosen)
                onResume(chosen.id);
            return;
        }
        if (input.toLowerCase() === 'd' || key.backspace || key.delete) {
            const target = filtered[cursor];
            if (!target)
                return;
            deleteSession(target.id);
            setSessions(listSessions());
        }
    }, { isActive: true });
    const safeCols = Math.max(48, termCols);
    const rule = '─'.repeat(safeCols);
    const listWindow = Math.max(4, termRows - 14);
    const winStart = Math.max(0, Math.min(Math.max(0, filtered.length - listWindow), cursor - Math.floor(listWindow / 2)));
    const visible = filtered.slice(winStart, winStart + listWindow);
    const highlighted = filtered[cursor] ?? null;
    return (_jsxs(Box, { flexDirection: "column", width: safeCols, height: Math.max(10, termRows - 1), children: [_jsx(HeaderBar, { rightLabel: `resume · ${sessions.length} saved`, width: safeCols }), _jsxs(Box, { flexGrow: 1, flexDirection: "column", paddingX: 2, paddingY: 1, gap: 1, overflow: "hidden", children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Past Chat Sessions" }), isFiltering ? (_jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "/ " }), _jsx(Text, { color: THEME.inkPrimary, children: filterEdit.value }), _jsx(Text, { inverse: true, color: THEME.accent, children: ' ' })] })) : filterEdit.value ? (_jsx(Text, { color: THEME.inkSecondary, children: `filter: "${filterEdit.value}"` })) : (_jsx(Text, { color: THEME.inkMuted, children: "/ to search" }))] }), filtered.length === 0 ? (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsx(Text, { color: THEME.inkSecondary, children: sessions.length === 0
                                    ? 'No saved chat sessions yet. Start chatting or press n for a new session.'
                                    : `No sessions matching "${filterEdit.value}".` }), _jsx(Text, { color: THEME.accent, children: "Press n for a new chat, or Esc to go back." })] })) : (_jsxs(Box, { flexDirection: "column", children: [winStart > 0 ? (_jsx(Text, { color: THEME.inkMuted, children: `  ▲ ${winStart} more above` })) : null, visible.map((s, idx) => {
                                const absIdx = winStart + idx;
                                const focused = absIdx === cursor;
                                const isCurrent = s.id === currentSessionId;
                                const timeStr = formatRelativeTime(s.updatedAt);
                                const modelStr = s.modelId ? truncateText(s.modelId, 18) : 'no-model';
                                const meta = `${s.messageCount} msgs · ${modelStr} · ${timeStr}`;
                                const maxTitleW = Math.max(16, safeCols - 4 - meta.length - 6);
                                return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: isCurrent ? THEME.ok : THEME.inkMuted, children: isCurrent ? '●' : '○' }), _jsx(Text, { color: focused ? THEME.accentBright : THEME.inkPrimary, bold: focused || isCurrent, children: truncateText(s.title, maxTitleW) })] }), _jsx(Text, { color: THEME.inkMuted, children: meta })] }, s.id));
                            }), winStart + visible.length < filtered.length ? (_jsx(Text, { color: THEME.inkMuted, children: `  ▼ ${filtered.length - (winStart + visible.length)} more below` })) : null] })), highlighted ? (_jsxs(Box, { flexDirection: "column", marginTop: 1, children: [_jsx(Text, { color: THEME.inkSubtle, children: '─'.repeat(Math.max(20, safeCols - 4)) }), _jsx(Text, { color: THEME.inkMuted, children: truncateText(`${highlighted.workspacePath}  ·  cost: $${highlighted.costUsd.toFixed(4)}`, safeCols - 4) }), _jsx(Text, { color: THEME.inkSecondary, children: truncateText(highlighted.previewText || '(empty)', safeCols - 4) })] })) : null] }), _jsx(Text, { color: THEME.inkSubtle, children: rule }), _jsxs(Box, { justifyContent: "space-between", width: safeCols, paddingX: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: isFiltering
                            ? 'Type to filter · Enter/Esc: done'
                            : '↑/↓: select · Enter: resume · /: search · d: delete · n: new · Esc: back' }), _jsx(Text, { color: THEME.inkSecondary, children: "/resume" })] })] }));
};
