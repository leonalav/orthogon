import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { THEME } from '../theme.js';

export type ActivityStepKind =
  | 'thinking'
  | 'read'
  | 'search'
  | 'edit'
  | 'run'
  | 'mcp'
  | 'lsp'
  | 'hook';

export interface AgentActivityStep {
  kind: ActivityStepKind;
  title: string;
  detail?: string;
  duration?: string;
  startedAtMs?: number;
  diffStats?: {
    added: number;
    removed: number;
  };
  status?: 'done' | 'running' | 'error';
}

export interface AgentActivityBlock {
  summary: string;
  totalDuration: string;
  startedAtMs?: number;
  steps: AgentActivityStep[];
}

export interface ActivityBlockProps {
  activity: AgentActivityBlock;
  collapsed: boolean;
  width: number;
  isLatest?: boolean;
}

export const STEP_STYLES: Record<
  ActivityStepKind,
  { icon: string; label: string; color: string }
> = {
  thinking: { icon: '◌', label: 'Thought', color: '#A5B4FC' },
  read: { icon: '◇', label: 'Read', color: '#7DD3FC' },
  search: { icon: '◎', label: 'Search', color: '#67E8F9' },
  edit: { icon: '◈', label: 'Edit', color: '#BAE6FD' },
  run: { icon: '▸', label: 'Run', color: '#38BDF8' },
  mcp: { icon: '⬡', label: 'MCP', color: '#A78BFA' },
  lsp: { icon: '❖', label: 'LSP', color: '#34D399' },
  hook: { icon: '⚡', label: 'Hook', color: '#FBBF24' },
};

export function formatElapsedDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  const secs = safeMs / 1000;
  if (secs < 60) {
    return `${secs.toFixed(1)}s`;
  }
  const mins = Math.floor(secs / 60);
  const rem = Math.floor(secs % 60);
  return `${mins}m ${rem}s`;
}

const LiveDuration: React.FC<{
  startedAtMs?: number;
  fallback: string;
}> = React.memo(({ startedAtMs, fallback }) => {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (typeof startedAtMs !== 'number') return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 100);
    return () => clearInterval(timer);
  }, [startedAtMs]);

  if (typeof startedAtMs === 'number') {
    return <>{formatElapsedDuration(nowMs - startedAtMs)}</>;
  }
  return <>{fallback}</>;
});

export const ActivityBlock: React.FC<ActivityBlockProps> = React.memo(({
  activity,
  collapsed,
  width,
  isLatest = false,
}) => {
  const safeWidth = Math.max(24, width);
  const toggleHint = isLatest ? ' · Ctrl+O to ' + (collapsed ? 'expand' : 'collapse') : '';

  if (collapsed) {
    return (
      <Box justifyContent="space-between" width={safeWidth} paddingLeft={2}>
        <Box gap={1}>
          <Text color={THEME.accent}>▸</Text>
          <Text color={THEME.inkSecondary}>{activity.summary}</Text>
          <Text color={THEME.inkMuted}>
            (<LiveDuration startedAtMs={activity.startedAtMs} fallback={activity.totalDuration} />
            {toggleHint})
          </Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" paddingLeft={2} width={safeWidth}>
      <Box gap={1}>
        <Text color={THEME.accent}>▾</Text>
        <Text color={THEME.inkSecondary} bold>
          Activity
        </Text>
        <Text color={THEME.inkMuted}>
          · {activity.steps.length} step{activity.steps.length === 1 ? '' : 's'} (
          <LiveDuration startedAtMs={activity.startedAtMs} fallback={activity.totalDuration} />
          {toggleHint})
        </Text>
      </Box>

      {activity.steps.map((step, idx) => {
        const style = STEP_STYLES[step.kind];
        return (
          <Box key={`${step.kind}-${idx}`} flexDirection="column">
            <Box justifyContent="space-between" width={Math.max(20, safeWidth - 2)}>
              <Box gap={1}>
                <Text color={THEME.inkSubtle}>│</Text>
                <Text color={step.status === 'error' ? THEME.err : style.color}>
                  {style.icon}
                </Text>
                <Text color={style.color} bold>
                  {style.label}
                </Text>
                <Text color={THEME.inkPrimary}>{step.title}</Text>
                {step.diffStats ? (
                  <Box gap={1}>
                    <Text color={THEME.ok}>{`+${step.diffStats.added}`}</Text>
                    <Text color={THEME.err}>{`-${step.diffStats.removed}`}</Text>
                  </Box>
                ) : null}
              </Box>
              {typeof step.startedAtMs === 'number' || step.duration ? (
                <Text color={THEME.inkMuted}>
                  <LiveDuration startedAtMs={step.startedAtMs} fallback={step.duration ?? ''} />
                </Text>
              ) : null}
            </Box>

            {step.detail ? (
              <Box gap={1}>
                <Text color={THEME.inkSubtle}>│</Text>
                <Text color={THEME.inkMuted}>{'  ' + step.detail}</Text>
              </Box>
            ) : null}
          </Box>
        );
      })}
    </Box>
  );
});
