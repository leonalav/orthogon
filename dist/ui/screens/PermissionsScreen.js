import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { getActiveModel, getAllSelectedModels, } from '../../core/config.js';
import { ALL_PERMISSION_TIERS, isClassifierTripped, MAX_CONSECUTIVE_DENIALS, MAX_TOTAL_DENIALS, PERMISSION_TIER_META, } from '../../core/permissions.js';
import { detectSandboxCapabilities } from '../../core/sandbox.js';
import { applyTextKey, EMPTY_TEXT_STATE } from '../components/textEdit.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { THEME } from '../theme.js';
export const PermissionsScreen = ({ config, sessionState, termCols, termRows, onSetTier, onSetSandboxMode, onSetClassifierModel, onAddRule, onRemoveRule, onResetSession, onClose, }) => {
    const models = useMemo(() => getAllSelectedModels(config), [config]);
    const activeModel = useMemo(() => getActiveModel(config), [config]);
    const currentTier = config.permissions.tier;
    const [tierCursor, setTierCursor] = useState(() => Math.max(0, ALL_PERMISSION_TIERS.indexOf(currentTier)));
    const [ruleCursor, setRuleCursor] = useState(0);
    const [addingKind, setAddingKind] = useState(null);
    const [ruleEdit, setRuleEdit] = useState(EMPTY_TEXT_STATE);
    const ruleRows = useMemo(() => [
        ...config.permissions.allowRules.map((rule) => ({ kind: 'allow', rule })),
        ...config.permissions.denyRules.map((rule) => ({ kind: 'deny', rule })),
    ], [config.permissions.allowRules, config.permissions.denyRules]);
    const classifierLabel = useMemo(() => {
        const key = config.permissions.classifierModelKey;
        if (!key) {
            return activeModel ? `Active (${activeModel.modelId})` : 'Active model (none)';
        }
        const found = models.find((m) => m.key === key);
        return found ? `${found.modelId} (${found.providerName})` : key;
    }, [activeModel, config.permissions.classifierModelKey, models]);
    useInput((input, key) => {
        if (addingKind) {
            if (key.escape) {
                setAddingKind(null);
                setRuleEdit(EMPTY_TEXT_STATE);
                return;
            }
            if (key.return) {
                const val = ruleEdit.value.trim();
                if (val) {
                    onAddRule(addingKind, val);
                }
                setAddingKind(null);
                setRuleEdit(EMPTY_TEXT_STATE);
                return;
            }
            const next = applyTextKey(ruleEdit, input, key);
            if (next !== null)
                setRuleEdit(next);
            return;
        }
        if (key.escape) {
            onClose();
            return;
        }
        if (input === '1' || input === '2' || input === '3') {
            const idx = Number.parseInt(input, 10) - 1;
            const tier = ALL_PERMISSION_TIERS[idx];
            if (tier) {
                setTierCursor(idx);
                onSetTier(tier);
            }
            return;
        }
        if (key.upArrow) {
            setTierCursor((c) => Math.max(0, c - 1));
            return;
        }
        if (key.downArrow) {
            setTierCursor((c) => Math.min(ALL_PERMISSION_TIERS.length - 1, c + 1));
            return;
        }
        if (key.return) {
            const chosen = ALL_PERMISSION_TIERS[tierCursor];
            if (chosen)
                onSetTier(chosen);
            return;
        }
        if (input.toLowerCase() === 'm') {
            if (models.length === 0)
                return;
            const curKey = config.permissions.classifierModelKey;
            if (!curKey) {
                onSetClassifierModel(models[0].key);
            }
            else {
                const idx = models.findIndex((m) => m.key === curKey);
                if (idx < 0 || idx === models.length - 1) {
                    onSetClassifierModel(null);
                }
                else {
                    onSetClassifierModel(models[idx + 1].key);
                }
            }
            return;
        }
        if (input.toLowerCase() === 'a') {
            setAddingKind('allow');
            setRuleEdit(EMPTY_TEXT_STATE);
            return;
        }
        if (input.toLowerCase() === 'd') {
            setAddingKind('deny');
            setRuleEdit(EMPTY_TEXT_STATE);
            return;
        }
        if (input === '[' && ruleRows.length > 0) {
            setRuleCursor((c) => Math.max(0, c - 1));
            return;
        }
        if (input === ']' && ruleRows.length > 0) {
            setRuleCursor((c) => Math.min(ruleRows.length - 1, c + 1));
            return;
        }
        if (input.toLowerCase() === 'x' && ruleRows.length > 0) {
            const idx = Math.min(ruleCursor, ruleRows.length - 1);
            const row = ruleRows[idx];
            if (row) {
                onRemoveRule(row.kind, row.rule);
                setRuleCursor((c) => Math.max(0, Math.min(c, ruleRows.length - 2)));
            }
            return;
        }
        if (input.toLowerCase() === 'r') {
            onResetSession();
            return;
        }
        if (input.toLowerCase() === 's' && onSetSandboxMode) {
            const order = ['off', 'auto', 'docker'];
            const cur = config.permissions.sandboxMode ?? 'off';
            const next = order[(order.indexOf(cur) + 1) % order.length];
            onSetSandboxMode(next);
        }
    }, { isActive: true });
    const safeCols = Math.max(48, termCols);
    const rule = '─'.repeat(safeCols);
    const activeMeta = PERMISSION_TIER_META[currentTier];
    const tripped = isClassifierTripped(sessionState);
    const sandboxMode = config.permissions.sandboxMode ?? 'off';
    const sandboxCaps = useMemo(() => detectSandboxCapabilities(), []);
    return (_jsxs(Box, { flexDirection: "column", width: safeCols, height: Math.max(10, termRows - 1), children: [_jsx(HeaderBar, { rightLabel: `permissions · ${activeMeta.shortLabel}`, width: safeCols }), _jsxs(Box, { flexGrow: 1, flexDirection: "column", paddingX: 2, paddingY: 1, gap: 1, overflow: "hidden", children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Autonomy Tier (1-3 or \u2191/\u2193 + Enter)" }), ALL_PERMISSION_TIERS.map((tier, idx) => {
                                const meta = PERMISSION_TIER_META[tier];
                                const isSelected = tier === currentTier;
                                const isFocused = idx === tierCursor;
                                return (_jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: isFocused ? THEME.accent : THEME.inkMuted, children: isFocused ? '▸' : ' ' }), _jsx(Text, { color: isSelected ? meta.color : THEME.inkMuted, children: isSelected ? '◉' : '○' }), _jsx(Text, { color: THEME.inkMuted, children: `${idx + 1}.` }), _jsx(Text, { color: isSelected ? meta.color : THEME.inkPrimary, bold: isSelected, children: meta.label })] }), _jsx(Box, { paddingLeft: 6, children: _jsx(Text, { color: THEME.inkSecondary, children: meta.description.slice(0, Math.max(20, safeCols - 10)) }) })] }, tier));
                            })] }), _jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Shell Sandbox:" }), _jsx(Text, { color: sandboxMode === 'off' ? THEME.inkSecondary : THEME.ok, bold: true, children: sandboxMode }), _jsx(Text, { color: THEME.inkMuted, children: `(backend: ${sandboxMode === 'docker' ? 'docker' : sandboxMode === 'auto' ? sandboxCaps.recommendedBackend : 'host'} · s: cycle)` })] }), _jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Automatic Classifier:" }), _jsx(Text, { color: THEME.accentBright, children: classifierLabel }), _jsx(Text, { color: THEME.inkMuted, children: "(m: cycle model)" })] }), _jsxs(Box, { gap: 2, children: [_jsx(Text, { color: tripped ? THEME.warn : THEME.inkSecondary, children: `Session classifier blocks: ${sessionState.denials.consecutiveDenials}/${MAX_CONSECUTIVE_DENIALS} consec · ${sessionState.denials.totalDenials}/${MAX_TOTAL_DENIALS} total${tripped ? ' [PAUSED]' : ''}` }), _jsx(Text, { color: THEME.inkMuted, children: `· session grants: ${sessionState.sessionAllowRules.length}` })] })] }), _jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Custom Rules" }), _jsx(Text, { color: THEME.inkMuted, children: "(format tool:glob \u00B7 a: add allow \u00B7 d: add deny \u00B7 [/]: select \u00B7 x: remove)" })] }), addingKind ? (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: addingKind === 'allow' ? THEME.ok : THEME.err, bold: true, children: `New ${addingKind} rule ›` }), _jsx(Text, { color: THEME.inkPrimary, children: ruleEdit.value }), _jsx(Text, { inverse: true, color: THEME.accent, children: ' ' }), _jsx(Text, { color: THEME.inkMuted, children: "(e.g. shell:npm test* \u00B7 Enter save \u00B7 Esc cancel)" })] })) : ruleRows.length === 0 ? (_jsx(Text, { color: THEME.inkMuted, children: '  No saved allow/deny rules yet. Press a or d to add one.' })) : (ruleRows.slice(0, 5).map((row, idx) => {
                                const isSel = idx === Math.min(ruleCursor, ruleRows.length - 1);
                                return (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: isSel ? THEME.accent : THEME.inkMuted, children: isSel ? '▸' : ' ' }), _jsx(Text, { color: row.kind === 'allow' ? THEME.ok : THEME.err, children: row.kind === 'allow' ? 'ALLOW' : 'DENY ' }), _jsx(Text, { color: THEME.inkPrimary, children: row.rule })] }, `${row.kind}:${row.rule}`));
                            }))] })] }), _jsx(Text, { color: THEME.inkSubtle, children: rule }), _jsxs(Box, { justifyContent: "space-between", width: safeCols, paddingX: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: "1-3: tier \u00B7 s: sandbox \u00B7 m: classifier \u00B7 a/d: rule \u00B7 r: reset \u00B7 Esc: close" }), _jsx(Text, { color: THEME.inkSecondary, children: "/permissions" })] })] }));
};
