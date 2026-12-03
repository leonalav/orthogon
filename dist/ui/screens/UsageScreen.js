import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { Box, Text, useInput } from 'ink';
import { getProviderEmblem } from '../../core/providers.js';
import { computeContextPercent, formatTokenCount, } from '../../core/usage.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { THEME } from '../theme.js';
export const UsageScreen = ({ usage, resolvedPricing, modelId, providerKind, compactionCount = 0, lastCompactionSavedTokens = 0, termCols, termRows, onCompact, onOpenCost, onClose, }) => {
    useInput((input, key) => {
        if (key.escape) {
            onClose();
            return;
        }
        if (input.toLowerCase() === 'c') {
            onOpenCost();
            return;
        }
        if (input.toLowerCase() === 'k' && onCompact) {
            onCompact();
        }
    }, { isActive: true });
    const safeCols = Math.max(48, termCols);
    const rule = '─'.repeat(safeCols);
    const contextWindow = resolvedPricing.contextWindow;
    const activeTokens = usage.lastTurnActiveContextTokens;
    const pct = computeContextPercent(activeTokens, contextWindow);
    const barColor = pct >= 90 ? THEME.err : pct >= 70 ? THEME.warn : THEME.accent;
    const barWidth = Math.max(20, Math.min(48, safeCols - 28));
    const filled = Math.round((pct / 100) * barWidth);
    const empty = Math.max(0, barWidth - filled);
    const emblem = providerKind ? getProviderEmblem(providerKind) : null;
    const totalInputAll = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    const cacheHitPct = totalInputAll > 0 ? Math.round((usage.cacheReadTokens / totalInputAll) * 100) : 0;
    const grandTotal = usage.inputTokens +
        usage.cacheReadTokens +
        usage.cacheWriteTokens +
        usage.outputTokens +
        usage.reasoningTokens;
    const leftColW = Math.max(26, Math.floor((safeCols - 8) / 2));
    const rightColW = Math.max(26, safeCols - 8 - leftColW);
    const bd = usage.lastContextBreakdown;
    return (_jsxs(Box, { flexDirection: "column", width: safeCols, height: Math.max(10, termRows - 1), children: [_jsx(HeaderBar, { rightLabel: `usage · ${pct}% context`, width: safeCols }), _jsxs(Box, { flexGrow: 1, flexDirection: "column", paddingX: 2, paddingY: 1, gap: 1, overflow: "hidden", children: [_jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Context Window \u00B7" }), emblem ? _jsx(Text, { color: emblem.color, children: emblem.icon }) : null, _jsx(Text, { color: THEME.accentBright, bold: true, children: modelId ?? 'No model selected' }), _jsx(Text, { color: THEME.inkMuted, children: `(${formatTokenCount(contextWindow)})` })] }), _jsxs(Box, { gap: 2, marginTop: 0, children: [_jsxs(Box, { children: [_jsx(Text, { color: barColor, children: '━'.repeat(filled) }), _jsx(Text, { color: THEME.inkSubtle, children: '─'.repeat(empty) })] }), _jsx(Text, { color: THEME.inkPrimary, bold: true, children: `${formatTokenCount(activeTokens)} / ${formatTokenCount(contextWindow)} (${pct}%)` })] })] }), _jsxs(Box, { gap: 4, children: [_jsxs(Box, { flexDirection: "column", width: leftColW, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Active Context Breakdown" }), _jsxs(Box, { justifyContent: "space-between", width: leftColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "\u25C7 System & mode" }), _jsx(Text, { color: THEME.inkPrimary, children: formatTokenCount(bd.systemTokens) })] }), _jsxs(Box, { justifyContent: "space-between", width: leftColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "\u25C8 Mentioned @files" }), _jsx(Text, { color: THEME.inkPrimary, children: formatTokenCount(bd.fileTokens) })] }), _jsxs(Box, { justifyContent: "space-between", width: leftColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "\u258E Conversation" }), _jsx(Text, { color: THEME.inkPrimary, children: formatTokenCount(bd.conversationTokens) })] }), (bd.toolTokens ?? 0) > 0 ? (_jsxs(Box, { justifyContent: "space-between", width: leftColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "\u25B8 Tool context" }), _jsx(Text, { color: THEME.inkPrimary, children: formatTokenCount(bd.toolTokens ?? 0) })] })) : null, _jsxs(Box, { justifyContent: "space-between", width: leftColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "\u2756 Last output" }), _jsx(Text, { color: THEME.inkPrimary, children: formatTokenCount(bd.outputTokens) })] })] }), _jsxs(Box, { flexDirection: "column", width: rightColW, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: `Session Totals (${usage.turns} turn${usage.turns === 1 ? '' : 's'})` }), _jsxs(Box, { justifyContent: "space-between", width: rightColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "Input (uncached)" }), _jsx(Text, { color: THEME.inkPrimary, children: usage.inputTokens.toLocaleString() })] }), _jsxs(Box, { justifyContent: "space-between", width: rightColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "Cache Read" }), _jsx(Text, { color: usage.cacheReadTokens > 0 ? THEME.ok : THEME.inkPrimary, children: `${usage.cacheReadTokens.toLocaleString()} (${cacheHitPct}% hit)` })] }), _jsxs(Box, { justifyContent: "space-between", width: rightColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "Cache Write" }), _jsx(Text, { color: THEME.inkPrimary, children: usage.cacheWriteTokens.toLocaleString() })] }), _jsxs(Box, { justifyContent: "space-between", width: rightColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "Reasoning" }), _jsx(Text, { color: "#A5B4FC", children: usage.reasoningTokens.toLocaleString() })] }), _jsxs(Box, { justifyContent: "space-between", width: rightColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "Output" }), _jsx(Text, { color: THEME.inkPrimary, children: usage.outputTokens.toLocaleString() })] }), _jsxs(Box, { justifyContent: "space-between", width: rightColW, children: [_jsx(Text, { color: THEME.accent, bold: true, children: "Total Tokens" }), _jsx(Text, { color: THEME.accentBright, bold: true, children: grandTotal.toLocaleString() })] }), compactionCount > 0 ? (_jsxs(Box, { justifyContent: "space-between", width: rightColW, children: [_jsx(Text, { color: THEME.inkSecondary, children: "Compactions" }), _jsx(Text, { color: THEME.accent, children: `${compactionCount} (last saved ${formatTokenCount(lastCompactionSavedTokens)})` })] })) : null] })] })] }), _jsx(Text, { color: THEME.inkSubtle, children: rule }), _jsxs(Box, { justifyContent: "space-between", width: safeCols, paddingX: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: onCompact ? 'c: view /cost · k: compact now · Esc: back' : 'c: view /cost breakdown · Esc: back' }), _jsx(Text, { color: THEME.inkSecondary, children: "/usage" })] })] }));
};
