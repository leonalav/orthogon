import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { fetchProviderModels, normalizeOpenAIBaseUrl } from '../../core/models.js';
import { BUILTIN_PROVIDERS, detectEnvApiKey, getProviderEmblem, getProviderPreset, makeCustomProviderId, makeCustomProviderName, } from '../../core/providers.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { Spinner } from '../components/Spinner.js';
import { applyTextKey, EMPTY_TEXT_STATE } from '../components/textEdit.js';
import { useTerminalPaste } from '../terminalInput.js';
import { THEME } from '../theme.js';
function insertPastedSingleLine(state, pasted) {
    const text = pasted.replace(/[\r\n]+/g, '').trim();
    if (!text)
        return state;
    return {
        value: state.value.slice(0, state.cursor) + text + state.value.slice(state.cursor),
        cursor: state.cursor + text.length,
    };
}
function renderEditableField(edit, maxWidth, options = {}) {
    const { masked = false, placeholder = '' } = options;
    const displayRaw = masked ? '•'.repeat(edit.value.length) : edit.value;
    if (displayRaw.length === 0) {
        return (_jsxs(Box, { children: [_jsx(Text, { inverse: true, color: THEME.accent, children: ' ' }), _jsx(Text, { color: THEME.inkMuted, children: placeholder.slice(0, Math.max(8, maxWidth - 1)) })] }));
    }
    const visibleStart = displayRaw.length > maxWidth ? displayRaw.length - maxWidth : 0;
    const visible = displayRaw.slice(visibleStart);
    const relCursor = Math.max(0, Math.min(visible.length, edit.cursor - visibleStart));
    const before = visible.slice(0, relCursor);
    const at = visible[relCursor] ?? ' ';
    const after = visible.slice(relCursor + 1);
    return (_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkPrimary, children: before }), _jsx(Text, { inverse: true, color: THEME.accent, children: at }), _jsx(Text, { color: THEME.inkPrimary, children: after })] }));
}
export const ConfigureScreen = ({ config, termCols, termRows, onSaveProvider, onCancel, }) => {
    const [step, setStep] = useState('provider');
    const [providerCursor, setProviderCursor] = useState(0);
    const [selectedKind, setSelectedKind] = useState('openai');
    const [providerId, setProviderId] = useState('openai');
    const [providerName, setProviderName] = useState('OpenAI');
    const [isNewCustom, setIsNewCustom] = useState(false);
    const [urlEdit, setUrlEdit] = useState(EMPTY_TEXT_STATE);
    const [keyEdit, setKeyEdit] = useState(EMPTY_TEXT_STATE);
    const [showKey, setShowKey] = useState(false);
    const [envHint, setEnvHint] = useState(null);
    const [formError, setFormError] = useState(null);
    const [fetchNonce, setFetchNonce] = useState(0);
    const [fetchError, setFetchError] = useState(null);
    const [availableModels, setAvailableModels] = useState([]);
    const [selectedIds, setSelectedIds] = useState(new Set());
    const [manualEdit, setManualEdit] = useState(EMPTY_TEXT_STATE);
    const [modelCursor, setModelCursor] = useState(0);
    const [filterEdit, setFilterEdit] = useState(EMPTY_TEXT_STATE);
    const [isFiltering, setIsFiltering] = useState(false);
    const providerChoices = useMemo(() => {
        const savedCustom = config.providers
            .filter((p) => p.kind === 'custom')
            .map((p) => ({
            id: p.id,
            kind: 'custom',
            name: p.name,
            description: p.baseUrl,
            baseUrl: p.baseUrl,
            isNewCustom: false,
            existing: p,
        }));
        const builtins = BUILTIN_PROVIDERS.map((preset) => {
            if (preset.kind === 'custom') {
                return {
                    id: 'custom:new',
                    kind: 'custom',
                    name: 'Custom (Add OpenAI-compatible URL)',
                    description: preset.description,
                    baseUrl: '',
                    isNewCustom: true,
                };
            }
            const existing = config.providers.find((p) => p.id === preset.kind);
            return {
                id: preset.kind,
                kind: preset.kind,
                name: preset.name,
                description: preset.description,
                baseUrl: existing?.baseUrl || preset.baseUrl,
                isNewCustom: false,
                existing,
            };
        });
        const insertAt = Math.max(0, builtins.length - 1);
        return [...builtins.slice(0, insertAt), ...savedCustom, builtins[insertAt]];
    }, [config.providers]);
    const filteredModels = useMemo(() => {
        const q = filterEdit.value.trim().toLowerCase();
        if (!q)
            return availableModels;
        return availableModels.filter((m) => m.id.toLowerCase().includes(q) ||
            (m.label ? m.label.toLowerCase().includes(q) : false));
    }, [availableModels, filterEdit.value]);
    useEffect(() => {
        if (modelCursor >= filteredModels.length) {
            setModelCursor(Math.max(0, filteredModels.length - 1));
        }
    }, [filteredModels.length, modelCursor]);
    useEffect(() => {
        if (step !== 'loading-models')
            return;
        let cancelled = false;
        setFetchError(null);
        const effectiveUrl = selectedKind === 'custom'
            ? normalizeOpenAIBaseUrl(urlEdit.value)
            : urlEdit.value.trim();
        fetchProviderModels({
            kind: selectedKind,
            baseUrl: effectiveUrl,
            apiKey: keyEdit.value.trim(),
        })
            .then((models) => {
            if (cancelled)
                return;
            if (models.length === 0) {
                setFetchError('Endpoint responded successfully, but returned 0 models.');
                return;
            }
            setAvailableModels(models);
            setFilterEdit(EMPTY_TEXT_STATE);
            setIsFiltering(false);
            setModelCursor(0);
            setStep('select-models');
        })
            .catch((err) => {
            if (cancelled)
                return;
            setFetchError(err instanceof Error ? err.message : String(err));
        });
        return () => {
            cancelled = true;
        };
    }, [step, fetchNonce, selectedKind, urlEdit.value, keyEdit.value]);
    const beginProvider = (choice) => {
        setFormError(null);
        setFetchError(null);
        setShowKey(false);
        setSelectedKind(choice.kind);
        setIsNewCustom(choice.isNewCustom);
        const existing = choice.existing;
        setSelectedIds(new Set(existing?.selectedModels ?? []));
        if (choice.isNewCustom) {
            setProviderId('');
            setProviderName('Custom (OpenAI-compatible)');
            setUrlEdit(EMPTY_TEXT_STATE);
            setKeyEdit(EMPTY_TEXT_STATE);
            setEnvHint(null);
            setStep('url');
            return;
        }
        setProviderId(choice.id);
        setProviderName(choice.name);
        setUrlEdit({ value: choice.baseUrl, cursor: choice.baseUrl.length });
        if (existing?.apiKey) {
            setKeyEdit({ value: existing.apiKey, cursor: existing.apiKey.length });
            setEnvHint('loaded from saved config');
        }
        else {
            const detected = detectEnvApiKey(choice.kind);
            if (detected) {
                setKeyEdit({ value: detected.key, cursor: detected.key.length });
                setEnvHint(`detected from $${detected.envName}`);
            }
            else {
                setKeyEdit(EMPTY_TEXT_STATE);
                setEnvHint(null);
            }
        }
        setStep(choice.kind === 'custom' ? 'url' : 'apikey');
    };
    const commitSelectedModels = (modelsToSave) => {
        const normalizedUrl = selectedKind === 'custom'
            ? normalizeOpenAIBaseUrl(urlEdit.value)
            : urlEdit.value.trim();
        const finalId = selectedKind === 'custom'
            ? providerId || makeCustomProviderId(normalizedUrl)
            : providerId;
        const finalName = selectedKind === 'custom'
            ? providerName && !isNewCustom
                ? providerName
                : makeCustomProviderName(normalizedUrl)
            : providerName;
        const modelMetadata = {};
        for (const modelId of modelsToSave) {
            const found = availableModels.find((m) => m.id === modelId);
            if (!found)
                continue;
            if (found.contextWindow || found.pricing) {
                modelMetadata[modelId] = {
                    ...(found.contextWindow ? { contextWindow: found.contextWindow } : {}),
                    ...(found.pricing
                        ? {
                            inputPerMtok: found.pricing.inputPerMtok,
                            outputPerMtok: found.pricing.outputPerMtok,
                            ...(found.pricing.cacheReadPerMtok !== undefined
                                ? { cacheReadPerMtok: found.pricing.cacheReadPerMtok }
                                : {}),
                            ...(found.pricing.cacheWritePerMtok !== undefined
                                ? { cacheWritePerMtok: found.pricing.cacheWritePerMtok }
                                : {}),
                        }
                        : {}),
                };
            }
        }
        onSaveProvider({
            id: finalId,
            kind: selectedKind,
            name: finalName,
            baseUrl: normalizedUrl,
            apiKey: keyEdit.value.trim(),
            selectedModels: modelsToSave,
            ...(Object.keys(modelMetadata).length > 0 ? { modelMetadata } : {}),
        });
    };
    const handlePaste = useCallback((text) => {
        if (step === 'url') {
            setFormError(null);
            setUrlEdit((prev) => insertPastedSingleLine(prev, text));
            return;
        }
        if (step === 'apikey') {
            setFormError(null);
            setKeyEdit((prev) => insertPastedSingleLine(prev, text));
        }
    }, [step]);
    useTerminalPaste(handlePaste, step === 'url' || step === 'apikey');
    useInput((input, key) => {
        if (step === 'provider') {
            if (key.escape) {
                onCancel();
                return;
            }
            if (key.upArrow) {
                setProviderCursor((c) => Math.max(0, c - 1));
                return;
            }
            if (key.downArrow) {
                setProviderCursor((c) => Math.min(providerChoices.length - 1, c + 1));
                return;
            }
            if (key.return) {
                const choice = providerChoices[providerCursor];
                if (choice)
                    beginProvider(choice);
                return;
            }
            return;
        }
        if (step === 'url') {
            if (key.escape) {
                setFormError(null);
                setStep('provider');
                return;
            }
            if (key.return) {
                const normalized = normalizeOpenAIBaseUrl(urlEdit.value);
                if (!normalized) {
                    setFormError('Please enter an OpenAI-compatible base URL.');
                    return;
                }
                setFormError(null);
                setUrlEdit({ value: normalized, cursor: normalized.length });
                if (isNewCustom) {
                    setProviderId(makeCustomProviderId(normalized));
                    setProviderName(makeCustomProviderName(normalized));
                }
                setStep('apikey');
                return;
            }
            const next = applyTextKey(urlEdit, input, key);
            if (next !== null) {
                setFormError(null);
                setUrlEdit(next);
            }
            return;
        }
        if (step === 'apikey') {
            if (key.escape) {
                setFormError(null);
                setStep(selectedKind === 'custom' ? 'url' : 'provider');
                return;
            }
            if (key.tab) {
                setShowKey((s) => !s);
                return;
            }
            if (key.return) {
                const preset = getProviderPreset(selectedKind);
                if (preset.requiresApiKey && !keyEdit.value.trim()) {
                    setFormError(`API key is required for ${preset.name}.`);
                    return;
                }
                setFormError(null);
                setFetchNonce((n) => n + 1);
                setStep('loading-models');
                return;
            }
            const next = applyTextKey(keyEdit, input, key);
            if (next !== null) {
                setFormError(null);
                setKeyEdit(next);
            }
            return;
        }
        if (step === 'loading-models') {
            if (key.escape) {
                setFetchError(null);
                setStep('apikey');
                return;
            }
            if (fetchError && input.toLowerCase() === 'r') {
                setFetchError(null);
                setFetchNonce((n) => n + 1);
                return;
            }
            if (fetchError && input.toLowerCase() === 'm') {
                const existingList = Array.from(selectedIds).join(', ');
                setManualEdit({ value: existingList, cursor: existingList.length });
                setFormError(null);
                setStep('manual-models');
                return;
            }
            return;
        }
        if (step === 'manual-models') {
            if (key.escape) {
                setFormError(null);
                setStep('apikey');
                return;
            }
            if (key.return) {
                const ids = manualEdit.value
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                if (ids.length === 0) {
                    setFormError('Enter at least one model ID (comma-separated).');
                    return;
                }
                commitSelectedModels(ids);
                return;
            }
            const next = applyTextKey(manualEdit, input, key);
            if (next !== null) {
                setFormError(null);
                setManualEdit(next);
            }
            return;
        }
        if (step === 'select-models') {
            if (isFiltering) {
                if (key.escape || key.return) {
                    setIsFiltering(false);
                    return;
                }
                const next = applyTextKey(filterEdit, input, key);
                if (next !== null) {
                    setFilterEdit(next);
                    setModelCursor(0);
                }
                return;
            }
            if (key.escape) {
                setStep('apikey');
                return;
            }
            if (input === '/') {
                setIsFiltering(true);
                return;
            }
            if (key.upArrow) {
                setModelCursor((c) => Math.max(0, c - 1));
                return;
            }
            if (key.downArrow) {
                setModelCursor((c) => Math.min(filteredModels.length - 1, c + 1));
                return;
            }
            if (input === ' ') {
                const item = filteredModels[modelCursor];
                if (!item)
                    return;
                setSelectedIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(item.id)) {
                        next.delete(item.id);
                    }
                    else {
                        next.add(item.id);
                    }
                    return next;
                });
                return;
            }
            if (input.toLowerCase() === 'a') {
                setSelectedIds((prev) => {
                    const next = new Set(prev);
                    const allVisibleSelected = filteredModels.length > 0 &&
                        filteredModels.every((m) => next.has(m.id));
                    if (allVisibleSelected) {
                        for (const m of filteredModels)
                            next.delete(m.id);
                    }
                    else {
                        for (const m of filteredModels)
                            next.add(m.id);
                    }
                    return next;
                });
                return;
            }
            if (key.return) {
                const ordered = availableModels
                    .filter((m) => selectedIds.has(m.id))
                    .map((m) => m.id);
                for (const extra of selectedIds) {
                    if (!ordered.includes(extra))
                        ordered.push(extra);
                }
                commitSelectedModels(ordered);
                return;
            }
        }
    }, { isActive: true });
    const safeCols = Math.max(40, termCols);
    const rule = '─'.repeat(safeCols);
    const inputMaxW = Math.max(16, safeCols - 12);
    const breadcrumb = step === 'provider'
        ? 'configure · provider'
        : step === 'url'
            ? 'configure · endpoint url'
            : step === 'apikey'
                ? `configure · ${providerName} · api key`
                : step === 'loading-models'
                    ? `configure · ${providerName} · loading`
                    : step === 'manual-models'
                        ? `configure · ${providerName} · manual`
                        : `configure · ${providerName} · select models`;
    const listWindow = Math.max(5, termRows - 14);
    const halfWin = Math.floor(listWindow / 2);
    const winStart = Math.max(0, Math.min(Math.max(0, filteredModels.length - listWindow), modelCursor - halfWin));
    const visibleModels = filteredModels.slice(winStart, winStart + listWindow);
    return (_jsxs(Box, { flexDirection: "column", width: safeCols, height: Math.max(10, termRows - 1), children: [_jsx(HeaderBar, { rightLabel: breadcrumb, width: safeCols }), _jsxs(Box, { flexGrow: 1, flexDirection: "column", paddingX: 2, paddingY: 1, gap: 1, children: [step === 'provider' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Select a Model Provider" }), _jsx(Text, { color: THEME.inkSecondary, children: "Configure built-in providers or add a custom OpenAI-compatible endpoint." })] }), _jsx(Box, { flexDirection: "column", children: providerChoices.map((choice, idx) => {
                                    const focused = idx === providerCursor;
                                    const emblem = getProviderEmblem(choice.kind);
                                    const count = choice.existing?.selectedModels.length ?? 0;
                                    const badge = count > 0
                                        ? `✓ ${count} model${count === 1 ? '' : 's'}`
                                        : choice.existing
                                            ? 'configured'
                                            : '';
                                    return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: emblem.color, children: emblem.icon }), _jsx(Text, { color: focused ? THEME.accent : THEME.inkPrimary, bold: focused, children: choice.name }), _jsxs(Text, { color: THEME.inkMuted, children: ["\u2014 ", choice.description] })] }), badge ? _jsx(Text, { color: THEME.ok, children: badge }) : null] }, choice.id));
                                }) })] })), step === 'url' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Custom OpenAI-Compatible Endpoint URL" }), _jsx(Text, { color: THEME.inkSecondary, children: "e.g. https://api.groq.com/openai/v1 or http://localhost:11434/v1" })] }), _jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "\u258E URL \u203A " }), renderEditableField(urlEdit, inputMaxW, {
                                        placeholder: 'https://api.example.com/v1',
                                    })] }), formError ? _jsx(Text, { color: THEME.err, children: formError }) : null] })), step === 'apikey' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "API Key for" }), _jsx(Text, { color: getProviderEmblem(selectedKind).color, children: getProviderEmblem(selectedKind).icon }), _jsx(Text, { color: THEME.inkPrimary, bold: true, children: providerName })] }), _jsxs(Text, { color: THEME.inkSecondary, children: ["Endpoint: ", selectedKind === 'custom' ? normalizeOpenAIBaseUrl(urlEdit.value) : urlEdit.value] }), selectedKind === 'custom' ? (_jsx(Text, { color: THEME.inkMuted, children: "Optional for local endpoints (Ollama/LM Studio) \u2014 press Enter to skip." })) : null, envHint ? _jsxs(Text, { color: THEME.ok, children: ["Note: ", envHint] }) : null] }), _jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "\u258E Key \u203A " }), renderEditableField(keyEdit, inputMaxW, {
                                        masked: !showKey,
                                        placeholder: selectedKind === 'custom' ? 'optional bearer token' : 'paste API key',
                                    })] }), formError ? _jsx(Text, { color: THEME.err, children: formError }) : null] })), step === 'loading-models' && (_jsx(Box, { flexDirection: "column", gap: 1, children: !fetchError ? (_jsxs(Box, { gap: 1, children: [_jsx(Spinner, {}), _jsxs(Text, { color: THEME.inkPrimary, children: ["Fetching models from", ' ', selectedKind === 'custom'
                                            ? normalizeOpenAIBaseUrl(urlEdit.value)
                                            : urlEdit.value, "..."] })] })) : (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsx(Text, { color: THEME.err, bold: true, children: "Failed to load models" }), _jsx(Text, { color: THEME.inkSecondary, children: fetchError }), _jsx(Text, { color: THEME.inkMuted, children: "Press r to retry, m to enter model IDs manually, or Esc to edit URL/key." })] })) })), step === 'manual-models' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsxs(Text, { color: THEME.inkPrimary, bold: true, children: ["Manual Model IDs (", providerName, ")"] }), _jsx(Text, { color: THEME.inkSecondary, children: "Enter comma-separated model IDs (e.g. gpt-4o, llama3.2, qwen2.5-coder)." })] }), _jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "\u258E IDs \u203A " }), renderEditableField(manualEdit, inputMaxW, {
                                        placeholder: 'model-a, model-b',
                                    })] }), formError ? _jsx(Text, { color: THEME.err, children: formError }) : null] })), step === 'select-models' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: getProviderEmblem(selectedKind).color, children: getProviderEmblem(selectedKind).icon }), _jsxs(Text, { color: THEME.inkPrimary, bold: true, children: ["Select Models (", providerName, ")"] }), _jsxs(Text, { color: THEME.accent, children: ["selected: ", selectedIds.size, " of ", availableModels.length] })] }), isFiltering ? (_jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "filter \u203A " }), renderEditableField(filterEdit, 24, { placeholder: 'type to filter' })] })) : filterEdit.value ? (_jsxs(Text, { color: THEME.inkSecondary, children: ["filter: \"", filterEdit.value, "\""] })) : (_jsx(Text, { color: THEME.inkMuted, children: "/ to filter" }))] }), _jsxs(Box, { flexDirection: "column", children: [winStart > 0 ? (_jsxs(Text, { color: THEME.inkMuted, children: ["  \u25B2 ", winStart, " more above"] })) : null, visibleModels.length === 0 ? (_jsx(Text, { color: THEME.inkMuted, children: "  No models match the current filter." })) : (visibleModels.map((model, idx) => {
                                        const absoluteIdx = winStart + idx;
                                        const focused = absoluteIdx === modelCursor;
                                        const checked = selectedIds.has(model.id);
                                        return (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: checked ? THEME.ok : THEME.inkMuted, children: checked ? '[✓]' : '[ ]' }), _jsx(Text, { color: focused ? THEME.accent : THEME.inkPrimary, bold: focused, children: model.id }), model.label && model.label !== model.id ? (_jsxs(Text, { color: THEME.inkMuted, children: ["(", model.label, ")"] })) : null] }, model.id));
                                    })), winStart + visibleModels.length < filteredModels.length ? (_jsxs(Text, { color: THEME.inkMuted, children: ['  ▼ ', filteredModels.length - (winStart + visibleModels.length), " more below"] })) : null] })] }))] }), _jsx(Text, { color: THEME.inkSubtle, children: rule }), _jsxs(Box, { justifyContent: "space-between", width: safeCols, paddingX: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: step === 'provider'
                            ? '↑/↓: choose provider · Enter: continue · Esc: cancel'
                            : step === 'url'
                                ? 'Enter: next · Esc: back'
                                : step === 'apikey'
                                    ? 'Tab: show/hide · Enter: fetch models · Esc: back'
                                    : step === 'loading-models'
                                        ? 'r: retry · m: manual IDs · Esc: back'
                                        : step === 'manual-models'
                                            ? 'Enter: save models · Esc: back'
                                            : isFiltering
                                                ? 'Type to filter · Enter/Esc: done filtering'
                                                : 'Space: toggle · a: all · /: filter · Enter: save · Esc: back' }), _jsx(Text, { color: THEME.inkSecondary, children: "/configure" })] })] }));
};
