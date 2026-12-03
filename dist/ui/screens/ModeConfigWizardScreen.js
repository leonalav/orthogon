import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { getAllSelectedModels, parseModeModelBindingsConfig, } from '../../core/config.js';
import { getModeRolesMetadata, resolveModelAlias, } from '../../core/orchestrator/configGate.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { applyTextKey, EMPTY_TEXT_STATE } from '../components/textEdit.js';
import { THEME } from '../theme.js';
export const ModeConfigWizardScreen = ({ mode, config, hardBlockNotice = null, termCols, termRows, onSaveBindings, onOpenConfigure, onCancel, }) => {
    const roles = useMemo(() => getModeRolesMetadata(mode), [mode]);
    const allModels = useMemo(() => getAllSelectedModels(config), [config]);
    const initialBindings = useMemo(() => {
        const parsed = parseModeModelBindingsConfig(config.modes);
        return mode === 'orchestrator'
            ? { ...parsed.orchestrator.models }
            : { ...parsed.plan.models };
    }, [config.modes, mode]);
    const [draft, setDraft] = useState(initialBindings);
    const [roleCursor, setRoleCursor] = useState(0);
    const [pickingRole, setPickingRole] = useState(null);
    const [pickerCursor, setPickerCursor] = useState(0);
    const [filterEdit, setFilterEdit] = useState(EMPTY_TEXT_STATE);
    const [errorMsg, setErrorMsg] = useState(null);
    const filteredModels = useMemo(() => {
        const q = filterEdit.value.trim().toLowerCase();
        if (!q)
            return allModels;
        return allModels.filter((m) => m.modelId.toLowerCase().includes(q) ||
            m.providerName.toLowerCase().includes(q) ||
            m.key.toLowerCase().includes(q));
    }, [allModels, filterEdit.value]);
    const activeRoleMeta = pickingRole
        ? roles.find((r) => r.role === pickingRole)
        : roles[roleCursor];
    const pickerChoices = useMemo(() => {
        const list = [];
        if (activeRoleMeta && !activeRoleMeta.required) {
            list.push({ kind: 'disable' });
        }
        for (const m of filteredModels) {
            list.push({ kind: 'model', model: m });
        }
        return list;
    }, [activeRoleMeta, filteredModels]);
    useEffect(() => {
        if (pickerCursor >= pickerChoices.length) {
            setPickerCursor(Math.max(0, pickerChoices.length - 1));
        }
    }, [pickerChoices.length, pickerCursor]);
    const validateDraft = () => {
        for (const r of roles) {
            const val = draft[r.role];
            if (!val) {
                if (r.required) {
                    return `Required role "${r.label}" must be assigned before saving.`;
                }
                continue;
            }
            const res = resolveModelAlias(config, val);
            if (!res.ok) {
                return `Role "${r.label}": ${res.reason}`;
            }
        }
        return null;
    };
    useInput((input, key) => {
        if (pickingRole) {
            if (key.escape) {
                setPickingRole(null);
                setFilterEdit(EMPTY_TEXT_STATE);
                return;
            }
            if (key.upArrow) {
                setPickerCursor((c) => Math.max(0, c - 1));
                return;
            }
            if (key.downArrow) {
                setPickerCursor((c) => Math.min(Math.max(0, pickerChoices.length - 1), c + 1));
                return;
            }
            if (key.return) {
                const chosen = pickerChoices[pickerCursor];
                if (chosen) {
                    setDraft((prev) => ({
                        ...prev,
                        [pickingRole]: chosen.kind === 'disable' ? null : chosen.model.key,
                    }));
                    setErrorMsg(null);
                }
                setPickingRole(null);
                setFilterEdit(EMPTY_TEXT_STATE);
                return;
            }
            const next = applyTextKey(filterEdit, input, key);
            if (next !== null) {
                setFilterEdit(next);
                setPickerCursor(0);
            }
            return;
        }
        if (key.escape) {
            onCancel();
            return;
        }
        if (input.toLowerCase() === 'c') {
            onOpenConfigure();
            return;
        }
        if (key.upArrow) {
            setRoleCursor((c) => Math.max(0, c - 1));
            return;
        }
        if (key.downArrow) {
            setRoleCursor((c) => Math.min(roles.length - 1, c + 1));
            return;
        }
        if (key.return) {
            const target = roles[roleCursor];
            if (!target)
                return;
            setPickingRole(target.role);
            setPickerCursor(0);
            setFilterEdit(EMPTY_TEXT_STATE);
            return;
        }
        if (input.toLowerCase() === 's') {
            const err = validateDraft();
            if (err) {
                setErrorMsg(err);
                return;
            }
            onSaveBindings(mode, draft);
        }
    }, { isActive: true });
    const safeCols = Math.max(44, termCols);
    const innerWidth = Math.max(36, safeCols - 4);
    const rule = '─'.repeat(safeCols);
    return (_jsxs(Box, { flexDirection: "column", width: safeCols, height: Math.max(12, termRows - 1), children: [_jsx(HeaderBar, { leftLabel: `/${mode} config`, rightLabel: `isolated namespace · ${allModels.length} models`, width: safeCols }), _jsxs(Box, { flexGrow: 1, flexDirection: "column", paddingX: 2, paddingY: 1, gap: 1, children: [hardBlockNotice ? (_jsx(Box, { borderStyle: "round", borderColor: THEME.warn, paddingX: 1, children: _jsx(Text, { color: THEME.warn, bold: true, children: hardBlockNotice.slice(0, innerWidth - 4) }) })) : null, allModels.length === 0 ? (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsx(Text, { color: THEME.err, bold: true, children: "No models selected in /configure yet." }), _jsx(Text, { color: THEME.inkSecondary, children: "Press c to open /configure and select provider models first, or Esc to cancel." })] })) : pickingRole ? (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsx(Text, { color: THEME.accentBright, bold: true, children: `Assign model for ${activeRoleMeta?.label ?? pickingRole} (${activeRoleMeta?.tierHint ?? ''})` }), _jsx(Text, { color: THEME.inkSecondary, children: `Filter: ${filterEdit.value || '(type to fuzzy filter)'}` }), _jsx(Box, { flexDirection: "column", children: pickerChoices.slice(0, Math.max(4, termRows - 14)).map((ch, idx) => {
                                    const focused = idx === pickerCursor;
                                    const label = ch.kind === 'disable'
                                        ? '[Disable / None]'
                                        : `${ch.model.modelId} (${ch.model.providerName})`;
                                    return (_jsx(Text, { color: focused ? THEME.accent : THEME.inkPrimary, bold: focused, children: `${focused ? '›' : ' '} ${label.slice(0, innerWidth - 4)}` }, ch.kind === 'disable' ? '__disable' : ch.model.key));
                                }) })] })) : (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: `Role Model Bindings (modes.${mode}.models)` }), _jsx(Box, { flexDirection: "column", children: roles.map((r, idx) => {
                                    const focused = idx === roleCursor;
                                    const assigned = draft[r.role];
                                    const resolved = assigned ? resolveModelAlias(config, assigned) : null;
                                    const badge = r.required ? '[req]' : '[opt]';
                                    const statusColor = !assigned
                                        ? r.required
                                            ? THEME.warn
                                            : THEME.inkMuted
                                        : resolved?.ok
                                            ? THEME.ok
                                            : THEME.err;
                                    const valLabel = !assigned
                                        ? r.required
                                            ? '(unassigned)'
                                            : '(disabled)'
                                        : resolved?.ok
                                            ? resolved.binding.modelRef.modelId
                                            : `${assigned} (invalid)`;
                                    return (_jsxs(Box, { justifyContent: "space-between", width: innerWidth, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkPrimary, bold: focused, children: `${focused ? '›' : ' '} ${r.label} ${badge}` }), _jsx(Text, { color: statusColor, children: valLabel })] }, r.role));
                                }) }), activeRoleMeta ? (_jsx(Text, { color: THEME.inkSecondary, children: `${activeRoleMeta.tierHint}: ${activeRoleMeta.description}`.slice(0, innerWidth) })) : null] })), errorMsg ? _jsx(Text, { color: THEME.err, children: errorMsg }) : null] }), _jsx(Text, { color: THEME.inkSubtle, children: rule }), _jsxs(Box, { justifyContent: "space-between", width: safeCols, paddingX: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: pickingRole
                            ? '↑/↓: choose · Enter: assign · Esc: back'
                            : '↑/↓: role · Enter: pick model · s: save · c: /configure · Esc: cancel' }), _jsx(Text, { color: THEME.inkSecondary, children: `/${mode} config` })] })] }));
};
