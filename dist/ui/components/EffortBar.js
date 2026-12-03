import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { EFFORT_META } from '../../core/effort.js';
import { getProviderEmblem } from '../../core/providers.js';
import { THEME } from '../theme.js';
import { RainbowText } from './RainbowText.js';
function truncateText(text, maxLen) {
    if (maxLen <= 0)
        return '';
    if (text.length <= maxLen)
        return text;
    if (maxLen <= 1)
        return text.slice(0, maxLen);
    return text.slice(0, maxLen - 1) + '…';
}
export function computeSliderLayout(supportedEfforts, width) {
    const safeWidth = Math.max(44, width);
    const panelWidth = safeWidth - 2;
    const innerWidth = panelWidth - 4;
    const n = Math.max(1, supportedEfforts.length);
    const segLen = n === 1
        ? 0
        : Math.max(4, Math.min(18, Math.floor((innerWidth - 10) / (n - 1)) - 1));
    const trackLen = n + (n - 1) * segLen;
    const trackStart = Math.max(2, Math.floor((innerWidth - trackLen) / 2));
    const placements = [];
    let minAllowed = 0;
    for (let i = 0; i < n; i++) {
        const level = supportedEfforts[i];
        const text = EFFORT_META[level].shortLabel;
        const nodeCol = trackStart + i * (segLen + 1);
        const idealStart = nodeCol - Math.floor(text.length / 2);
        const clampedStart = Math.max(minAllowed, Math.min(innerWidth - text.length, idealStart));
        placements.push({ level, text, startCol: clampedStart });
        minAllowed = clampedStart + text.length + 1;
    }
    return {
        panelWidth,
        innerWidth,
        segLen,
        trackStart,
        labelPlacements: placements,
    };
}
export const EffortBar = ({ supportedEfforts, currentEffort, width, providerKind, modelLabel, onApply, onCancel, }) => {
    const initialIdx = Math.max(0, supportedEfforts.indexOf(currentEffort));
    const [idx, setIdx] = useState(initialIdx);
    useEffect(() => {
        const nextIdx = supportedEfforts.indexOf(currentEffort);
        setIdx(nextIdx >= 0 ? nextIdx : 0);
    }, [currentEffort, supportedEfforts]);
    useInput((input, key) => {
        if (key.escape) {
            onCancel();
            return;
        }
        if (key.return) {
            const chosen = supportedEfforts[idx] ?? supportedEfforts[0];
            if (chosen)
                onApply(chosen);
            return;
        }
        if (key.leftArrow || input.toLowerCase() === 'h') {
            setIdx((i) => Math.max(0, i - 1));
            return;
        }
        if (key.rightArrow || input.toLowerCase() === 'l') {
            setIdx((i) => Math.min(supportedEfforts.length - 1, i + 1));
            return;
        }
        if (/^[1-7]$/.test(input)) {
            const numIdx = Number.parseInt(input, 10) - 1;
            if (numIdx >= 0 && numIdx < supportedEfforts.length) {
                setIdx(numIdx);
            }
        }
    }, { isActive: true });
    const layout = computeSliderLayout(supportedEfforts, width);
    const activeLevel = supportedEfforts[idx] ?? supportedEfforts[0] ?? 'auto';
    const activeMeta = EFFORT_META[activeLevel];
    const emblem = providerKind ? getProviderEmblem(providerKind) : null;
    const contextTag = modelLabel
        ? truncateText(modelLabel, 24)
        : 'Default Provider';
    const tierTag = `(${supportedEfforts.length} tiers)`;
    const rightBadge = activeMeta.label;
    const headerLeftLen = 9 + (emblem ? 2 : 0) + contextTag.length + 1 + tierTag.length;
    const topDashCount = Math.max(2, layout.panelWidth - 4 - headerLeftLen - rightBadge.length - 4);
    const legend = `←/→ slide · 1-${supportedEfforts.length} jump · Enter apply · Esc cancel`;
    const clippedLegend = truncateText(legend, Math.max(12, layout.panelWidth - 7));
    const bottomDashCount = Math.max(1, layout.panelWidth - 4 - clippedLegend.length - 2);
    // Build label row segments with exact spacing
    const labelSegments = [];
    let cursorCol = 0;
    for (const p of layout.labelPlacements) {
        if (p.startCol > cursorCol) {
            labelSegments.push({
                text: ' '.repeat(p.startCol - cursorCol),
                color: THEME.inkMuted,
                bold: false,
            });
        }
        const isSel = p.level === activeLevel;
        labelSegments.push({
            text: p.text,
            color: isSel ? EFFORT_META[p.level].color : THEME.inkMuted,
            bold: isSel,
        });
        cursorCol = p.startCol + p.text.length;
    }
    if (cursorCol < layout.innerWidth) {
        labelSegments.push({
            text: ' '.repeat(layout.innerWidth - cursorCol),
            color: THEME.inkMuted,
            bold: false,
        });
    }
    const descPrefix = `${activeMeta.label}: `;
    const descBody = truncateText(activeMeta.description, Math.max(0, layout.innerWidth - descPrefix.length));
    const descPad = Math.max(0, layout.innerWidth - descPrefix.length - descBody.length);
    return (_jsxs(Box, { flexDirection: "column", width: Math.max(44, width), paddingX: 1, children: [_jsxs(Box, { width: layout.panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u250C\u2500 " }), _jsxs(Text, { color: THEME.accent, bold: true, children: ["\u25C8 EFFORT \u00B7", ' '] }), emblem ? _jsxs(Text, { color: emblem.color, children: [emblem.icon, " "] }) : null, _jsx(Text, { color: THEME.inkPrimary, bold: true, children: contextTag }), _jsx(Text, { color: THEME.inkMuted, children: ` ${tierTag}` }), _jsx(Text, { color: THEME.inkSubtle, children: ` ${'─'.repeat(topDashCount)} ` }), activeLevel === 'ultra' ? (_jsx(RainbowText, { text: rightBadge, bold: true })) : (_jsx(Text, { color: activeMeta.color, bold: true, children: rightBadge })), _jsx(Text, { color: THEME.inkSubtle, children: " \u2500\u2510" })] }), _jsxs(Box, { width: layout.panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsxs(Box, { width: layout.innerWidth, children: [_jsx(Text, { children: ' '.repeat(layout.trackStart) }), supportedEfforts.map((level, i) => {
                                const isSelected = i === idx;
                                const isFilled = i < idx;
                                const nodeGlyph = isSelected ? '◆' : isFilled ? '●' : '○';
                                const nodeColor = isSelected
                                    ? activeMeta.color
                                    : isFilled
                                        ? THEME.accent
                                        : THEME.inkMuted;
                                const segFilled = i < idx;
                                return (_jsxs(React.Fragment, { children: [_jsx(Text, { color: nodeColor, bold: isSelected, children: nodeGlyph }), i < supportedEfforts.length - 1 ? (_jsx(Text, { color: segFilled ? activeMeta.color : THEME.inkSubtle, children: (segFilled ? '━' : '─').repeat(layout.segLen) })) : null] }, level));
                            })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), _jsxs(Box, { width: layout.panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Box, { width: layout.innerWidth, children: labelSegments.map((seg, i) => seg.text === 'Ultra' ? (_jsx(RainbowText, { text: seg.text, bold: seg.bold }, i)) : (_jsx(Text, { color: seg.color, bold: seg.bold, children: seg.text }, i))) }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), _jsxs(Box, { width: layout.panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Box, { width: layout.innerWidth, children: activeLevel === 'ultra' ? (_jsxs(Box, { children: [_jsx(RainbowText, { text: "Ultra", bold: true }), _jsx(Text, { color: THEME.inkSecondary, children: `: ${descBody}${' '.repeat(descPad)}` })] })) : (_jsx(Text, { color: THEME.inkSecondary, children: `${descPrefix}${descBody}${' '.repeat(descPad)}` })) }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), _jsxs(Box, { width: layout.panelWidth, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2514\u2500 " }), _jsx(Text, { color: THEME.inkMuted, children: clippedLegend }), _jsx(Text, { color: THEME.inkSubtle, children: ` ${'─'.repeat(bottomDashCount)}┘` })] })] }));
};
