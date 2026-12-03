import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  type ChatSessionSummary,
  deleteSession,
  formatRelativeTime,
  listSessions,
} from '../../core/sessions.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { applyTextKey, type TextEditState } from '../components/textEdit.js';
import { THEME } from '../theme.js';

export interface ResumeScreenProps {
  currentSessionId: string;
  initialQuery?: string;
  termCols: number;
  termRows: number;
  onResume: (sessionId: string) => void;
  onNewSession: () => void;
  onCancel: () => void;
}

function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

export const ResumeScreen: React.FC<ResumeScreenProps> = ({
  currentSessionId,
  initialQuery = '',
  termCols,
  termRows,
  onResume,
  onNewSession,
  onCancel,
}) => {
  const [sessions, setSessions] = useState<ChatSessionSummary[]>(() => listSessions());
  const [cursor, setCursor] = useState(0);
  const [filterEdit, setFilterEdit] = useState<TextEditState>(() => ({
    value: initialQuery,
    cursor: initialQuery.length,
  }));
  const [isFiltering, setIsFiltering] = useState(false);

  const filtered = useMemo(() => {
    const q = filterEdit.value.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.modelId ? s.modelId.toLowerCase().includes(q) : false) ||
        s.workspacePath.toLowerCase().includes(q) ||
        s.previewText.toLowerCase().includes(q),
    );
  }, [filterEdit.value, sessions]);

  useEffect(() => {
    if (cursor >= filtered.length) {
      setCursor(Math.max(0, filtered.length - 1));
    }
  }, [cursor, filtered.length]);

  useInput(
    (input, key) => {
      if (isFiltering) {
        if (key.escape || key.return) {
          setIsFiltering(false);
          return;
        }
        const next = applyTextKey(filterEdit, input, key);
        if (next !== null) {
          setFilterEdit(next);
          setCursor(0);
        }
        return;
      }

      if (key.escape) {
        onCancel();
        return;
      }

      if (input === '/') {
        setIsFiltering(true);
        return;
      }

      if (input.toLowerCase() === 'n') {
        onNewSession();
        return;
      }

      if (filtered.length === 0) {
        if (key.return) onNewSession();
        return;
      }

      if (key.upArrow) {
        setCursor((c) => Math.max(0, c - 1));
        return;
      }

      if (key.downArrow) {
        setCursor((c) => Math.min(filtered.length - 1, c + 1));
        return;
      }

      if (key.return) {
        const chosen = filtered[cursor];
        if (chosen) onResume(chosen.id);
        return;
      }

      if (input.toLowerCase() === 'd' || key.backspace || key.delete) {
        const target = filtered[cursor];
        if (!target) return;
        deleteSession(target.id);
        setSessions(listSessions());
      }
    },
    { isActive: true },
  );

  const safeCols = Math.max(48, termCols);
  const rule = '─'.repeat(safeCols);
  const listWindow = Math.max(4, termRows - 14);
  const winStart = Math.max(
    0,
    Math.min(
      Math.max(0, filtered.length - listWindow),
      cursor - Math.floor(listWindow / 2),
    ),
  );
  const visible = filtered.slice(winStart, winStart + listWindow);
  const highlighted = filtered[cursor] ?? null;

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar
        rightLabel={`resume · ${sessions.length} saved`}
        width={safeCols}
      />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1} overflow="hidden">
        <Box justifyContent="space-between" width={safeCols - 4}>
          <Text color={THEME.inkPrimary} bold>
            Past Chat Sessions
          </Text>
          {isFiltering ? (
            <Box>
              <Text color={THEME.accent}>/ </Text>
              <Text color={THEME.inkPrimary}>{filterEdit.value}</Text>
              <Text inverse color={THEME.accent}>
                {' '}
              </Text>
            </Box>
          ) : filterEdit.value ? (
            <Text color={THEME.inkSecondary}>{`filter: "${filterEdit.value}"`}</Text>
          ) : (
            <Text color={THEME.inkMuted}>/ to search</Text>
          )}
        </Box>

        {filtered.length === 0 ? (
          <Box flexDirection="column" gap={1}>
            <Text color={THEME.inkSecondary}>
              {sessions.length === 0
                ? 'No saved chat sessions yet. Start chatting or press n for a new session.'
                : `No sessions matching "${filterEdit.value}".`}
            </Text>
            <Text color={THEME.accent}>Press n for a new chat, or Esc to go back.</Text>
          </Box>
        ) : (
          <Box flexDirection="column">
            {winStart > 0 ? (
              <Text color={THEME.inkMuted}>{`  ▲ ${winStart} more above`}</Text>
            ) : null}

            {visible.map((s, idx) => {
              const absIdx = winStart + idx;
              const focused = absIdx === cursor;
              const isCurrent = s.id === currentSessionId;
              const timeStr = formatRelativeTime(s.updatedAt);
              const modelStr = s.modelId ? truncateText(s.modelId, 18) : 'no-model';
              const meta = `${s.messageCount} msgs · ${modelStr} · ${timeStr}`;
              const maxTitleW = Math.max(16, safeCols - 4 - meta.length - 6);

              return (
                <Box key={s.id} justifyContent="space-between" width={safeCols - 4}>
                  <Box gap={1}>
                    <Text color={focused ? THEME.accent : THEME.inkMuted}>
                      {focused ? '›' : ' '}
                    </Text>
                    <Text color={isCurrent ? THEME.ok : THEME.inkMuted}>
                      {isCurrent ? '●' : '○'}
                    </Text>
                    <Text
                      color={focused ? THEME.accentBright : THEME.inkPrimary}
                      bold={focused || isCurrent}
                    >
                      {truncateText(s.title, maxTitleW)}
                    </Text>
                  </Box>
                  <Text color={THEME.inkMuted}>{meta}</Text>
                </Box>
              );
            })}

            {winStart + visible.length < filtered.length ? (
              <Text color={THEME.inkMuted}>
                {`  ▼ ${filtered.length - (winStart + visible.length)} more below`}
              </Text>
            ) : null}
          </Box>
        )}

        {highlighted ? (
          <Box flexDirection="column" marginTop={1}>
            <Text color={THEME.inkSubtle}>{'─'.repeat(Math.max(20, safeCols - 4))}</Text>
            <Text color={THEME.inkMuted}>
              {truncateText(
                `${highlighted.workspacePath}  ·  cost: $${highlighted.costUsd.toFixed(4)}`,
                safeCols - 4,
              )}
            </Text>
            <Text color={THEME.inkSecondary}>
              {truncateText(highlighted.previewText || '(empty)', safeCols - 4)}
            </Text>
          </Box>
        ) : null}
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          {isFiltering
            ? 'Type to filter · Enter/Esc: done'
            : '↑/↓: select · Enter: resume · /: search · d: delete · n: new · Esc: back'}
        </Text>
        <Text color={THEME.inkSecondary}>/resume</Text>
      </Box>
    </Box>
  );
};
