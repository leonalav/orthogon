import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { Box, Text } from 'ink';
import { THEME } from '../theme.js';
export const HeaderBar = ({ leftLabel = 'ORTHOGONALIS', rightLabel, width, }) => {
    const safeWidth = Math.max(20, width);
    const rule = '─'.repeat(safeWidth);
    return (_jsxs(Box, { flexDirection: "column", width: safeWidth, children: [_jsxs(Box, { justifyContent: "space-between", width: safeWidth, paddingX: 1, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "\u2756" }), _jsx(Text, { color: THEME.inkPrimary, bold: true, children: leftLabel })] }), _jsx(Text, { color: THEME.inkSecondary, children: rightLabel })] }), _jsx(Text, { color: THEME.inkSubtle, children: rule })] }));
};
