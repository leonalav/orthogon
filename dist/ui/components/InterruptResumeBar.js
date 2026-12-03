import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { Box, Text, useInput } from 'ink';
import { THEME } from '../theme.js';
function truncateLine(text, maxLen) {
    if (maxLen <= 1)
        return '';
    const single = text.replace(/\s+/g, ' ').trim();
    if (single.length <= maxLen)
        return single;
    return single.slice(0, maxLen - 1) + '…';
}
export const InterruptResumeBar = ({ request, width, onRespond, }) => {
    const safeWidth = Math.max(44, width);
    const panelWidth = safeWidth - 2;
    const innerWidth = Math.max(24, panelWidth - 4);
    const roleLabel = request.role.toUpperCase();
    useInput((input, key) => {
        if (key.return || input.toLowerCase() === 'y') {
            onRespond(true);
            return;
        }
        if (key.escape || input.toLowerCase() === 'n') {
            onRespond(false);
        }
    }, { isActive: true });
    return (_jsxs(Box, { flexDirection: "column", width: panelWidth, borderStyle: "round", borderColor: THEME.warn, paddingX: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: innerWidth, children: [_jsx(Text, { color: THEME.warn, bold: true, children: `⚠ AGENT INTERRUPTED · ${roleLabel} (/${request.mode})` }), _jsx(Text, { color: THEME.inkMuted, children: request.phaseId ? `${request.fsmState} · ${request.phaseId}` : request.fsmState })] }), _jsx(Text, { color: THEME.err, children: truncateLine(`Agent got interrupted: ${request.error}. Resume?`, innerWidth) }), _jsxs(Box, { justifyContent: "space-between", width: innerWidth, marginTop: 1, children: [_jsx(Text, { color: THEME.ok, bold: true, children: `[Enter / y] Resume ${roleLabel}` }), _jsx(Text, { color: THEME.inkMuted, children: `Run: ${request.runId}` }), _jsx(Text, { color: THEME.err, children: "[Esc / n] Stop" })] })] }));
};
