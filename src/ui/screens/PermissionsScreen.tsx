import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  getActiveModel,
  getAllSelectedModels,
  type OrthogonalisConfig,
  type PermissionTier,
} from '../../core/config.js';
import {
  ALL_PERMISSION_TIERS,
  isClassifierTripped,
  MAX_CONSECUTIVE_DENIALS,
  MAX_TOTAL_DENIALS,
  PERMISSION_TIER_META,
  type PermissionSessionState,
} from '../../core/permissions.js';
import { detectSandboxCapabilities, type SandboxMode } from '../../core/sandbox.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from '../components/textEdit.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { THEME } from '../theme.js';

export interface PermissionsScreenProps {
  config: OrthogonalisConfig;
  sessionState: PermissionSessionState;
  termCols: number;
  termRows: number;
  onSetTier: (tier: PermissionTier) => void;
  onSetSandboxMode?: (mode: SandboxMode) => void;
  onSetClassifierModel: (modelKey: string | null) => void;
  onAddRule: (kind: 'allow' | 'deny', rule: string) => void;
  onRemoveRule: (kind: 'allow' | 'deny', rule: string) => void;
  onResetSession: () => void;
  onClose: () => void;
}

interface RuleRow {
  kind: 'allow' | 'deny';
  rule: string;
}

export const PermissionsScreen: React.FC<PermissionsScreenProps> = ({
  config,
  sessionState,
  termCols,
  termRows,
  onSetTier,
  onSetSandboxMode,
  onSetClassifierModel,
  onAddRule,
  onRemoveRule,
  onResetSession,
  onClose,
}) => {
  const models = useMemo(() => getAllSelectedModels(config), [config]);
  const activeModel = useMemo(() => getActiveModel(config), [config]);
  const currentTier = config.permissions.tier;

  const [tierCursor, setTierCursor] = useState(() =>
    Math.max(0, ALL_PERMISSION_TIERS.indexOf(currentTier)),
  );
  const [ruleCursor, setRuleCursor] = useState(0);
  const [addingKind, setAddingKind] = useState<'allow' | 'deny' | null>(null);
  const [ruleEdit, setRuleEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);

  const ruleRows: RuleRow[] = useMemo(
    () => [
      ...config.permissions.allowRules.map((rule) => ({ kind: 'allow' as const, rule })),
      ...config.permissions.denyRules.map((rule) => ({ kind: 'deny' as const, rule })),
    ],
    [config.permissions.allowRules, config.permissions.denyRules],
  );

  const classifierLabel = useMemo(() => {
    const key = config.permissions.classifierModelKey;
    if (!key) {
      return activeModel ? `Active (${activeModel.modelId})` : 'Active model (none)';
    }
    const found = models.find((m) => m.key === key);
    return found ? `${found.modelId} (${found.providerName})` : key;
  }, [activeModel, config.permissions.classifierModelKey, models]);

  useInput(
    (input, key) => {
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
        if (next !== null) setRuleEdit(next);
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
        if (chosen) onSetTier(chosen);
        return;
      }

      if (input.toLowerCase() === 'm') {
        if (models.length === 0) return;
        const curKey = config.permissions.classifierModelKey;
        if (!curKey) {
          onSetClassifierModel(models[0].key);
        } else {
          const idx = models.findIndex((m) => m.key === curKey);
          if (idx < 0 || idx === models.length - 1) {
            onSetClassifierModel(null);
          } else {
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
        const order: SandboxMode[] = ['off', 'auto', 'docker'];
        const cur = config.permissions.sandboxMode ?? 'off';
        const next = order[(order.indexOf(cur) + 1) % order.length];
        onSetSandboxMode(next);
      }
    },
    { isActive: true },
  );

  const safeCols = Math.max(48, termCols);
  const rule = '─'.repeat(safeCols);
  const activeMeta = PERMISSION_TIER_META[currentTier];
  const tripped = isClassifierTripped(sessionState);
  const sandboxMode = config.permissions.sandboxMode ?? 'off';
  const sandboxCaps = useMemo(() => detectSandboxCapabilities(), []);

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar rightLabel={`permissions · ${activeMeta.shortLabel}`} width={safeCols} />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1} overflow="hidden">
        <Box flexDirection="column">
          <Text color={THEME.inkPrimary} bold>
            Autonomy Tier (1-3 or ↑/↓ + Enter)
          </Text>
          {ALL_PERMISSION_TIERS.map((tier, idx) => {
            const meta = PERMISSION_TIER_META[tier];
            const isSelected = tier === currentTier;
            const isFocused = idx === tierCursor;
            return (
              <Box key={tier} flexDirection="column">
                <Box gap={1}>
                  <Text color={isFocused ? THEME.accent : THEME.inkMuted}>
                    {isFocused ? '▸' : ' '}
                  </Text>
                  <Text color={isSelected ? meta.color : THEME.inkMuted}>
                    {isSelected ? '◉' : '○'}
                  </Text>
                  <Text color={THEME.inkMuted}>{`${idx + 1}.`}</Text>
                  <Text color={isSelected ? meta.color : THEME.inkPrimary} bold={isSelected}>
                    {meta.label}
                  </Text>
                </Box>
                <Box paddingLeft={6}>
                  <Text color={THEME.inkSecondary}>
                    {meta.description.slice(0, Math.max(20, safeCols - 10))}
                  </Text>
                </Box>
              </Box>
            );
          })}
        </Box>

        <Box flexDirection="column">
          <Box gap={1}>
            <Text color={THEME.inkPrimary} bold>
              Shell Sandbox:
            </Text>
            <Text color={sandboxMode === 'off' ? THEME.inkSecondary : THEME.ok} bold>
              {sandboxMode}
            </Text>
            <Text color={THEME.inkMuted}>
              {`(backend: ${sandboxMode === 'docker' ? 'docker' : sandboxMode === 'auto' ? sandboxCaps.recommendedBackend : 'host'} · s: cycle)`}
            </Text>
          </Box>
          <Box gap={1}>
            <Text color={THEME.inkPrimary} bold>
              Automatic Classifier:
            </Text>
            <Text color={THEME.accentBright}>{classifierLabel}</Text>
            <Text color={THEME.inkMuted}>(m: cycle model)</Text>
          </Box>
          <Box gap={2}>
            <Text color={tripped ? THEME.warn : THEME.inkSecondary}>
              {`Session classifier blocks: ${sessionState.denials.consecutiveDenials}/${MAX_CONSECUTIVE_DENIALS} consec · ${sessionState.denials.totalDenials}/${MAX_TOTAL_DENIALS} total${tripped ? ' [PAUSED]' : ''}`}
            </Text>
            <Text color={THEME.inkMuted}>
              {`· session grants: ${sessionState.sessionAllowRules.length}`}
            </Text>
          </Box>
        </Box>

        <Box flexDirection="column">
          <Box gap={1}>
            <Text color={THEME.inkPrimary} bold>
              Custom Rules
            </Text>
            <Text color={THEME.inkMuted}>
              (format tool:glob · a: add allow · d: add deny · [/]: select · x: remove)
            </Text>
          </Box>

          {addingKind ? (
            <Box gap={1}>
              <Text color={addingKind === 'allow' ? THEME.ok : THEME.err} bold>
                {`New ${addingKind} rule ›`}
              </Text>
              <Text color={THEME.inkPrimary}>{ruleEdit.value}</Text>
              <Text inverse color={THEME.accent}>
                {' '}
              </Text>
              <Text color={THEME.inkMuted}>(e.g. shell:npm test* · Enter save · Esc cancel)</Text>
            </Box>
          ) : ruleRows.length === 0 ? (
            <Text color={THEME.inkMuted}>
              {'  No saved allow/deny rules yet. Press a or d to add one.'}
            </Text>
          ) : (
            ruleRows.slice(0, 5).map((row, idx) => {
              const isSel = idx === Math.min(ruleCursor, ruleRows.length - 1);
              return (
                <Box key={`${row.kind}:${row.rule}`} gap={1}>
                  <Text color={isSel ? THEME.accent : THEME.inkMuted}>
                    {isSel ? '▸' : ' '}
                  </Text>
                  <Text color={row.kind === 'allow' ? THEME.ok : THEME.err}>
                    {row.kind === 'allow' ? 'ALLOW' : 'DENY '}
                  </Text>
                  <Text color={THEME.inkPrimary}>{row.rule}</Text>
                </Box>
              );
            })
          )}
        </Box>
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          1-3: tier · s: sandbox · m: classifier · a/d: rule · r: reset · Esc: close
        </Text>
        <Text color={THEME.inkSecondary}>/permissions</Text>
      </Box>
    </Box>
  );
};
