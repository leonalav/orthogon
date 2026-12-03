import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { ApprovalRequest, ApprovalResponse } from '../../core/agent.js';
import { STEP_STYLES } from './ActivityBlock.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from './textEdit.js';
import { THEME } from '../theme.js';

export interface ApprovalBarProps {
  request: ApprovalRequest;
  width: number;
  onRespond: (response: ApprovalResponse) => void;
}

function truncateLine(text: string, maxLen: number): string {
  if (maxLen <= 1) return '';
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + '…';
}

export const ApprovalBar: React.FC<ApprovalBarProps> = ({
  request,
  width,
  onRespond,
}) => {
  const [feedbackMode, setFeedbackMode] = useState(false);
  const [feedbackEdit, setFeedbackEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);

  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = Math.max(20, panelWidth - 4);
  const style = STEP_STYLES[request.activityKind] ?? STEP_STYLES.run;

  useInput(
    (input, key) => {
      if (feedbackMode) {
        if (key.escape) {
          setFeedbackMode(false);
          setFeedbackEdit(EMPTY_TEXT_STATE);
          return;
        }
        if (key.return) {
          const msg = feedbackEdit.value.trim();
          onRespond(msg ? { action: 'reject', feedback: msg } : { action: 'reject' });
          return;
        }
        const next = applyTextKey(feedbackEdit, input, key);
        if (next !== null) setFeedbackEdit(next);
        return;
      }

      if (key.escape) {
        onRespond({ action: 'abort' });
        return;
      }
      if (key.return || input.toLowerCase() === 'y') {
        onRespond({ action: 'allow-once' });
        return;
      }
      if (input.toLowerCase() === 'a') {
        onRespond({
          action: 'allow-session',
          rule: request.suggestedSessionRule || `${request.toolName}:*`,
        });
        return;
      }
      if (input.toLowerCase() === 'n') {
        onRespond({ action: 'reject' });
        return;
      }
      if (input.toLowerCase() === 'f') {
        setFeedbackMode(true);
        setFeedbackEdit(EMPTY_TEXT_STATE);
      }
    },
    { isActive: true },
  );

  const headerTitle = `◈ APPROVAL · ${request.toolName}`;
  const targetText = truncateLine(request.preview.target, Math.max(12, innerWidth - headerTitle.length - 3));
  const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - targetText.length - 4);

  const showClassifierReason =
    request.source === 'classifier' ||
    request.source === 'circuit-breaker' ||
    request.source === 'guard';

  const maxRuleLen = Math.max(8, innerWidth - 52);
  const ruleLabel = request.suggestedSessionRule
    ? truncateLine(request.suggestedSessionRule, maxRuleLen)
    : `${request.toolName}:*`;

  return (
    <Box flexDirection="column" paddingX={1} width={safeWidth}>
      <Text>
        <Text color={THEME.inkSubtle}>┌─ </Text>
        <Text color={THEME.accent} bold>
          {headerTitle}
        </Text>
        <Text color={THEME.inkSubtle}>{' ' + '─'.repeat(dashes) + ' '}</Text>
        <Text color={style.color} bold>
          {targetText}
        </Text>
        <Text color={THEME.inkSubtle}> ─┐</Text>
      </Text>

      {request.preview.detail || request.preview.diffStats ? (
        <Box justifyContent="space-between" width={panelWidth}>
          <Box>
            <Text color={THEME.inkSubtle}>│ </Text>
            <Text color={THEME.inkSecondary}>
              {truncateLine(request.preview.detail ?? 'Action review', innerWidth - 16)}
            </Text>
          </Box>
          <Box gap={1}>
            {request.preview.diffStats ? (
              <Box gap={1}>
                <Text color={THEME.ok}>{`+${request.preview.diffStats.added}`}</Text>
                <Text color={THEME.err}>{`-${request.preview.diffStats.removed}`}</Text>
              </Box>
            ) : null}
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>
        </Box>
      ) : null}

      {showClassifierReason ? (
        <Box justifyContent="space-between" width={panelWidth}>
          <Box>
            <Text color={THEME.inkSubtle}>│ </Text>
            <Text color={THEME.warn}>
              {truncateLine(`⚠ ${request.reason}`, innerWidth)}
            </Text>
          </Box>
          <Text color={THEME.inkSubtle}> │</Text>
        </Box>
      ) : null}

      {request.preview.diffPreview?.slice(0, 6).map((line, i) => {
        const lineColor = line.startsWith('+')
          ? THEME.ok
          : line.startsWith('-')
            ? THEME.err
            : THEME.inkSecondary;
        return (
          <Box key={`diff-${i}`} justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Text color={lineColor}>{truncateLine(line, innerWidth)}</Text>
            </Box>
            <Text color={THEME.inkSubtle}> │</Text>
          </Box>
        );
      })}

      <Box justifyContent="space-between" width={panelWidth}>
        <Box>
          <Text color={THEME.inkSubtle}>│ </Text>
          {feedbackMode ? (
            <Box>
              <Text color={THEME.accent}>Feedback › </Text>
              <Text color={THEME.inkPrimary}>
                {truncateLine(feedbackEdit.value, Math.max(10, innerWidth - 28))}
              </Text>
              <Text inverse color={THEME.accent}>
                {' '}
              </Text>
              <Text color={THEME.inkMuted}> (Enter: send · Esc: back)</Text>
            </Box>
          ) : (
            <Text color={THEME.inkSecondary}>
              {truncateLine(
                `[y] Allow · [a] Always (${ruleLabel}) · [n] No · [f] Note · [Esc] Abort`,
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
