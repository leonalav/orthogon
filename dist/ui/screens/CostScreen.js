import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { formatRelativeTime } from '../../core/sessions.js';
import { getProviderEmblem } from '../../core/providers.js';
import { formatCostValue, formatTokenCount, } from '../../core/usage.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { Spinner } from '../components/Spinner.js';
import { applyTextKey, EMPTY_TEXT_STATE } from '../components/textEdit.js';
import { THEME } from '../theme.js';
function renderInlineField(edit, maxWidth, focused, placeholder) {
    if (!focused) {
        return (_jsx(Text, { color: edit.value ? THEME.inkSecondary : THEME.inkMuted, children: edit.value || placeholder }));
    }
    if (!edit.value) {
        return (_jsxs(Box, { children: [_jsx(Text, { inverse: true, color: THEME.accent, children: ' ' }), _jsx(Text, { color: THEME.inkMuted, children: placeholder })] }));
    }
    const visStart = edit.value.length > maxWidth ? edit.value.length - maxWidth : 0;
    const vis = edit.value.slice(visStart);
    const rel = Math.max(0, Math.min(vis.length, edit.cursor - visStart));
    return (_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkPrimary, children: vis.slice(0, rel) }), _jsx(Text, { inverse: true, color: THEME.accent, children: vis[rel] ?? ' ' }), _jsx(Text, { color: THEME.inkPrimary, children: vis.slice(rel + 1) })] }));
}
export const CostScreen = ({ usage, resolvedPricing, modelId, modelKey, providerKind, termCols, termRows, onSaveOverride, onClearOverride, onRefreshPricing, onOpenUsage, onClose, }) => {
    const [editing, setEditing] = useState(false);
    const [fieldIdx, setFieldIdx] = useState(0);
    const [inEdit, setInEdit] = useState(EMPTY_TEXT_STATE);
    const [outEdit, setOutEdit] = useState(EMPTY_TEXT_STATE);
    const [cacheEdit, setCacheEdit] = useState(EMPTY_TEXT_STATE);
    const [ctxEdit, setCtxEdit] = useState(EMPTY_TEXT_STATE);
    const [refreshing, setRefreshing] = useState(false);
    const [toast, setToast] = useState(null);
    const openEditor = () => {
        const p = resolvedPricing.pricing;
        const inStr = p ? String(p.inputPerMtok) : '';
        const outStr = p ? String(p.outputPerMtok) : '';
        const cacheStr = p ? String(p.cacheReadPerMtok) : '';
        const ctxStr = String(resolvedPricing.contextWindow);
        setInEdit({ value: inStr, cursor: inStr.length });
        setOutEdit({ value: outStr, cursor: outStr.length });
        setCacheEdit({ value: cacheStr, cursor: cacheStr.length });
        setCtxEdit({ value: ctxStr, cursor: ctxStr.length });
        setFieldIdx(0);
        setToast(null);
        setEditing(true);
    };
    useInput((input, key) => {
        if (editing) {
            if (key.escape) {
                setEditing(false);
                setToast(null);
                return;
            }
            if (key.upArrow) {
                setFieldIdx((i) => Math.max(0, i - 1));
                return;
            }
            if (key.downArrow || key.tab) {
                setFieldIdx((i) => (i + 1) % 4);
                return;
            }
            if (key.return) {
                const inputPerMtok = Number.parseFloat(inEdit.value.trim());
                const outputPerMtok = Number.parseFloat(outEdit.value.trim());
                const cacheReadPerMtok = cacheEdit.value.trim()
                    ? Number.parseFloat(cacheEdit.value.trim())
                    : undefined;
                const contextWindow = ctxEdit.value.trim()
                    ? Number.parseInt(ctxEdit.value.trim(), 10)
                    : undefined;
                if (!Number.isFinite(inputPerMtok) ||
                    inputPerMtok < 0 ||
                    !Number.isFinite(outputPerMtok) ||
                    outputPerMtok < 0) {
                    setToast({ text: 'Enter valid non-negative numbers for Input & Output $/Mtok.', isError: true });
                    return;
                }
                const targetKey = modelKey || modelId || 'default';
                onSaveOverride(targetKey, {
                    inputPerMtok,
                    outputPerMtok,
                    ...(cacheReadPerMtok !== undefined && Number.isFinite(cacheReadPerMtok)
                        ? { cacheReadPerMtok }
                        : {}),
                    ...(contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
                        ? { contextWindow }
                        : {}),
                });
                setEditing(false);
                setToast({ text: `Saved custom pricing override for ${modelId ?? targetKey}.` });
                return;
            }
            const edits = [inEdit, outEdit, cacheEdit, ctxEdit];
            const setters = [setInEdit, setOutEdit, setCacheEdit, setCtxEdit];
            const next = applyTextKey(edits[fieldIdx], input, key);
            if (next !== null) {
                setToast(null);
                setters[fieldIdx](next);
            }
            return;
        }
        if (key.escape) {
            onClose();
            return;
        }
        if (input.toLowerCase() === 'u') {
            onOpenUsage();
            return;
        }
        if (input.toLowerCase() === 'p') {
            openEditor();
            return;
        }
        if (input.toLowerCase() === 'x') {
            const targetKey = modelKey || modelId;
            if (targetKey) {
                onClearOverride(targetKey);
                setToast({ text: 'Cleared manual pricing override.' });
            }
            return;
        }
        if (input.toLowerCase() === 'r' && !refreshing) {
            setRefreshing(true);
            setToast(null);
            onRefreshPricing()
                .then((res) => {
                setRefreshing(false);
                if (res.error && !res.updated) {
                    setToast({ text: `Refresh partial/failed: ${res.error}`, isError: true });
                }
                else {
                    setToast({ text: 'Refreshed live pricing from models.dev & OpenRouter.' });
                }
            })
                .catch((err) => {
                setRefreshing(false);
                setToast({
                    text: err instanceof Error ? err.message : String(err),
                    isError: true,
                });
            });
        }
    }, { isActive: true });
    const safeCols = Math.max(52, termCols);
    const rule = '─'.repeat(safeCols);
    const emblem = providerKind ? getProviderEmblem(providerKind) : null;
    const totalCostLabel = usage.hasUnknownCost && usage.totalCostUsd === 0
        ? 'n/a'
        : `${formatCostValue(usage.totalCostUsd)}${usage.hasUnknownCost ? '+' : ''}`;
    const cacheAge = resolvedPricing.cacheUpdatedAt
        ? ` (${formatRelativeTime(resolvedPricing.cacheUpdatedAt)})`
        : '';
    const sourceLabel = `${resolvedPricing.source}${cacheAge}`;
    const modelRows = Object.values(usage.byModel);
    const p = resolvedPricing.pricing;
    return (_jsxs(Box, { flexDirection: "column", width: safeCols, height: Math.max(10, termRows - 1), children: [_jsx(HeaderBar, { rightLabel: `cost · ${totalCostLabel}`, width: safeCols }), _jsxs(Box, { flexGrow: 1, flexDirection: "column", paddingX: 2, paddingY: 1, gap: 1, overflow: "hidden", children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Session Spend \u00B7" }), _jsx(Text, { color: THEME.accentBright, bold: true, children: totalCostLabel })] }), _jsxs(Box, { gap: 1, children: [refreshing ? _jsx(Spinner, {}) : null, _jsx(Text, { color: THEME.inkSecondary, children: `Source: ${sourceLabel}` })] })] }), _jsx(Box, { flexDirection: "column", children: _jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkSecondary, children: "Active:" }), emblem ? _jsx(Text, { color: emblem.color, children: emblem.icon }) : null, _jsx(Text, { color: THEME.inkPrimary, bold: true, children: modelId ?? 'None' }), _jsx(Text, { color: THEME.inkMuted, children: p
                                        ? `· In $${p.inputPerMtok}/M · Out $${p.outputPerMtok}/M · Cache $${p.cacheReadPerMtok}/M`
                                        : `· Rates unknown (p to set) · Ctx ${formatTokenCount(resolvedPricing.contextWindow)}` })] }) }), editing ? (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsx(Text, { color: THEME.accent, bold: true, children: `Custom Pricing & Context Override (${modelId ?? 'active model'})` }), _jsx(Box, { flexDirection: "column", children: [
                                    { label: 'Input $/Mtok', edit: inEdit, ph: 'e.g. 3.00' },
                                    { label: 'Output $/Mtok', edit: outEdit, ph: 'e.g. 15.00' },
                                    { label: 'Cache $/Mtok', edit: cacheEdit, ph: 'optional (defaults to Input)' },
                                    { label: 'Context Limit', edit: ctxEdit, ph: 'e.g. 200000' },
                                ].map((f, idx) => (_jsxs(Box, { children: [_jsx(Text, { color: fieldIdx === idx ? THEME.accent : THEME.inkMuted, children: fieldIdx === idx ? '▎ ' : '  ' }), _jsx(Box, { width: 16, children: _jsx(Text, { color: fieldIdx === idx ? THEME.accent : THEME.inkSecondary, children: f.label }) }), renderInlineField(f.edit, 28, fieldIdx === idx, f.ph)] }, f.label))) })] })) : (_jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsx(Box, { width: 24, children: _jsx(Text, { color: THEME.inkMuted, bold: true, children: "Model" }) }), _jsx(Box, { width: 12, children: _jsx(Text, { color: THEME.inkMuted, bold: true, children: "Input" }) }), _jsx(Box, { width: 12, children: _jsx(Text, { color: THEME.inkMuted, bold: true, children: "Cache R/W" }) }), _jsx(Box, { width: 12, children: _jsx(Text, { color: THEME.inkMuted, bold: true, children: "Output" }) }), _jsx(Box, { width: 10, children: _jsx(Text, { color: THEME.inkMuted, bold: true, children: "Total" }) })] }), _jsx(Text, { color: THEME.inkSubtle, children: '─'.repeat(safeCols - 4) }), modelRows.length === 0 ? (_jsx(Text, { color: THEME.inkMuted, children: "No model turns recorded in this session yet." })) : (modelRows.slice(0, Math.max(3, termRows - 14)).map((row) => {
                                const rEmblem = row.providerKind
                                    ? getProviderEmblem(row.providerKind)
                                    : null;
                                const nameText = row.modelId.slice(0, 20);
                                return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { width: 24, gap: 1, children: [rEmblem ? _jsx(Text, { color: rEmblem.color, children: rEmblem.icon }) : null, _jsx(Text, { color: THEME.inkPrimary, children: nameText })] }), _jsx(Box, { width: 12, children: _jsx(Text, { color: THEME.inkSecondary, children: formatTokenCount(row.inputTokens) }) }), _jsx(Box, { width: 12, children: _jsx(Text, { color: THEME.inkSecondary, children: `${formatTokenCount(row.cacheReadTokens)}/${formatTokenCount(row.cacheWriteTokens)}` }) }), _jsx(Box, { width: 12, children: _jsx(Text, { color: THEME.inkSecondary, children: formatTokenCount(row.outputTokens + row.reasoningTokens) }) }), _jsx(Box, { width: 10, children: _jsx(Text, { color: row.costUsd === null ? THEME.inkMuted : THEME.accentBright, children: formatCostValue(row.costUsd) }) })] }, `${row.providerName}::${row.modelId}`));
                            }))] })), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: toast.text })) : null] }), _jsx(Text, { color: THEME.inkSubtle, children: rule }), _jsxs(Box, { justifyContent: "space-between", width: safeCols, paddingX: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: editing
                            ? '↑/↓ or Tab: field · Enter: save override · Esc: cancel'
                            : 'p: override price · x: clear · r: refresh catalog · u: /usage · Esc: back' }), _jsx(Text, { color: THEME.inkSecondary, children: "/cost" })] })] }));
};
