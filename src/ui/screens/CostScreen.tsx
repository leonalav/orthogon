import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { ModelPricingOverride } from '../../core/config.js';
import { formatRelativeTime } from '../../core/sessions.js';
import type { ResolvedModelPricing } from '../../core/pricing.js';
import { getProviderEmblem, type ProviderKind } from '../../core/providers.js';
import {
  formatCostValue,
  formatTokenCount,
  type SessionUsageState,
} from '../../core/usage.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { Spinner } from '../components/Spinner.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from '../components/textEdit.js';
import { THEME } from '../theme.js';

export interface CostScreenProps {
  usage: SessionUsageState;
  resolvedPricing: ResolvedModelPricing;
  modelId: string | null;
  modelKey: string | null;
  providerKind?: ProviderKind | null;
  termCols: number;
  termRows: number;
  onSaveOverride: (modelKeyOrId: string, override: ModelPricingOverride) => void;
  onClearOverride: (modelKeyOrId: string) => void;
  onRefreshPricing: () => Promise<{ updated: boolean; error?: string }>;
  onOpenUsage: () => void;
  onClose: () => void;
}

function renderInlineField(
  edit: TextEditState,
  maxWidth: number,
  focused: boolean,
  placeholder: string,
): React.ReactNode {
  if (!focused) {
    return (
      <Text color={edit.value ? THEME.inkSecondary : THEME.inkMuted}>
        {edit.value || placeholder}
      </Text>
    );
  }
  if (!edit.value) {
    return (
      <Box>
        <Text inverse color={THEME.accent}>
          {' '}
        </Text>
        <Text color={THEME.inkMuted}>{placeholder}</Text>
      </Box>
    );
  }
  const visStart = edit.value.length > maxWidth ? edit.value.length - maxWidth : 0;
  const vis = edit.value.slice(visStart);
  const rel = Math.max(0, Math.min(vis.length, edit.cursor - visStart));
  return (
    <Box>
      <Text color={THEME.inkPrimary}>{vis.slice(0, rel)}</Text>
      <Text inverse color={THEME.accent}>
        {vis[rel] ?? ' '}
      </Text>
      <Text color={THEME.inkPrimary}>{vis.slice(rel + 1)}</Text>
    </Box>
  );
}

export const CostScreen: React.FC<CostScreenProps> = ({
  usage,
  resolvedPricing,
  modelId,
  modelKey,
  providerKind,
  termCols,
  termRows,
  onSaveOverride,
  onClearOverride,
  onRefreshPricing,
  onOpenUsage,
  onClose,
}) => {
  const [editing, setEditing] = useState(false);
  const [fieldIdx, setFieldIdx] = useState(0);
  const [inEdit, setInEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [outEdit, setOutEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [cacheEdit, setCacheEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [ctxEdit, setCtxEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);

  const [refreshing, setRefreshing] = useState(false);
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);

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

  useInput(
    (input, key) => {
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

          if (
            !Number.isFinite(inputPerMtok) ||
            inputPerMtok < 0 ||
            !Number.isFinite(outputPerMtok) ||
            outputPerMtok < 0
          ) {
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
            } else {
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
    },
    { isActive: true },
  );

  const safeCols = Math.max(52, termCols);
  const rule = '─'.repeat(safeCols);
  const emblem = providerKind ? getProviderEmblem(providerKind) : null;

  const totalCostLabel =
    usage.hasUnknownCost && usage.totalCostUsd === 0
      ? 'n/a'
      : `${formatCostValue(usage.totalCostUsd)}${usage.hasUnknownCost ? '+' : ''}`;

  const cacheAge = resolvedPricing.cacheUpdatedAt
    ? ` (${formatRelativeTime(resolvedPricing.cacheUpdatedAt)})`
    : '';
  const sourceLabel = `${resolvedPricing.source}${cacheAge}`;

  const modelRows = Object.values(usage.byModel);
  const p = resolvedPricing.pricing;

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar rightLabel={`cost · ${totalCostLabel}`} width={safeCols} />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1} overflow="hidden">
        <Box justifyContent="space-between" width={safeCols - 4}>
          <Box gap={1}>
            <Text color={THEME.inkPrimary} bold>
              Session Spend ·
            </Text>
            <Text color={THEME.accentBright} bold>
              {totalCostLabel}
            </Text>
          </Box>
          <Box gap={1}>
            {refreshing ? <Spinner /> : null}
            <Text color={THEME.inkSecondary}>{`Source: ${sourceLabel}`}</Text>
          </Box>
        </Box>

        {/* Active model rates card */}
        <Box flexDirection="column">
          <Box gap={1}>
            <Text color={THEME.inkSecondary}>Active:</Text>
            {emblem ? <Text color={emblem.color}>{emblem.icon}</Text> : null}
            <Text color={THEME.inkPrimary} bold>
              {modelId ?? 'None'}
            </Text>
            <Text color={THEME.inkMuted}>
              {p
                ? `· In $${p.inputPerMtok}/M · Out $${p.outputPerMtok}/M · Cache $${p.cacheReadPerMtok}/M`
                : `· Rates unknown (p to set) · Ctx ${formatTokenCount(resolvedPricing.contextWindow)}`}
            </Text>
          </Box>
        </Box>

        {editing ? (
          <Box flexDirection="column" gap={1}>
            <Text color={THEME.accent} bold>
              {`Custom Pricing & Context Override (${modelId ?? 'active model'})`}
            </Text>
            <Box flexDirection="column">
              {[
                { label: 'Input $/Mtok', edit: inEdit, ph: 'e.g. 3.00' },
                { label: 'Output $/Mtok', edit: outEdit, ph: 'e.g. 15.00' },
                { label: 'Cache $/Mtok', edit: cacheEdit, ph: 'optional (defaults to Input)' },
                { label: 'Context Limit', edit: ctxEdit, ph: 'e.g. 200000' },
              ].map((f, idx) => (
                <Box key={f.label}>
                  <Text color={fieldIdx === idx ? THEME.accent : THEME.inkMuted}>
                    {fieldIdx === idx ? '▎ ' : '  '}
                  </Text>
                  <Box width={16}>
                    <Text color={fieldIdx === idx ? THEME.accent : THEME.inkSecondary}>
                      {f.label}
                    </Text>
                  </Box>
                  {renderInlineField(f.edit, 28, fieldIdx === idx, f.ph)}
                </Box>
              ))}
            </Box>
          </Box>
        ) : (
          <Box flexDirection="column">
            <Box justifyContent="space-between" width={safeCols - 4}>
              <Box width={24}>
                <Text color={THEME.inkMuted} bold>
                  Model
                </Text>
              </Box>
              <Box width={12}>
                <Text color={THEME.inkMuted} bold>
                  Input
                </Text>
              </Box>
              <Box width={12}>
                <Text color={THEME.inkMuted} bold>
                  Cache R/W
                </Text>
              </Box>
              <Box width={12}>
                <Text color={THEME.inkMuted} bold>
                  Output
                </Text>
              </Box>
              <Box width={10}>
                <Text color={THEME.inkMuted} bold>
                  Total
                </Text>
              </Box>
            </Box>
            <Text color={THEME.inkSubtle}>{'─'.repeat(safeCols - 4)}</Text>

            {modelRows.length === 0 ? (
              <Text color={THEME.inkMuted}>
                No model turns recorded in this session yet.
              </Text>
            ) : (
              modelRows.slice(0, Math.max(3, termRows - 14)).map((row) => {
                const rEmblem = row.providerKind
                  ? getProviderEmblem(row.providerKind)
                  : null;
                const nameText = row.modelId.slice(0, 20);
                return (
                  <Box key={`${row.providerName}::${row.modelId}`} justifyContent="space-between" width={safeCols - 4}>
                    <Box width={24} gap={1}>
                      {rEmblem ? <Text color={rEmblem.color}>{rEmblem.icon}</Text> : null}
                      <Text color={THEME.inkPrimary}>{nameText}</Text>
                    </Box>
                    <Box width={12}>
                      <Text color={THEME.inkSecondary}>{formatTokenCount(row.inputTokens)}</Text>
                    </Box>
                    <Box width={12}>
                      <Text color={THEME.inkSecondary}>
                        {`${formatTokenCount(row.cacheReadTokens)}/${formatTokenCount(row.cacheWriteTokens)}`}
                      </Text>
                    </Box>
                    <Box width={12}>
                      <Text color={THEME.inkSecondary}>
                        {formatTokenCount(row.outputTokens + row.reasoningTokens)}
                      </Text>
                    </Box>
                    <Box width={10}>
                      <Text color={row.costUsd === null ? THEME.inkMuted : THEME.accentBright}>
                        {formatCostValue(row.costUsd)}
                      </Text>
                    </Box>
                  </Box>
                );
              })
            )}
          </Box>
        )}

        {toast ? (
          <Text color={toast.isError ? THEME.err : THEME.ok}>{toast.text}</Text>
        ) : null}
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          {editing
            ? '↑/↓ or Tab: field · Enter: save override · Esc: cancel'
            : 'p: override price · x: clear · r: refresh catalog · u: /usage · Esc: back'}
        </Text>
        <Text color={THEME.inkSecondary}>/cost</Text>
      </Box>
    </Box>
  );
};
