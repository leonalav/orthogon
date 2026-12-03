import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { BackgroundTaskInfo } from '../../core/processManager.js';
import { THEME } from '../theme.js';

export interface TasksBarProps {
  tasks: BackgroundTaskInfo[];
  width: number;
  onReadOutput: (taskId: string) => string;
  onStopTask: (taskId: string) => void;
  onClose: () => void;
}

function truncateLine(text: string, maxLen: number): string {
  if (maxLen <= 1) return '';
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + '…';
}

export const TasksBar: React.FC<TasksBarProps> = ({
  tasks,
  width,
  onReadOutput,
  onStopTask,
  onClose,
}) => {
  const [cursor, setCursor] = useState(0);
  const [previewId, setPreviewId] = useState<string | null>(null);

  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = Math.max(20, panelWidth - 4);
  const clampedCursor = Math.min(cursor, Math.max(0, tasks.length - 1));
  const selected = tasks[clampedCursor];

  useInput(
    (input, key) => {
      if (key.escape) {
        onClose();
        return;
      }
      if (tasks.length === 0) return;
      if (key.upArrow) {
        setCursor((prev) => (prev - 1 + tasks.length) % tasks.length);
        return;
      }
      if (key.downArrow) {
        setCursor((prev) => (prev + 1) % tasks.length);
        return;
      }
      if (key.return && selected) {
        setPreviewId((prev) => (prev === selected.id ? null : selected.id));
        return;
      }
      if (input.toLowerCase() === 'x' && selected && selected.status === 'running') {
        onStopTask(selected.id);
      }
    },
    { isActive: true },
  );

  const headerTitle = `▸ BACKGROUND TASKS (${tasks.length})`;
  const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - 2);
  const previewLines = previewId
    ? onReadOutput(previewId)
        .split(/\r?\n/)
        .filter((l) => l.length > 0)
        .slice(-5)
    : [];

  return (
    <Box flexDirection="column" paddingX={1} width={safeWidth}>
      <Text>
        <Text color={THEME.inkSubtle}>┌─ </Text>
        <Text color={THEME.accent} bold>
          {headerTitle}
        </Text>
        <Text color={THEME.inkSubtle}>{' ' + '─'.repeat(dashes) + '─┐'}</Text>
      </Text>

      {tasks.length === 0 ? (
        <Box justifyContent="space-between" width={panelWidth}>
          <Box>
            <Text color={THEME.inkSubtle}>│ </Text>
            <Text color={THEME.inkMuted}>No background tasks in this session.</Text>
          </Box>
          <Text color={THEME.inkSubtle}> │</Text>
        </Box>
      ) : (
        tasks.slice(0, 6).map((t, idx) => {
          const isCur = idx === clampedCursor;
          const elapsedSec = Math.max(
            0,
            Math.round(((t.endedAtMs ?? Date.now()) - t.startedAtMs) / 1000),
          );
          const statusColor =
            t.status === 'running'
              ? THEME.ok
              : t.status === 'killed'
                ? THEME.warn
                : t.exitCode === 0
                  ? THEME.inkSecondary
                  : THEME.err;
          const rowText = `${isCur ? '▸' : ' '} ${t.id} [${t.status}${t.exitCode !== null ? `:${t.exitCode}` : ''}] ${elapsedSec}s · ${t.command}`;
          return (
            <Box key={t.id} justifyContent="space-between" width={panelWidth}>
              <Box>
                <Text color={THEME.inkSubtle}>│ </Text>
                <Text color={isCur ? THEME.accent : statusColor}>
                  {truncateLine(rowText, innerWidth)}
                </Text>
              </Box>
              <Text color={THEME.inkSubtle}> │</Text>
            </Box>
          );
        })
      )}

      {previewLines.length > 0 ? (
        <>
          <Box justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Text color={THEME.accentDim}>{`Tail (${previewId}):`}</Text>
            </Box>
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>
          {previewLines.map((line, i) => (
            <Box key={`prev-${i}`} justifyContent="space-between" width={panelWidth}>
              <Box>
                <Text color={THEME.inkSubtle}>│ </Text>
                <Text color={THEME.inkSecondary}>{truncateLine(`  ${line}`, innerWidth)}</Text>
              </Box>
              <Text color={THEME.inkSubtle}> │</Text>
            </Box>
          ))}
        </>
      ) : null}

      <Box justifyContent="space-between" width={panelWidth}>
        <Box>
          <Text color={THEME.inkSubtle}>│ </Text>
          <Text color={THEME.inkMuted}>
            {truncateLine(
              '↑/↓ select · Enter tail output · [x] stop running · Esc close',
              innerWidth,
            )}
          </Text>
        </Box>
        <Text color={THEME.inkSubtle}> │</Text>
      </Box>

      <Text color={THEME.inkSubtle}>{'└' + '─'.repeat(Math.max(2, panelWidth - 2)) + '┘'}</Text>
    </Box>
  );
};
