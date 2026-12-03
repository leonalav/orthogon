import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type {
  PlanApprovalDecision,
  PlanApprovalRequest,
} from '../../core/orchestrator/engine.js';
import { THEME } from '../theme.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from './textEdit.js';

export interface PlanApprovalBarProps {
  request: PlanApprovalRequest;
  width: number;
  onRespond: (decision: PlanApprovalDecision) => void;
}

function truncateLine(text: string, maxLen: number): string {
  if (maxLen <= 1) return '';
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + '…';
}

export const PlanApprovalBar: React.FC<PlanApprovalBarProps> = ({
  request,
  width,
  onRespond,
}) => {
  const [reviseMode, setReviseMode] = useState(false);
  const [feedbackEdit, setFeedbackEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);

  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = Math.max(24, panelWidth - 4);

  useInput(
    (input, key) => {
      if (reviseMode) {
        if (key.escape) {
          setReviseMode(false);
          setFeedbackEdit(EMPTY_TEXT_STATE);
          return;
        }
        if (key.return) {
          const msg = feedbackEdit.value.trim();
          if (msg) {
            onRespond({ action: 'revise', feedback: msg });
          }
          return;
        }
        const next = applyTextKey(feedbackEdit, input, key);
        if (next !== null) setFeedbackEdit(next);
        return;
      }

      if (key.escape || input.toLowerCase() === 'c') {
        onRespond({ action: 'cancel' });
        return;
      }
      if (key.return || input.toLowerCase() === 'a' || input.toLowerCase() === 'y') {
        onRespond({ action: 'approve' });
        return;
      }
      if (input.toLowerCase() === 'r') {
        setReviseMode(true);
      }
    },
    { isActive: true },
  );

  return (
    <Box
      flexDirection="column"
      width={panelWidth}
      borderStyle="round"
      borderColor={request.reviewerExhausted ? THEME.warn : THEME.accent}
      paddingX={1}
    >
      <Box justifyContent="space-between" width={innerWidth}>
        <Text color={THEME.accentBright} bold>
          {`PLAN APPROVAL · /${request.mode} · Tier: ${request.plan.sizing_tier.toUpperCase()} (${request.plan.phases.length} phase${request.plan.phases.length === 1 ? '' : 's'})`}
        </Text>
        <Text color={THEME.inkMuted}>{request.runId}</Text>
      </Box>

      <Text color={THEME.inkSecondary}>
        {truncateLine(request.plan.rationale, innerWidth)}
      </Text>

      {request.plan.phases.slice(0, 5).map((ph) => (
        <Text key={ph.phase_id} color={THEME.inkPrimary}>
          {truncateLine(
            `  ${ph.phase_id}: ${ph.title} [${ph.owned_paths.slice(0, 3).join(', ') || 'scoped'}]`,
            innerWidth,
          )}
        </Text>
      ))}
      {request.plan.phases.length > 5 ? (
        <Text color={THEME.inkMuted}>{`  … +${request.plan.phases.length - 5} more phases`}</Text>
      ) : null}

      {request.reviewerExhausted && request.reviewerDefects.length > 0 ? (
        <Text color={THEME.warn}>
          {truncateLine(
            `⚠ Reviewer unresolved: ${request.reviewerDefects[0]}`,
            innerWidth,
          )}
        </Text>
      ) : null}

      {reviseMode ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={THEME.accent}>Revision feedback (Enter to send, Esc to back):</Text>
          <Text color={THEME.inkPrimary}>{`> ${feedbackEdit.value || ''}`}</Text>
        </Box>
      ) : (
        <Box justifyContent="space-between" width={innerWidth} marginTop={1}>
          <Text color={THEME.ok} bold>
            [Enter / a] Approve &amp; Execute
          </Text>
          <Text color={THEME.warn}>[r] Revise Plan</Text>
          <Text color={THEME.err}>[Esc / c] Cancel</Text>
        </Box>
      )}
    </Box>
  );
};
