import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { Box, Text } from 'ink';
import { formatFileSize, getFileGlyph } from '../../core/files.js';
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
export const CommandPalette = ({ mode, query, selectedIndex, width, maxRows = 6, slashItems = [], fileItems = [], }) => {
    const safeWidth = Math.max(44, width);
    const panelWidth = safeWidth - 2;
    const innerWidth = panelWidth - 4; // "│ " + content + " │"
    const totalCount = mode === 'slash' ? slashItems.length : fileItems.length;
    const clampedIdx = totalCount > 0 ? Math.max(0, Math.min(totalCount - 1, selectedIndex)) : 0;
    const visibleLimit = Math.max(3, maxRows);
    const half = Math.floor(visibleLimit / 2);
    const winStart = Math.max(0, Math.min(Math.max(0, totalCount - visibleLimit), clampedIdx - half));
    const winEnd = Math.min(totalCount, winStart + visibleLimit);
    const countBadge = totalCount > 0 ? `${clampedIdx + 1} / ${totalCount}` : '0 / 0';
    const titleBadge = mode === 'slash'
        ? `❖ COMMANDS${query ? ` · /${truncateText(query, 18)}` : ''}`
        : `◈ FILES${query ? ` · @${truncateText(query, 20)}` : ''}`;
    const topDashCount = Math.max(2, panelWidth - 4 - titleBadge.length - countBadge.length - 4);
    const footerLegend = mode === 'slash'
        ? '↑/↓ navigate · Tab complete · Enter run · Esc dismiss'
        : '↑/↓ navigate · Tab/Enter mention · Esc dismiss';
    const clippedLegend = truncateText(footerLegend, Math.max(10, panelWidth - 7));
    const bottomDashCount = Math.max(1, panelWidth - 4 - clippedLegend.length - 2);
    return (_jsxs(Box, { flexDirection: "column", width: safeWidth, paddingX: 1, children: [_jsxs(Box, { width: panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u250C\u2500 " }), _jsx(Text, { color: THEME.accent, bold: true, children: titleBadge }), _jsxs(Text, { color: THEME.inkSubtle, children: [" ", '─'.repeat(topDashCount), " "] }), _jsx(Text, { color: THEME.inkSecondary, children: countBadge }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2500\u2510" })] }), winStart > 0 ? (_jsxs(Box, { width: panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Box, { width: innerWidth, children: _jsx(Text, { color: THEME.inkMuted, children: `  ▲ ${winStart} more above` }) }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] })) : null, totalCount === 0 ? (_jsxs(Box, { width: panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Box, { width: innerWidth, children: _jsx(Text, { color: THEME.inkMuted, children: mode === 'slash'
                                ? `No commands matching "/${query}"`
                                : `No workspace files matching "@${query}"` }) }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] })) : null, mode === 'slash' &&
                (() => {
                    const visibleSlash = slashItems.slice(winStart, winEnd);
                    const maxCmdWidth = visibleSlash.reduce((max, c) => Math.max(max, c.name.length + 2), 13);
                    const nameColW = Math.min(maxCmdWidth, Math.max(14, Math.floor(innerWidth * 0.34)));
                    const catColW = 8;
                    return visibleSlash.map((cmd, idx) => {
                        const absIdx = winStart + idx;
                        const focused = absIdx === clampedIdx;
                        const cmdName = truncateText(`/${cmd.name}`, nameColW - 1);
                        const aliasBadge = cmd.matchedAlias ? ` (for /${cmd.matchedAlias})` : '';
                        const argsText = cmd.argsHint ? ` ${cmd.argsHint}` : '';
                        const descMaxW = Math.max(8, innerWidth - 2 - nameColW - catColW);
                        const descFull = truncateText(`${cmd.description}${argsText}`, Math.max(6, descMaxW - aliasBadge.length));
                        return (_jsxs(Box, { width: panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsxs(Box, { width: innerWidth, overflow: "hidden", children: [_jsx(Box, { width: 2, flexShrink: 0, children: _jsx(Text, { color: focused ? THEME.accent : THEME.inkSubtle, children: focused ? '▎ ' : '  ' }) }), _jsx(Box, { width: nameColW, flexShrink: 0, overflow: "hidden", children: _jsx(Text, { color: focused ? THEME.accentBright : THEME.inkPrimary, bold: focused, wrap: "truncate", children: cmdName }) }), _jsx(Box, { width: catColW, flexShrink: 0, overflow: "hidden", children: _jsx(Text, { color: cmd.accentColor, bold: focused, wrap: "truncate", children: cmd.category }) }), _jsx(Box, { flexGrow: 1, overflow: "hidden", children: _jsxs(Text, { color: focused ? THEME.inkPrimary : THEME.inkSecondary, wrap: "truncate", children: [descFull, aliasBadge ? (_jsx(Text, { color: THEME.accent, children: aliasBadge })) : null] }) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }, cmd.name));
                    });
                })(), mode === 'file' &&
                fileItems.slice(winStart, winEnd).map((file, idx) => {
                    const absIdx = winStart + idx;
                    const focused = absIdx === clampedIdx;
                    const glyph = getFileGlyph(file.ext);
                    const sizeLabel = formatFileSize(file.sizeBytes);
                    const pathMaxW = Math.max(14, innerWidth - 6 - sizeLabel.length - 1);
                    const fullLabel = `${file.dir}${file.name}`;
                    const clippedFull = truncateText(fullLabel, pathMaxW);
                    const slashIdx = clippedFull.lastIndexOf('/');
                    const dirPart = slashIdx >= 0 ? clippedFull.slice(0, slashIdx + 1) : '';
                    const filePart = slashIdx >= 0 ? clippedFull.slice(slashIdx + 1) : clippedFull;
                    return (_jsxs(Box, { width: panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsxs(Box, { width: innerWidth, justifyContent: "space-between", children: [_jsxs(Box, { children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkSubtle, children: focused ? '▎ ' : '  ' }), _jsxs(Text, { color: glyph.color, children: [glyph.icon, " "] }), dirPart ? _jsx(Text, { color: THEME.inkMuted, children: dirPart }) : null, _jsx(Text, { color: focused ? THEME.accentBright : THEME.inkPrimary, bold: focused, children: filePart })] }), _jsx(Text, { color: THEME.inkMuted, children: sizeLabel })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }, file.relPath));
                }), winEnd < totalCount ? (_jsxs(Box, { width: panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Box, { width: innerWidth, children: _jsx(Text, { color: THEME.inkMuted, children: `  ▼ ${totalCount - winEnd} more below` }) }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] })) : null, _jsxs(Box, { width: panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2514\u2500 " }), _jsx(Text, { color: THEME.inkMuted, children: clippedLegend }), _jsxs(Text, { color: THEME.inkSubtle, children: [" ", '─'.repeat(bottomDashCount), "\u2518"] })] })] }));
};
