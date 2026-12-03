import React from 'react';
import { Box, Text } from 'ink';
import type { PermissionTier } from '../../core/config.js';
import { EFFORT_META, type EffortLevel } from '../../core/effort.js';
import { PERMISSION_TIER_META } from '../../core/permissions.js';
import type { SandboxMode } from '../../core/sandbox.js';
import { formatCostDisplay } from '../../core/usage.js';
import { THEME } from '../theme.js';
import { RainbowText } from './RainbowText.js';

export type AgentMode = 'CODE' | 'PLAN' | 'ASK' | 'ORCHESTRATOR';

export interface StatusBarProps {
  mode: AgentMode;
  effort: EffortLevel;
  permissionTier?: PermissionTier;
  contextPercent: number;
  costUsd: number | null;
  hasUnknownCost?: boolean;
  bgTaskCount?: number;
  sandboxMode?: SandboxMode;
  isSsh?: boolean;
  width: number;
  inSession?: boolean;
  ctrlCExitHint?: boolean;
}

export const StatusBar: React.FC<StatusBarProps> = ({
  mode,
  effort,
  permissionTier = 'request-review',
  contextPercent,
  costUsd,
  hasUnknownCost = false,
  bgTaskCount = 0,
  sandboxMode = 'off',
  isSsh = false,
  width,
  inSession = false,
  ctrlCExitHint = false,
}) => {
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

  const modeColor =
    mode === 'CODE'
      ? THEME.accent
      : mode === 'PLAN'
        ? THEME.planAccent
        : mode === 'ORCHESTRATOR'
          ? THEME.accentBright
          : THEME.askAccent;

  const ctxColor =
    contextPercent >= 90
      ? THEME.err
      : contextPercent >= 70
        ? THEME.warn
        : THEME.inkSecondary;

  const effortMeta = EFFORT_META[effort] ?? EFFORT_META.auto;
  const tierMeta =
    PERMISSION_TIER_META[permissionTier] ?? PERMISSION_TIER_META['request-review'];
  const costLabel = formatCostDisplay(costUsd, hasUnknownCost);

  return (
    <Box justifyContent="space-between" width={safeWidth} paddingX={1}>
      <Text color={ctrlCExitHint ? THEME.warn : THEME.inkMuted} bold={ctrlCExitHint}>
        {leftText}
      </Text>
      <Box gap={1}>
        <Text color={modeColor}>{mode.toLowerCase()}</Text>
        <Text color={THEME.inkMuted}>·</Text>
        <Text color={tierMeta.color}>{tierMeta.shortLabel}</Text>
        <Text color={THEME.inkMuted}>·</Text>
        {effort === 'ultra' ? (
          <RainbowText text="ultra" bold />
        ) : (
          <Text color={effortMeta.color}>{effortMeta.shortLabel.toLowerCase()}</Text>
        )}
        <Text color={THEME.inkMuted}>·</Text>
        <Text color={ctxColor}>{contextPercent}% ctx</Text>
        {bgTaskCount > 0 ? (
          <>
            <Text color={THEME.inkMuted}>·</Text>
            <Text color={THEME.ok}>{`${bgTaskCount} bg`}</Text>
          </>
        ) : null}
        {sandboxMode !== 'off' ? (
          <>
            <Text color={THEME.inkMuted}>·</Text>
            <Text color={THEME.accent}>{`sbx:${sandboxMode}`}</Text>
          </>
        ) : null}
        {isSsh ? (
          <>
            <Text color={THEME.inkMuted}>·</Text>
            <Text color="#38BDF8">ssh</Text>
          </>
        ) : null}
        <Text color={THEME.inkMuted}>·</Text>
        <Text color={hasUnknownCost && (!costUsd || costUsd === 0) ? THEME.inkMuted : THEME.inkSecondary}>
          {costLabel}
        </Text>
      </Box>
    </Box>
  );
};
