import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type {
  ConfiguredProvider,
  ModelPricingOverride,
  OrthogonalisConfig,
} from '../../core/config.js';
import { fetchProviderModels, normalizeOpenAIBaseUrl, type RemoteModel } from '../../core/models.js';
import {
  BUILTIN_PROVIDERS,
  detectEnvApiKey,
  getProviderEmblem,
  getProviderPreset,
  makeCustomProviderId,
  makeCustomProviderName,
  type ProviderKind,
} from '../../core/providers.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { Spinner } from '../components/Spinner.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from '../components/textEdit.js';
import { useTerminalPaste } from '../terminalInput.js';
import { THEME } from '../theme.js';

export interface ConfigureScreenProps {
  config: OrthogonalisConfig;
  termCols: number;
  termRows: number;
  onSaveProvider: (provider: ConfiguredProvider) => void;
  onCancel: () => void;
}

type WizardStep =
  | 'provider'
  | 'url'
  | 'apikey'
  | 'loading-models'
  | 'manual-models'
  | 'select-models';

interface ProviderChoice {
  id: string;
  kind: ProviderKind;
  name: string;
  description: string;
  baseUrl: string;
  isNewCustom: boolean;
  existing?: ConfiguredProvider;
}

function insertPastedSingleLine(state: TextEditState, pasted: string): TextEditState {
  const text = pasted.replace(/[\r\n]+/g, '').trim();
  if (!text) return state;
  return {
    value: state.value.slice(0, state.cursor) + text + state.value.slice(state.cursor),
    cursor: state.cursor + text.length,
  };
}

function renderEditableField(
  edit: TextEditState,
  maxWidth: number,
  options: { masked?: boolean; placeholder?: string } = {},
): React.ReactNode {
  const { masked = false, placeholder = '' } = options;
  const displayRaw = masked ? '•'.repeat(edit.value.length) : edit.value;

  if (displayRaw.length === 0) {
    return (
      <Box>
        <Text inverse color={THEME.accent}>
          {' '}
        </Text>
        <Text color={THEME.inkMuted}>{placeholder.slice(0, Math.max(8, maxWidth - 1))}</Text>
      </Box>
    );
  }

  const visibleStart =
    displayRaw.length > maxWidth ? displayRaw.length - maxWidth : 0;
  const visible = displayRaw.slice(visibleStart);
  const relCursor = Math.max(0, Math.min(visible.length, edit.cursor - visibleStart));
  const before = visible.slice(0, relCursor);
  const at = visible[relCursor] ?? ' ';
  const after = visible.slice(relCursor + 1);

  return (
    <Box>
      <Text color={THEME.inkPrimary}>{before}</Text>
      <Text inverse color={THEME.accent}>
        {at}
      </Text>
      <Text color={THEME.inkPrimary}>{after}</Text>
    </Box>
  );
}

export const ConfigureScreen: React.FC<ConfigureScreenProps> = ({
  config,
  termCols,
  termRows,
  onSaveProvider,
  onCancel,
}) => {
  const [step, setStep] = useState<WizardStep>('provider');
  const [providerCursor, setProviderCursor] = useState(0);

  const [selectedKind, setSelectedKind] = useState<ProviderKind>('openai');
  const [providerId, setProviderId] = useState<string>('openai');
  const [providerName, setProviderName] = useState<string>('OpenAI');
  const [isNewCustom, setIsNewCustom] = useState(false);

  const [urlEdit, setUrlEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [keyEdit, setKeyEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [showKey, setShowKey] = useState(false);
  const [envHint, setEnvHint] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [fetchNonce, setFetchNonce] = useState(0);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [availableModels, setAvailableModels] = useState<RemoteModel[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const [manualEdit, setManualEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);

  const [modelCursor, setModelCursor] = useState(0);
  const [filterEdit, setFilterEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [isFiltering, setIsFiltering] = useState(false);

  const providerChoices = useMemo<ProviderChoice[]>(() => {
    const savedCustom = config.providers
      .filter((p) => p.kind === 'custom')
      .map<ProviderChoice>((p) => ({
        id: p.id,
        kind: 'custom',
        name: p.name,
        description: p.baseUrl,
        baseUrl: p.baseUrl,
        isNewCustom: false,
        existing: p,
      }));

    const builtins = BUILTIN_PROVIDERS.map<ProviderChoice>((preset) => {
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
    if (!q) return availableModels;
    return availableModels.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.label ? m.label.toLowerCase().includes(q) : false),
    );
  }, [availableModels, filterEdit.value]);

  useEffect(() => {
    if (modelCursor >= filteredModels.length) {
      setModelCursor(Math.max(0, filteredModels.length - 1));
    }
  }, [filteredModels.length, modelCursor]);

  useEffect(() => {
    if (step !== 'loading-models') return;

    let cancelled = false;
    setFetchError(null);

    const effectiveUrl =
      selectedKind === 'custom'
        ? normalizeOpenAIBaseUrl(urlEdit.value)
        : urlEdit.value.trim();

    fetchProviderModels({
      kind: selectedKind,
      baseUrl: effectiveUrl,
      apiKey: keyEdit.value.trim(),
    })
      .then((models) => {
        if (cancelled) return;
        if (models.length === 0) {
          setFetchError(
            'Endpoint responded successfully, but returned 0 models.',
          );
          return;
        }
        setAvailableModels(models);
        setFilterEdit(EMPTY_TEXT_STATE);
        setIsFiltering(false);
        setModelCursor(0);
        setStep('select-models');
      })
      .catch((err) => {
        if (cancelled) return;
        setFetchError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
    };
  }, [step, fetchNonce, selectedKind, urlEdit.value, keyEdit.value]);

  const beginProvider = (choice: ProviderChoice) => {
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
    } else {
      const detected = detectEnvApiKey(choice.kind);
      if (detected) {
        setKeyEdit({ value: detected.key, cursor: detected.key.length });
        setEnvHint(`detected from $${detected.envName}`);
      } else {
        setKeyEdit(EMPTY_TEXT_STATE);
        setEnvHint(null);
      }
    }

    setStep(choice.kind === 'custom' ? 'url' : 'apikey');
  };

  const commitSelectedModels = (modelsToSave: string[]) => {
    const normalizedUrl =
      selectedKind === 'custom'
        ? normalizeOpenAIBaseUrl(urlEdit.value)
        : urlEdit.value.trim();

    const finalId =
      selectedKind === 'custom'
        ? providerId || makeCustomProviderId(normalizedUrl)
        : providerId;
    const finalName =
      selectedKind === 'custom'
        ? providerName && !isNewCustom
          ? providerName
          : makeCustomProviderName(normalizedUrl)
        : providerName;

    const modelMetadata: Record<string, Partial<ModelPricingOverride>> = {};
    for (const modelId of modelsToSave) {
      const found = availableModels.find((m) => m.id === modelId);
      if (!found) continue;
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

  const handlePaste = useCallback((text: string) => {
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

  useInput(
    (input, key) => {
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
          if (choice) beginProvider(choice);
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
          if (!item) return;
          setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(item.id)) {
              next.delete(item.id);
            } else {
              next.add(item.id);
            }
            return next;
          });
          return;
        }
        if (input.toLowerCase() === 'a') {
          setSelectedIds((prev) => {
            const next = new Set(prev);
            const allVisibleSelected =
              filteredModels.length > 0 &&
              filteredModels.every((m) => next.has(m.id));
            if (allVisibleSelected) {
              for (const m of filteredModels) next.delete(m.id);
            } else {
              for (const m of filteredModels) next.add(m.id);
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
            if (!ordered.includes(extra)) ordered.push(extra);
          }
          commitSelectedModels(ordered);
          return;
        }
      }
    },
    { isActive: true },
  );

  const safeCols = Math.max(40, termCols);
  const rule = '─'.repeat(safeCols);
  const inputMaxW = Math.max(16, safeCols - 12);

  const breadcrumb =
    step === 'provider'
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
  const winStart = Math.max(
    0,
    Math.min(
      Math.max(0, filteredModels.length - listWindow),
      modelCursor - halfWin,
    ),
  );
  const visibleModels = filteredModels.slice(winStart, winStart + listWindow);

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar rightLabel={breadcrumb} width={safeCols} />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1}>
        {step === 'provider' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Select a Model Provider
              </Text>
              <Text color={THEME.inkSecondary}>
                Configure built-in providers or add a custom OpenAI-compatible endpoint.
              </Text>
            </Box>

            <Box flexDirection="column">
              {providerChoices.map((choice, idx) => {
                const focused = idx === providerCursor;
                const emblem = getProviderEmblem(choice.kind);
                const count = choice.existing?.selectedModels.length ?? 0;
                const badge =
                  count > 0
                    ? `✓ ${count} model${count === 1 ? '' : 's'}`
                    : choice.existing
                      ? 'configured'
                      : '';
                return (
                  <Box key={choice.id} justifyContent="space-between" width={safeCols - 4}>
                    <Box gap={1}>
                      <Text color={focused ? THEME.accent : THEME.inkMuted}>
                        {focused ? '›' : ' '}
                      </Text>
                      <Text color={emblem.color}>{emblem.icon}</Text>
                      <Text color={focused ? THEME.accent : THEME.inkPrimary} bold={focused}>
                        {choice.name}
                      </Text>
                      <Text color={THEME.inkMuted}>— {choice.description}</Text>
                    </Box>
                    {badge ? <Text color={THEME.ok}>{badge}</Text> : null}
                  </Box>
                );
              })}
            </Box>
          </Box>
        )}

        {step === 'url' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Custom OpenAI-Compatible Endpoint URL
              </Text>
              <Text color={THEME.inkSecondary}>
                e.g. https://api.groq.com/openai/v1 or http://localhost:11434/v1
              </Text>
            </Box>

            <Box>
              <Text color={THEME.accent}>▎ URL › </Text>
              {renderEditableField(urlEdit, inputMaxW, {
                placeholder: 'https://api.example.com/v1',
              })}
            </Box>

            {formError ? <Text color={THEME.err}>{formError}</Text> : null}
          </Box>
        )}

        {step === 'apikey' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Box gap={1}>
                <Text color={THEME.inkPrimary} bold>
                  API Key for
                </Text>
                <Text color={getProviderEmblem(selectedKind).color}>
                  {getProviderEmblem(selectedKind).icon}
                </Text>
                <Text color={THEME.inkPrimary} bold>
                  {providerName}
                </Text>
              </Box>
              <Text color={THEME.inkSecondary}>
                Endpoint: {selectedKind === 'custom' ? normalizeOpenAIBaseUrl(urlEdit.value) : urlEdit.value}
              </Text>
              {selectedKind === 'custom' ? (
                <Text color={THEME.inkMuted}>
                  Optional for local endpoints (Ollama/LM Studio) — press Enter to skip.
                </Text>
              ) : null}
              {envHint ? <Text color={THEME.ok}>Note: {envHint}</Text> : null}
            </Box>

            <Box>
              <Text color={THEME.accent}>▎ Key › </Text>
              {renderEditableField(keyEdit, inputMaxW, {
                masked: !showKey,
                placeholder: selectedKind === 'custom' ? 'optional bearer token' : 'paste API key',
              })}
            </Box>

            {formError ? <Text color={THEME.err}>{formError}</Text> : null}
          </Box>
        )}

        {step === 'loading-models' && (
          <Box flexDirection="column" gap={1}>
            {!fetchError ? (
              <Box gap={1}>
                <Spinner />
                <Text color={THEME.inkPrimary}>
                  Fetching models from{' '}
                  {selectedKind === 'custom'
                    ? normalizeOpenAIBaseUrl(urlEdit.value)
                    : urlEdit.value}
                  ...
                </Text>
              </Box>
            ) : (
              <Box flexDirection="column" gap={1}>
                <Text color={THEME.err} bold>
                  Failed to load models
                </Text>
                <Text color={THEME.inkSecondary}>{fetchError}</Text>
                <Text color={THEME.inkMuted}>
                  Press r to retry, m to enter model IDs manually, or Esc to edit URL/key.
                </Text>
              </Box>
            )}
          </Box>
        )}

        {step === 'manual-models' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Manual Model IDs ({providerName})
              </Text>
              <Text color={THEME.inkSecondary}>
                Enter comma-separated model IDs (e.g. gpt-4o, llama3.2, qwen2.5-coder).
              </Text>
            </Box>

            <Box>
              <Text color={THEME.accent}>▎ IDs › </Text>
              {renderEditableField(manualEdit, inputMaxW, {
                placeholder: 'model-a, model-b',
              })}
            </Box>

            {formError ? <Text color={THEME.err}>{formError}</Text> : null}
          </Box>
        )}

        {step === 'select-models' && (
          <Box flexDirection="column" gap={1}>
            <Box justifyContent="space-between" width={safeCols - 4}>
              <Box gap={1}>
                <Text color={getProviderEmblem(selectedKind).color}>
                  {getProviderEmblem(selectedKind).icon}
                </Text>
                <Text color={THEME.inkPrimary} bold>
                  Select Models ({providerName})
                </Text>
                <Text color={THEME.accent}>
                  selected: {selectedIds.size} of {availableModels.length}
                </Text>
              </Box>
              {isFiltering ? (
                <Box>
                  <Text color={THEME.accent}>filter › </Text>
                  {renderEditableField(filterEdit, 24, { placeholder: 'type to filter' })}
                </Box>
              ) : filterEdit.value ? (
                <Text color={THEME.inkSecondary}>filter: &quot;{filterEdit.value}&quot;</Text>
              ) : (
                <Text color={THEME.inkMuted}>/ to filter</Text>
              )}
            </Box>

            <Box flexDirection="column">
              {winStart > 0 ? (
                <Text color={THEME.inkMuted}>  ▲ {winStart} more above</Text>
              ) : null}

              {visibleModels.length === 0 ? (
                <Text color={THEME.inkMuted}>  No models match the current filter.</Text>
              ) : (
                visibleModels.map((model, idx) => {
                  const absoluteIdx = winStart + idx;
                  const focused = absoluteIdx === modelCursor;
                  const checked = selectedIds.has(model.id);
                  return (
                    <Box key={model.id} gap={1}>
                      <Text color={focused ? THEME.accent : THEME.inkMuted}>
                        {focused ? '›' : ' '}
                      </Text>
                      <Text color={checked ? THEME.ok : THEME.inkMuted}>
                        {checked ? '[✓]' : '[ ]'}
                      </Text>
                      <Text color={focused ? THEME.accent : THEME.inkPrimary} bold={focused}>
                        {model.id}
                      </Text>
                      {model.label && model.label !== model.id ? (
                        <Text color={THEME.inkMuted}>({model.label})</Text>
                      ) : null}
                    </Box>
                  );
                })
              )}

              {winStart + visibleModels.length < filteredModels.length ? (
                <Text color={THEME.inkMuted}>
                  {'  ▼ '}
                  {filteredModels.length - (winStart + visibleModels.length)} more below
                </Text>
              ) : null}
            </Box>
          </Box>
        )}
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          {step === 'provider'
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
                      : 'Space: toggle · a: all · /: filter · Enter: save · Esc: back'}
        </Text>
        <Text color={THEME.inkSecondary}>/configure</Text>
      </Box>
    </Box>
  );
};
