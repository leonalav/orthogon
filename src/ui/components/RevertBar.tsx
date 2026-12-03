import path from 'node:path';
import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  type FileHistoryState,
  type SnapshotDiffStats,
  fileHistoryCheckWorkspace,
  fileHistoryGetDiffStats,
  fileHistoryGetTurnDeltaStats,
} from '../../core/fileHistory.js';
import {
  type ChatEntry,
  formatRelativeTime,
  isRevertibleUserEntry,
} from '../../core/sessions.js';
import type { WorkspaceInfo } from '../../core/workspace.js';
import { THEME } from '../theme.js';

export type RevertAction = 'both' | 'conversation' | 'code';

export interface RevertBarProps {
  sessionId: string;
  entries: ChatEntry[];
  fileHistory: FileHistoryState;
  workspace: WorkspaceInfo;
  preselectedEntryId?: string | null;
  width: number;
  onExecute: (targetEntry: ChatEntry, action: RevertAction) => Promise<void>;
  onCancel: () => void;
}

const MAX_VISIBLE_TURNS = 5;

function truncateLine(text: string, maxLen: number): string {
  if (maxLen <= 1) return '';
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return single.slice(0, maxLen - 1) + '…';
}

function summarizeFileList(filesChanged: string[]): string {
  if (filesChanged.length === 0) return '';
  const first = path.basename(filesChanged[0]);
  if (filesChanged.length === 1) return first;
  if (filesChanged.length === 2) return `${first} and ${path.basename(filesChanged[1])}`;
  return `${first} + ${filesChanged.length - 1} other files`;
}

export const RevertBar: React.FC<RevertBarProps> = ({
  sessionId,
  entries,
  fileHistory,
  workspace,
  preselectedEntryId = null,
  width,
  onExecute,
  onCancel,
}) => {
  const turns = useMemo(() => entries.filter(isRevertibleUserEntry), [entries]);

  const preselectedTurn = useMemo(
    () => (preselectedEntryId ? turns.find((t) => t.id === preselectedEntryId) ?? null : null),
    [preselectedEntryId, turns],
  );

  // Default focus on latest revertible turn so Enter jumps right to confirm; (current) sits below it.
  const [listCursor, setListCursor] = useState<number>(() => Math.max(0, turns.length - 1));
  const [selectedTurn, setSelectedTurn] = useState<ChatEntry | null>(preselectedTurn);
  const [actionIdx, setActionIdx] = useState<number>(0);
  const [isApplying, setIsApplying] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Lazy per-turn delta stats cache (disposed automatically on RevertBar unmount).
  const [turnStats, setTurnStats] = useState<Record<string, SnapshotDiffStats>>({});
  const [confirmStats, setConfirmStats] = useState<SnapshotDiffStats | null>(null);

  useEffect(() => {
    setListCursor((prev) => Math.min(turns.length, Math.max(0, prev)));
  }, [turns.length]);

  useEffect(() => {
    let cancelled = false;
    if (turns.length === 0) return;

    void Promise.all(
      turns.map(async (turn, idx) => {
        const nextTurn = turns[idx + 1];
        const stats = await fileHistoryGetTurnDeltaStats({
          sessionId,
          state: fileHistory,
          userEntryId: turn.id,
          nextUserEntryId: nextTurn?.id,
          workspaceCwd: workspace.cwd,
        });
        return [turn.id, stats] as const;
      }),
    ).then((pairs) => {
      if (cancelled) return;
      const map: Record<string, SnapshotDiffStats> = {};
      for (const [id, st] of pairs) map[id] = st;
      setTurnStats(map);
    });

    return () => {
      cancelled = true;
    };
  }, [fileHistory, sessionId, turns, workspace.cwd]);

  useEffect(() => {
    if (!selectedTurn) {
      setConfirmStats(null);
      return;
    }
    let cancelled = false;
    setActionIdx(0);
    setErrorMsg(null);
    void fileHistoryGetDiffStats({
      sessionId,
      state: fileHistory,
      userEntryId: selectedTurn.id,
      workspaceCwd: workspace.cwd,
    }).then((stats) => {
      if (!cancelled) setConfirmStats(stats);
    });
    return () => {
      cancelled = true;
    };
  }, [fileHistory, selectedTurn, sessionId, workspace.cwd]);

  const wsCheck = useMemo(() => {
    if (!selectedTurn) return { ok: false, reason: '' };
    return fileHistoryCheckWorkspace(
      fileHistory,
      selectedTurn.id,
      workspace.cwd,
      Boolean(workspace.ssh),
    );
  }, [fileHistory, selectedTurn, workspace.cwd, workspace.ssh]);

  const canRestoreCode = Boolean(
    wsCheck.ok && confirmStats && confirmStats.filesChanged.length > 0,
  );

  const actionOptions = useMemo(
    () =>
      canRestoreCode
        ? ([
            { id: 'both', label: 'Restore code and conversation' },
            { id: 'conversation', label: 'Restore conversation only' },
            { id: 'code', label: 'Restore code only' },
            { id: 'nevermind', label: 'Never mind' },
          ] as const)
        : ([
            { id: 'conversation', label: 'Restore conversation' },
            { id: 'nevermind', label: 'Never mind' },
          ] as const),
    [canRestoreCode],
  );

  const runSelectedAction = (idx: number) => {
    const chosen = actionOptions[idx];
    if (!chosen || !selectedTurn || isApplying) return;
    if (chosen.id === 'nevermind') {
      if (preselectedTurn) onCancel();
      else setSelectedTurn(null);
      return;
    }
    setIsApplying(true);
    setErrorMsg(null);
    void onExecute(selectedTurn, chosen.id).catch((err) => {
      setIsApplying(false);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    });
  };

  useInput(
    (input, key) => {
      if (isApplying) return;

      if (!selectedTurn) {
        if (key.escape) {
          onCancel();
          return;
        }
        const total = turns.length + 1; // +1 for (current)
        if (key.upArrow || input.toLowerCase() === 'k') {
          setListCursor((i) => Math.max(0, i - 1));
          return;
        }
        if (key.downArrow || input.toLowerCase() === 'j') {
          setListCursor((i) => Math.min(total - 1, i + 1));
          return;
        }
        if (key.return) {
          const picked = turns[listCursor];
          if (!picked) {
            onCancel(); // Selected (current)
            return;
          }
          setSelectedTurn(picked);
        }
        return;
      }

      if (key.escape) {
        if (preselectedTurn) onCancel();
        else setSelectedTurn(null);
        return;
      }
      if (key.upArrow || input.toLowerCase() === 'k') {
        setActionIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (key.downArrow || input.toLowerCase() === 'j') {
        setActionIdx((i) => Math.min(actionOptions.length - 1, i + 1));
        return;
      }
      if (/^[1-4]$/.test(input)) {
        const idx = Number.parseInt(input, 10) - 1;
        if (idx >= 0 && idx < actionOptions.length) {
          setActionIdx(idx);
          runSelectedAction(idx);
        }
        return;
      }
      if (key.return) {
        runSelectedAction(actionIdx);
      }
    },
    { isActive: true },
  );

  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = Math.max(20, panelWidth - 4);
  const headerTitle = '◈ REVERT · Checkpoint';
  const headerTag = selectedTurn
    ? 'confirm'
    : `${turns.length} turn${turns.length === 1 ? '' : 's'}`;
  const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - headerTag.length - 4);

  const totalOptions = turns.length + 1;
  const halfWin = Math.floor(MAX_VISIBLE_TURNS / 2);
  const startIdx = Math.max(
    0,
    Math.min(listCursor - halfWin, Math.max(0, totalOptions - MAX_VISIBLE_TURNS)),
  );
  const endIdx = Math.min(totalOptions, startIdx + MAX_VISIBLE_TURNS);

  return (
    <Box flexDirection="column" paddingX={1} width={safeWidth}>
      <Text>
        <Text color={THEME.inkSubtle}>┌─ </Text>
        <Text color={THEME.accent} bold>
          {headerTitle}
        </Text>
        <Text color={THEME.inkSubtle}>{` ${'─'.repeat(dashes)} `}</Text>
        <Text color={THEME.inkSecondary}>{headerTag}</Text>
        <Text color={THEME.inkSubtle}> ─┐</Text>
      </Text>

      {!selectedTurn ? (
        <>
          <Box justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Text color={THEME.inkMuted}>
                {truncateLine('Restore code and/or conversation to before:', innerWidth)}
              </Text>
            </Box>
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>

          {Array.from({ length: endIdx - startIdx }, (_, offset) => {
            const idx = startIdx + offset;
            const isSel = idx === listCursor;
            const turn = turns[idx];
            if (!turn) {
              return (
                <Box key="current" justifyContent="space-between" width={panelWidth}>
                  <Box>
                    <Text color={THEME.inkSubtle}>│ </Text>
                    <Text color={isSel ? THEME.accent : THEME.inkMuted} bold={isSel}>
                      {isSel ? '▸ ' : '  '}
                    </Text>
                    <Text italic color={isSel ? THEME.accent : THEME.inkMuted}>
                      (current)
                    </Text>
                  </Box>
                  <Text color={THEME.inkSubtle}> │</Text>
                </Box>
              );
            }

            const stats = turnStats[turn.id];
            const changedCount = stats?.filesChanged.length ?? 0;
            const age = turn.createdAt ? formatRelativeTime(turn.createdAt) : '';
            const rightBadge =
              changedCount > 0 && stats
                ? `${changedCount}f +${stats.insertions}/-${stats.deletions}`
                : age || 'no edits';
            const promptWidth = Math.max(10, innerWidth - rightBadge.length - 4);

            return (
              <Box key={turn.id} justifyContent="space-between" width={panelWidth}>
                <Box>
                  <Text color={THEME.inkSubtle}>│ </Text>
                  <Text color={isSel ? THEME.accent : THEME.inkMuted} bold={isSel}>
                    {isSel ? '▸ ' : '  '}
                  </Text>
                  <Text color={isSel ? THEME.inkPrimary : THEME.inkSecondary} bold={isSel}>
                    {truncateLine(turn.text, promptWidth)}
                  </Text>
                </Box>
                <Box>
                  <Text color={changedCount > 0 ? THEME.accent : THEME.inkMuted}>
                    {rightBadge}
                  </Text>
                  <Text color={THEME.inkSubtle}> │</Text>
                </Box>
              </Box>
            );
          })}

          <Box justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Text color={THEME.inkMuted}>
                {truncateLine('↑/↓ select · Enter confirm · Esc cancel', innerWidth)}
              </Text>
            </Box>
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>
        </>
      ) : (
        <>
          <Box justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Text color={THEME.inkPrimary} bold>
                {truncateLine(`> ${selectedTurn.text}`, innerWidth)}
              </Text>
            </Box>
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>

          <Box justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              {canRestoreCode && confirmStats ? (
                <Text color={THEME.inkSecondary}>
                  {truncateLine(
                    `Restores +${confirmStats.insertions}/-${confirmStats.deletions} in ${summarizeFileList(confirmStats.filesChanged)}`,
                    innerWidth,
                  )}
                </Text>
              ) : (
                <Text color={wsCheck.ok ? THEME.inkMuted : THEME.warn}>
                  {truncateLine(
                    wsCheck.ok ? 'No code changes to restore.' : (wsCheck.reason ?? 'Code restore disabled.'),
                    innerWidth,
                  )}
                </Text>
              )}
            </Box>
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>

          {actionOptions.map((opt, i) => {
            const isSel = i === actionIdx;
            return (
              <Box key={opt.id} justifyContent="space-between" width={panelWidth}>
                <Box>
                  <Text color={THEME.inkSubtle}>│ </Text>
                  <Text color={isSel ? THEME.accent : THEME.inkMuted} bold={isSel}>
                    {isSel ? `▸ [${i + 1}] ` : `  [${i + 1}] `}
                  </Text>
                  <Text color={isSel ? THEME.inkPrimary : THEME.inkSecondary} bold={isSel}>
                    {truncateLine(opt.label, innerWidth - 6)}
                  </Text>
                </Box>
                <Text color={THEME.inkSubtle}> │</Text>
              </Box>
            );
          })}

          {canRestoreCode ? (
            <Box justifyContent="space-between" width={panelWidth}>
              <Box>
                <Text color={THEME.inkSubtle}>│ </Text>
                <Text color={THEME.warn}>
                  {truncateLine(
                    '⚠ Reverting does not affect files edited manually or via shell.',
                    innerWidth,
                  )}
                </Text>
              </Box>
              <Text color={THEME.inkSubtle}> │</Text>
            </Box>
          ) : null}

          {errorMsg ? (
            <Box justifyContent="space-between" width={panelWidth}>
              <Box>
                <Text color={THEME.inkSubtle}>│ </Text>
                <Text color={THEME.err}>{truncateLine(`Error: ${errorMsg}`, innerWidth)}</Text>
              </Box>
              <Text color={THEME.inkSubtle}> │</Text>
            </Box>
          ) : null}

          <Box justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Text color={THEME.inkMuted}>
                {truncateLine(
                  `↑/↓ choose · 1-${actionOptions.length} jump · Enter apply · Esc ${preselectedTurn ? 'cancel' : 'back'}`,
                  innerWidth,
                )}
              </Text>
            </Box>
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>
        </>
      )}

      <Text color={THEME.inkSubtle}>{'└' + '─'.repeat(Math.max(2, panelWidth - 2)) + '┘'}</Text>
    </Box>
  );
};
