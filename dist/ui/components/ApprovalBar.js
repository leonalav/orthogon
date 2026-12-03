import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { STEP_STYLES } from './ActivityBlock.js';
import { applyTextKey, EMPTY_TEXT_STATE } from './textEdit.js';
import { THEME } from '../theme.js';
function truncateLine(text, maxLen) {
    if (maxLen <= 1)
        return '';
    if (text.length <= maxLen)
        return text;
    return text.slice(0, maxLen - 1) + '…';
}
export const ApprovalBar = ({ request, width, onRespond, }) => {
    const [feedbackMode, setFeedbackMode] = useState(false);
    const [feedbackEdit, setFeedbackEdit] = useState(EMPTY_TEXT_STATE);
    const safeWidth = Math.max(44, width);
    const panelWidth = safeWidth - 2;
    const innerWidth = Math.max(20, panelWidth - 4);
    const style = STEP_STYLES[request.activityKind] ?? STEP_STYLES.run;
    useInput((input, key) => {
        if (feedbackMode) {
            if (key.escape) {
                setFeedbackMode(false);
                setFeedbackEdit(EMPTY_TEXT_STATE);
                return;
            }
            if (key.return) {
                const msg = feedbackEdit.value.trim();
                onRespond(msg ? { action: 'reject', feedback: msg } : { action: 'reject' });
                return;
            }
            const next = applyTextKey(feedbackEdit, input, key);
            if (next !== null)
                setFeedbackEdit(next);
            return;
        }
        if (key.escape) {
            onRespond({ action: 'abort' });
            return;
        }
        if (key.return || input.toLowerCase() === 'y') {
            onRespond({ action: 'allow-once' });
            return;
        }
        if (input.toLowerCase() === 'a') {
            onRespond({
                action: 'allow-session',
                rule: request.suggestedSessionRule || `${request.toolName}:*`,
            });
            return;
        }
        if (input.toLowerCase() === 'n') {
            onRespond({ action: 'reject' });
            return;
        }
        if (input.toLowerCase() === 'f') {
            setFeedbackMode(true);
            setFeedbackEdit(EMPTY_TEXT_STATE);
        }
    }, { isActive: true });
    const headerTitle = `◈ APPROVAL · ${request.toolName}`;
    const targetText = truncateLine(request.preview.target, Math.max(12, innerWidth - headerTitle.length - 3));
    const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - targetText.length - 4);
    const showClassifierReason = request.source === 'classifier' ||
        request.source === 'circuit-breaker' ||
        request.source === 'guard';
    const maxRuleLen = Math.max(8, innerWidth - 52);
    const ruleLabel = request.suggestedSessionRule
        ? truncateLine(request.suggestedSessionRule, maxRuleLen)
        : `${request.toolName}:*`;
    return (_jsxs(Box, { flexDirection: "column", paddingX: 1, width: safeWidth, children: [_jsxs(Text, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u250C\u2500 " }), _jsx(Text, { color: THEME.accent, bold: true, children: headerTitle }), _jsx(Text, { color: THEME.inkSubtle, children: ' ' + '─'.repeat(dashes) + ' ' }), _jsx(Text, { color: style.color, bold: true, children: targetText }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2500\u2510" })] }), request.preview.detail || request.preview.diffStats ? (_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: THEME.inkSecondary, children: truncateLine(request.preview.detail ?? 'Action review', innerWidth - 16) })] }), _jsxs(Box, { gap: 1, children: [request.preview.diffStats ? (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.ok, children: `+${request.preview.diffStats.added}` }), _jsx(Text, { color: THEME.err, children: `-${request.preview.diffStats.removed}` })] })) : null, _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] })] })) : null, showClassifierReason ? (_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: THEME.warn, children: truncateLine(`⚠ ${request.reason}`, innerWidth) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] })) : null, request.preview.diffPreview?.slice(0, 6).map((line, i) => {
                const lineColor = line.startsWith('+')
                    ? THEME.ok
                    : line.startsWith('-')
                        ? THEME.err
                        : THEME.inkSecondary;
                return (_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: lineColor, children: truncateLine(line, innerWidth) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }, `diff-${i}`));
            }), _jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), feedbackMode ? (_jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "Feedback \u203A " }), _jsx(Text, { color: THEME.inkPrimary, children: truncateLine(feedbackEdit.value, Math.max(10, innerWidth - 28)) }), _jsx(Text, { inverse: true, color: THEME.accent, children: ' ' }), _jsx(Text, { color: THEME.inkMuted, children: " (Enter: send \u00B7 Esc: back)" })] })) : (_jsx(Text, { color: THEME.inkSecondary, children: truncateLine(`[y] Allow · [a] Always (${ruleLabel}) · [n] No · [f] Note · [Esc] Abort`, innerWidth) }))] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), _jsx(Text, { color: THEME.inkSubtle, children: '└' + '─'.repeat(Math.max(2, panelWidth - 2)) + '┘' })] }));
};
