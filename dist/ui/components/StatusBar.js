import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { Box, Text } from 'ink';
import { EFFORT_META } from '../../core/effort.js';
import { PERMISSION_TIER_META } from '../../core/permissions.js';
import { formatCostDisplay } from '../../core/usage.js';
import { THEME } from '../theme.js';
import { RainbowText } from './RainbowText.js';
export const StatusBar = ({ mode, effort, permissionTier = 'request-review', contextPercent, costUsd, hasUnknownCost = false, bgTaskCount = 0, sandboxMode = 'off', isSsh = false, width, inSession = false, ctrlCExitHint = false, }) => {
    const safeWidth = Math.max(20, width);
    const leftText = ctrlCExitHint
        ? 'Press Ctrl+C again to exit'
        : safeWidth >= 92
            ? inSession
                ? 'Tab: mode · Ctrl+O: activity · /permissions'
                : 'Tab: mode · /permissions · /workspace'
            : safeWidth >= 74
                ? inSession
                    ? 'Tab: mode · Ctrl+O · /permissions'
                    : 'Tab: mode · /permissions · /help'
                : 'Tab: mode · /help';
    const modeColor = mode === 'CODE'
        ? THEME.accent
        : mode === 'PLAN'
            ? THEME.planAccent
            : mode === 'ORCHESTRATOR'
                ? THEME.accentBright
                : THEME.askAccent;
    const ctxColor = contextPercent >= 90
        ? THEME.err
        : contextPercent >= 70
            ? THEME.warn
            : THEME.inkSecondary;
    const effortMeta = EFFORT_META[effort] ?? EFFORT_META.auto;
    const tierMeta = PERMISSION_TIER_META[permissionTier] ?? PERMISSION_TIER_META['request-review'];
    const costLabel = formatCostDisplay(costUsd, hasUnknownCost);
    return (_jsxs(Box, { justifyContent: "space-between", width: safeWidth, paddingX: 1, children: [_jsx(Text, { color: ctrlCExitHint ? THEME.warn : THEME.inkMuted, bold: ctrlCExitHint, children: leftText }), _jsxs(Box, { gap: 1, children: [_jsx(Text, { color: modeColor, children: mode.toLowerCase() }), _jsx(Text, { color: THEME.inkMuted, children: "\u00B7" }), _jsx(Text, { color: tierMeta.color, children: tierMeta.shortLabel }), _jsx(Text, { color: THEME.inkMuted, children: "\u00B7" }), effort === 'ultra' ? (_jsx(RainbowText, { text: "ultra", bold: true })) : (_jsx(Text, { color: effortMeta.color, children: effortMeta.shortLabel.toLowerCase() })), _jsx(Text, { color: THEME.inkMuted, children: "\u00B7" }), _jsxs(Text, { color: ctxColor, children: [contextPercent, "% ctx"] }), bgTaskCount > 0 ? (_jsxs(_Fragment, { children: [_jsx(Text, { color: THEME.inkMuted, children: "\u00B7" }), _jsx(Text, { color: THEME.ok, children: `${bgTaskCount} bg` })] })) : null, sandboxMode !== 'off' ? (_jsxs(_Fragment, { children: [_jsx(Text, { color: THEME.inkMuted, children: "\u00B7" }), _jsx(Text, { color: THEME.accent, children: `sbx:${sandboxMode}` })] })) : null, isSsh ? (_jsxs(_Fragment, { children: [_jsx(Text, { color: THEME.inkMuted, children: "\u00B7" }), _jsx(Text, { color: "#38BDF8", children: "ssh" })] })) : null, _jsx(Text, { color: THEME.inkMuted, children: "\u00B7" }), _jsx(Text, { color: hasUnknownCost && (!costUsd || costUsd === 0) ? THEME.inkMuted : THEME.inkSecondary, children: costLabel })] })] }));
};
