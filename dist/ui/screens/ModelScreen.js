import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { getActiveModel, getAllSelectedModels, } from '../../core/config.js';
import { getProviderEmblem } from '../../core/providers.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { THEME } from '../theme.js';
export const ModelScreen = ({ config, termCols, termRows, onSelectModel, onOpenConfigure, onCancel, }) => {
    const models = useMemo(() => getAllSelectedModels(config), [config]);
    const active = useMemo(() => getActiveModel(config), [config]);
    const initialIdx = useMemo(() => {
        if (!active)
            return 0;
        const found = models.findIndex((m) => m.key === active.key);
        return found >= 0 ? found : 0;
    }, [active, models]);
    const [cursor, setCursor] = useState(initialIdx);
    useEffect(() => {
        if (cursor >= models.length) {
            setCursor(Math.max(0, models.length - 1));
        }
    }, [cursor, models.length]);
    useInput((input, key) => {
        if (key.escape) {
            onCancel();
            return;
        }
        if (input.toLowerCase() === 'c') {
            onOpenConfigure();
            return;
        }
        if (models.length === 0) {
            if (key.return) {
                onOpenConfigure();
            }
            return;
        }
        if (key.upArrow) {
            setCursor((c) => Math.max(0, c - 1));
            return;
        }
        if (key.downArrow) {
            setCursor((c) => Math.min(models.length - 1, c + 1));
            return;
        }
        if (key.return) {
            const chosen = models[cursor];
            if (chosen) {
                onSelectModel(chosen);
            }
        }
    }, { isActive: true });
    const safeCols = Math.max(40, termCols);
    const rule = '─'.repeat(safeCols);
    const listWindow = Math.max(5, termRows - 11);
    const halfWin = Math.floor(listWindow / 2);
    const winStart = Math.max(0, Math.min(Math.max(0, models.length - listWindow), cursor - halfWin));
    const visible = models.slice(winStart, winStart + listWindow);
    return (_jsxs(Box, { flexDirection: "column", width: safeCols, height: Math.max(10, termRows - 1), children: [_jsx(HeaderBar, { rightLabel: `models · ${models.length} selected`, width: safeCols }), _jsx(Box, { flexGrow: 1, flexDirection: "column", paddingX: 2, paddingY: 1, gap: 1, children: models.length === 0 ? (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "No models configured yet" }), _jsx(Text, { color: THEME.inkSecondary, children: "Run /configure to add a provider and multi-select models for this list." }), _jsx(Text, { color: THEME.accent, children: "Press Enter or c to open /configure, or Esc to return." })] })) : (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Switch Active Model" }), _jsxs(Text, { color: THEME.inkSecondary, children: ["Showing the ", models.length, " model", models.length === 1 ? '' : 's', " selected in /configure."] })] }), _jsxs(Box, { flexDirection: "column", children: [winStart > 0 ? (_jsxs(Text, { color: THEME.inkMuted, children: ["  \u25B2 ", winStart, " more above"] })) : null, visible.map((model, idx) => {
                                    const absIdx = winStart + idx;
                                    const focused = absIdx === cursor;
                                    const isActive = active?.key === model.key;
                                    const providerCfg = config.providers.find((p) => p.id === model.providerId);
                                    const emblem = getProviderEmblem(providerCfg?.kind ?? 'custom');
                                    return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: isActive ? THEME.ok : THEME.inkMuted, children: isActive ? '●' : '○' }), _jsx(Text, { color: focused ? THEME.accent : THEME.inkPrimary, bold: focused || isActive, children: model.modelId })] }), _jsxs(Box, { gap: 1, children: [_jsx(Text, { color: emblem.color, children: emblem.icon }), _jsx(Text, { color: THEME.inkMuted, children: model.providerName })] })] }, model.key));
                                }), winStart + visible.length < models.length ? (_jsxs(Text, { color: THEME.inkMuted, children: ['  ▼ ', models.length - (winStart + visible.length), " more below"] })) : null] })] })) }), _jsx(Text, { color: THEME.inkSubtle, children: rule }), _jsxs(Box, { justifyContent: "space-between", width: safeCols, paddingX: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: models.length === 0
                            ? 'Enter / c: open /configure · Esc: back'
                            : '↑/↓: choose · Enter: switch model · c: /configure · Esc: cancel' }), _jsx(Text, { color: THEME.inkSecondary, children: "/model" })] })] }));
};
