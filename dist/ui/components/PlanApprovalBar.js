import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { THEME } from '../theme.js';
import { applyTextKey, EMPTY_TEXT_STATE } from './textEdit.js';
function truncateLine(text, maxLen) {
    if (maxLen <= 1)
        return '';
    if (text.length <= maxLen)
        return text;
    return text.slice(0, maxLen - 1) + '…';
}
export const PlanApprovalBar = ({ request, width, onRespond, }) => {
    const [reviseMode, setReviseMode] = useState(false);
    const [feedbackEdit, setFeedbackEdit] = useState(EMPTY_TEXT_STATE);
    const safeWidth = Math.max(44, width);
    const panelWidth = safeWidth - 2;
    const innerWidth = Math.max(24, panelWidth - 4);
    useInput((input, key) => {
        if (reviseMode) {
            if (key.escape) {
                setReviseMode(false);
                setFeedbackEdit(EMPTY_TEXT_STATE);
                return;
            }
            if (key.return) {
                const msg = feedbackEdit.value.trim();
                if (msg) {
                    onRespond({ action: 'revise', feedback: msg });
                }
                return;
            }
            const next = applyTextKey(feedbackEdit, input, key);
            if (next !== null)
                setFeedbackEdit(next);
            return;
        }
        if (key.escape || input.toLowerCase() === 'c') {
            onRespond({ action: 'cancel' });
            return;
        }
        if (key.return || input.toLowerCase() === 'a' || input.toLowerCase() === 'y') {
            onRespond({ action: 'approve' });
            return;
        }
        if (input.toLowerCase() === 'r') {
            setReviseMode(true);
        }
    }, { isActive: true });
    return (_jsxs(Box, { flexDirection: "column", width: panelWidth, borderStyle: "round", borderColor: request.reviewerExhausted ? THEME.warn : THEME.accent, paddingX: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: innerWidth, children: [_jsx(Text, { color: THEME.accentBright, bold: true, children: `PLAN APPROVAL · /${request.mode} · Tier: ${request.plan.sizing_tier.toUpperCase()} (${request.plan.phases.length} phase${request.plan.phases.length === 1 ? '' : 's'})` }), _jsx(Text, { color: THEME.inkMuted, children: request.runId })] }), _jsx(Text, { color: THEME.inkSecondary, children: truncateLine(request.plan.rationale, innerWidth) }), request.plan.phases.slice(0, 5).map((ph) => (_jsx(Text, { color: THEME.inkPrimary, children: truncateLine(`  ${ph.phase_id}: ${ph.title} [${ph.owned_paths.slice(0, 3).join(', ') || 'scoped'}]`, innerWidth) }, ph.phase_id))), request.plan.phases.length > 5 ? (_jsx(Text, { color: THEME.inkMuted, children: `  … +${request.plan.phases.length - 5} more phases` })) : null, request.reviewerExhausted && request.reviewerDefects.length > 0 ? (_jsx(Text, { color: THEME.warn, children: truncateLine(`⚠ Reviewer unresolved: ${request.reviewerDefects[0]}`, innerWidth) })) : null, reviseMode ? (_jsxs(Box, { flexDirection: "column", marginTop: 1, children: [_jsx(Text, { color: THEME.accent, children: "Revision feedback (Enter to send, Esc to back):" }), _jsx(Text, { color: THEME.inkPrimary, children: `> ${feedbackEdit.value || ''}` })] })) : (_jsxs(Box, { justifyContent: "space-between", width: innerWidth, marginTop: 1, children: [_jsx(Text, { color: THEME.ok, bold: true, children: "[Enter / a] Approve & Execute" }), _jsx(Text, { color: THEME.warn, children: "[r] Revise Plan" }), _jsx(Text, { color: THEME.err, children: "[Esc / c] Cancel" })] }))] }));
};
