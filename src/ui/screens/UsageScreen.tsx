import React from 'react';
import { Box, Text, useInput } from 'ink';
import type { ResolvedModelPricing } from '../../core/pricing.js';
import { getProviderEmblem, type ProviderKind } from '../../core/providers.js';
import {
  computeContextPercent,
  formatTokenCount,
  type SessionUsageState,
} from '../../core/usage.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { THEME } from '../theme.js';

export interface UsageScreenProps {
  usage: SessionUsageState;
  resolvedPricing: ResolvedModelPricing;
  modelId: string | null;
  providerKind?: ProviderKind | null;
  compactionCount?: number;
  lastCompactionSavedTokens?: number;
  termCols: number;
  termRows: number;
  onCompact?: () => void;
  onOpenCost: () => void;
  onClose: () => void;
}

export const UsageScreen: React.FC<UsageScreenProps> = ({
  usage,
  resolvedPricing,
  modelId,
  providerKind,
  compactionCount = 0,
  lastCompactionSavedTokens = 0,
  termCols,
  termRows,
  onCompact,
  onOpenCost,
  onClose,
}) => {
  useInput(
    (input, key) => {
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
    },
    { isActive: true },
  );

  const safeCols = Math.max(48, termCols);
  const rule = '─'.repeat(safeCols);
  const contextWindow = resolvedPricing.contextWindow;
  const activeTokens = usage.lastTurnActiveContextTokens;
  const pct = computeContextPercent(activeTokens, contextWindow);

  const barColor =
    pct >= 90 ? THEME.err : pct >= 70 ? THEME.warn : THEME.accent;
  const barWidth = Math.max(20, Math.min(48, safeCols - 28));
  const filled = Math.round((pct / 100) * barWidth);
  const empty = Math.max(0, barWidth - filled);

  const emblem = providerKind ? getProviderEmblem(providerKind) : null;
  const totalInputAll = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const cacheHitPct =
    totalInputAll > 0 ? Math.round((usage.cacheReadTokens / totalInputAll) * 100) : 0;
  const grandTotal =
    usage.inputTokens +
    usage.cacheReadTokens +
    usage.cacheWriteTokens +
    usage.outputTokens +
    usage.reasoningTokens;

  const leftColW = Math.max(26, Math.floor((safeCols - 8) / 2));
  const rightColW = Math.max(26, safeCols - 8 - leftColW);
  const bd = usage.lastContextBreakdown;

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar rightLabel={`usage · ${pct}% context`} width={safeCols} />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1} overflow="hidden">
        <Box flexDirection="column">
          <Box gap={1}>
            <Text color={THEME.inkPrimary} bold>
              Context Window ·
            </Text>
            {emblem ? <Text color={emblem.color}>{emblem.icon}</Text> : null}
            <Text color={THEME.accentBright} bold>
              {modelId ?? 'No model selected'}
            </Text>
            <Text color={THEME.inkMuted}>{`(${formatTokenCount(contextWindow)})`}</Text>
          </Box>
          <Box gap={2} marginTop={0}>
            <Box>
              <Text color={barColor}>{'━'.repeat(filled)}</Text>
              <Text color={THEME.inkSubtle}>{'─'.repeat(empty)}</Text>
            </Box>
            <Text color={THEME.inkPrimary} bold>
              {`${formatTokenCount(activeTokens)} / ${formatTokenCount(contextWindow)} (${pct}%)`}
            </Text>
          </Box>
        </Box>

        <Box gap={4}>
          <Box flexDirection="column" width={leftColW}>
            <Text color={THEME.inkPrimary} bold>
              Active Context Breakdown
            </Text>
            <Box justifyContent="space-between" width={leftColW}>
              <Text color={THEME.inkSecondary}>◇ System & mode</Text>
              <Text color={THEME.inkPrimary}>{formatTokenCount(bd.systemTokens)}</Text>
            </Box>
            <Box justifyContent="space-between" width={leftColW}>
              <Text color={THEME.inkSecondary}>◈ Mentioned @files</Text>
              <Text color={THEME.inkPrimary}>{formatTokenCount(bd.fileTokens)}</Text>
            </Box>
            <Box justifyContent="space-between" width={leftColW}>
              <Text color={THEME.inkSecondary}>▎ Conversation</Text>
              <Text color={THEME.inkPrimary}>{formatTokenCount(bd.conversationTokens)}</Text>
            </Box>
            {(bd.toolTokens ?? 0) > 0 ? (
              <Box justifyContent="space-between" width={leftColW}>
                <Text color={THEME.inkSecondary}>▸ Tool context</Text>
                <Text color={THEME.inkPrimary}>{formatTokenCount(bd.toolTokens ?? 0)}</Text>
              </Box>
            ) : null}
            <Box justifyContent="space-between" width={leftColW}>
              <Text color={THEME.inkSecondary}>❖ Last output</Text>
              <Text color={THEME.inkPrimary}>{formatTokenCount(bd.outputTokens)}</Text>
            </Box>
          </Box>

          <Box flexDirection="column" width={rightColW}>
            <Text color={THEME.inkPrimary} bold>
              {`Session Totals (${usage.turns} turn${usage.turns === 1 ? '' : 's'})`}
            </Text>
            <Box justifyContent="space-between" width={rightColW}>
              <Text color={THEME.inkSecondary}>Input (uncached)</Text>
              <Text color={THEME.inkPrimary}>{usage.inputTokens.toLocaleString()}</Text>
            </Box>
            <Box justifyContent="space-between" width={rightColW}>
              <Text color={THEME.inkSecondary}>Cache Read</Text>
              <Text color={usage.cacheReadTokens > 0 ? THEME.ok : THEME.inkPrimary}>
                {`${usage.cacheReadTokens.toLocaleString()} (${cacheHitPct}% hit)`}
              </Text>
            </Box>
            <Box justifyContent="space-between" width={rightColW}>
              <Text color={THEME.inkSecondary}>Cache Write</Text>
              <Text color={THEME.inkPrimary}>{usage.cacheWriteTokens.toLocaleString()}</Text>
            </Box>
            <Box justifyContent="space-between" width={rightColW}>
              <Text color={THEME.inkSecondary}>Reasoning</Text>
              <Text color="#A5B4FC">{usage.reasoningTokens.toLocaleString()}</Text>
            </Box>
            <Box justifyContent="space-between" width={rightColW}>
              <Text color={THEME.inkSecondary}>Output</Text>
              <Text color={THEME.inkPrimary}>{usage.outputTokens.toLocaleString()}</Text>
            </Box>
            <Box justifyContent="space-between" width={rightColW}>
              <Text color={THEME.accent} bold>
                Total Tokens
              </Text>
              <Text color={THEME.accentBright} bold>
                {grandTotal.toLocaleString()}
              </Text>
            </Box>
            {compactionCount > 0 ? (
              <Box justifyContent="space-between" width={rightColW}>
                <Text color={THEME.inkSecondary}>Compactions</Text>
                <Text color={THEME.accent}>
                  {`${compactionCount} (last saved ${formatTokenCount(lastCompactionSavedTokens)})`}
                </Text>
              </Box>
            ) : null}
          </Box>
        </Box>
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          {onCompact ? 'c: view /cost · k: compact now · Esc: back' : 'c: view /cost breakdown · Esc: back'}
        </Text>
        <Text color={THEME.inkSecondary}>/usage</Text>
      </Box>
    </Box>
  );
};
