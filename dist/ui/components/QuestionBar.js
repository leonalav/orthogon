import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { applyTextKey, EMPTY_TEXT_STATE } from './textEdit.js';
import { THEME } from '../theme.js';
function truncateLine(text, maxLen) {
    if (maxLen <= 1)
        return '';
    if (text.length <= maxLen)
        return text;
    return text.slice(0, maxLen - 1) + '…';
}
export const QuestionBar = ({ request, width, onRespond, }) => {
    const [cursor, setCursor] = useState(0);
    const [selectedSet, setSelectedSet] = useState(() => new Set());
    const [customMode, setCustomMode] = useState(false);
    const [customEdit, setCustomEdit] = useState(EMPTY_TEXT_STATE);
    const safeWidth = Math.max(44, width);
    const panelWidth = safeWidth - 2;
    const innerWidth = Math.max(20, panelWidth - 4);
    const options = request.options.length > 0 ? request.options : ['Yes', 'No'];
    useInput((input, key) => {
        if (customMode) {
            if (key.escape) {
                setCustomMode(false);
                setCustomEdit(EMPTY_TEXT_STATE);
                return;
            }
            if (key.return) {
                const text = customEdit.value.trim();
                const chosen = Array.from(selectedSet)
                    .sort((a, b) => a - b)
                    .map((i) => options[i])
                    .filter(Boolean);
                onRespond({
                    selected: chosen,
                    ...(text ? { customText: text } : {}),
                });
                return;
            }
            const next = applyTextKey(customEdit, input, key);
            if (next !== null)
                setCustomEdit(next);
            return;
        }
        if (key.escape) {
            onRespond({ selected: [], cancelled: true });
            return;
        }
        if (key.upArrow) {
            setCursor((prev) => (prev - 1 + options.length) % options.length);
            return;
        }
        if (key.downArrow) {
            setCursor((prev) => (prev + 1) % options.length);
            return;
        }
        if (input === ' ' && request.multiSelect) {
            setSelectedSet((prev) => {
                const next = new Set(prev);
                if (next.has(cursor))
                    next.delete(cursor);
                else
                    next.add(cursor);
                return next;
            });
            return;
        }
        if (input.toLowerCase() === 'o') {
            setCustomMode(true);
            setCustomEdit(EMPTY_TEXT_STATE);
            return;
        }
        if (key.return) {
            if (request.multiSelect) {
                const chosen = Array.from(selectedSet)
                    .sort((a, b) => a - b)
                    .map((i) => options[i])
                    .filter(Boolean);
                onRespond({
                    selected: chosen.length > 0 ? chosen : [options[cursor]],
                });
            }
            else {
                onRespond({ selected: [options[cursor]] });
            }
        }
    }, { isActive: true });
    const headerTitle = '◌ QUESTION';
    const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - 2);
    return (_jsxs(Box, { flexDirection: "column", paddingX: 1, width: safeWidth, children: [_jsxs(Text, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u250C\u2500 " }), _jsx(Text, { color: THEME.accent, bold: true, children: headerTitle }), _jsx(Text, { color: THEME.inkSubtle, children: ' ' + '─'.repeat(dashes) + '─┐' })] }), _jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: THEME.inkPrimary, bold: true, children: truncateLine(request.question, innerWidth) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), options.map((opt, idx) => {
                const isCur = idx === cursor;
                const isChecked = request.multiSelect ? selectedSet.has(idx) : isCur;
                const marker = request.multiSelect
                    ? isChecked
                        ? '[✓]'
                        : '[ ]'
                    : isCur
                        ? '▸'
                        : ' ';
                return (_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: isCur ? THEME.accent : THEME.inkSecondary, bold: isCur, children: truncateLine(`${marker} ${opt}`, innerWidth) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }, `opt-${idx}`));
            }), _jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), customMode ? (_jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "Other \u203A " }), _jsx(Text, { color: THEME.inkPrimary, children: truncateLine(customEdit.value, Math.max(10, innerWidth - 28)) }), _jsx(Text, { inverse: true, color: THEME.accent, children: ' ' }), _jsx(Text, { color: THEME.inkMuted, children: " (Enter: send \u00B7 Esc: back)" })] })) : (_jsx(Text, { color: THEME.inkMuted, children: truncateLine(request.multiSelect
                                    ? '↑/↓ move · Space toggle · Enter submit · [o] Other · Esc cancel'
                                    : '↑/↓ move · Enter select · [o] Other · Esc cancel', innerWidth) }))] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), _jsx(Text, { color: THEME.inkSubtle, children: '└' + '─'.repeat(Math.max(2, panelWidth - 2)) + '┘' })] }));
};
