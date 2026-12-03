import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { AskUserRequest, AskUserResponse } from '../../core/tools/types.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from './textEdit.js';
import { THEME } from '../theme.js';

export interface QuestionBarProps {
  request: AskUserRequest;
  width: number;
  onRespond: (response: AskUserResponse) => void;
}

function truncateLine(text: string, maxLen: number): string {
  if (maxLen <= 1) return '';
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + '…';
}

export const QuestionBar: React.FC<QuestionBarProps> = ({
  request,
  width,
  onRespond,
}) => {
  const [cursor, setCursor] = useState(0);
  const [selectedSet, setSelectedSet] = useState<Set<number>>(() => new Set());
  const [customMode, setCustomMode] = useState(false);
  const [customEdit, setCustomEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);

  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = Math.max(20, panelWidth - 4);
  const options = request.options.length > 0 ? request.options : ['Yes', 'No'];

  useInput(
    (input, key) => {
      if (customMode) {
        if (key.escape) {
          setCustomMode(false);
          setCustomEdit(EMPTY_TEXT_STATE);
          return;
        }
        if (key.return) {
          const text = customEdit.value.trim();
          const chosen = Array.from(selectedSet)
            .sort((a, b) => a - b)
            .map((i) => options[i])
            .filter(Boolean);
          onRespond({
            selected: chosen,
            ...(text ? { customText: text } : {}),
          });
          return;
        }
        const next = applyTextKey(customEdit, input, key);
        if (next !== null) setCustomEdit(next);
        return;
      }

      if (key.escape) {
        onRespond({ selected: [], cancelled: true });
        return;
      }
      if (key.upArrow) {
        setCursor((prev) => (prev - 1 + options.length) % options.length);
        return;
      }
      if (key.downArrow) {
        setCursor((prev) => (prev + 1) % options.length);
        return;
      }
      if (input === ' ' && request.multiSelect) {
        setSelectedSet((prev) => {
          const next = new Set(prev);
          if (next.has(cursor)) next.delete(cursor);
          else next.add(cursor);
          return next;
        });
        return;
      }
      if (input.toLowerCase() === 'o') {
        setCustomMode(true);
        setCustomEdit(EMPTY_TEXT_STATE);
        return;
      }
      if (key.return) {
        if (request.multiSelect) {
          const chosen = Array.from(selectedSet)
            .sort((a, b) => a - b)
            .map((i) => options[i])
            .filter(Boolean);
          onRespond({
            selected: chosen.length > 0 ? chosen : [options[cursor]],
          });
        } else {
          onRespond({ selected: [options[cursor]] });
        }
      }
    },
    { isActive: true },
  );

  const headerTitle = '◌ QUESTION';
  const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - 2);

  return (
    <Box flexDirection="column" paddingX={1} width={safeWidth}>
      <Text>
        <Text color={THEME.inkSubtle}>┌─ </Text>
        <Text color={THEME.accent} bold>
          {headerTitle}
        </Text>
        <Text color={THEME.inkSubtle}>{' ' + '─'.repeat(dashes) + '─┐'}</Text>
      </Text>

      <Box justifyContent="space-between" width={panelWidth}>
        <Box>
          <Text color={THEME.inkSubtle}>│ </Text>
          <Text color={THEME.inkPrimary} bold>
            {truncateLine(request.question, innerWidth)}
          </Text>
        </Box>
        <Text color={THEME.inkSubtle}> │</Text>
      </Box>

      {options.map((opt, idx) => {
        const isCur = idx === cursor;
        const isChecked = request.multiSelect ? selectedSet.has(idx) : isCur;
        const marker = request.multiSelect
          ? isChecked
            ? '[✓]'
            : '[ ]'
          : isCur
            ? '▸'
            : ' ';
        return (
          <Box key={`opt-${idx}`} justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Text color={isCur ? THEME.accent : THEME.inkSecondary} bold={isCur}>
                {truncateLine(`${marker} ${opt}`, innerWidth)}
              </Text>
            </Box>
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>
        );
      })}

      <Box justifyContent="space-between" width={panelWidth}>
        <Box>
          <Text color={THEME.inkSubtle}>│ </Text>
          {customMode ? (
            <Box>
              <Text color={THEME.accent}>Other › </Text>
              <Text color={THEME.inkPrimary}>
                {truncateLine(customEdit.value, Math.max(10, innerWidth - 28))}
              </Text>
              <Text inverse color={THEME.accent}>
                {' '}
              </Text>
              <Text color={THEME.inkMuted}> (Enter: send · Esc: back)</Text>
            </Box>
          ) : (
            <Text color={THEME.inkMuted}>
              {truncateLine(
                request.multiSelect
                  ? '↑/↓ move · Space toggle · Enter submit · [o] Other · Esc cancel'
                  : '↑/↓ move · Enter select · [o] Other · Esc cancel',
                innerWidth,
              )}
            </Text>
          )}
        </Box>
        <Text color={THEME.inkSubtle}> │</Text>
      </Box>

      <Text color={THEME.inkSubtle}>{'└' + '─'.repeat(Math.max(2, panelWidth - 2)) + '┘'}</Text>
    </Box>
  );
};
