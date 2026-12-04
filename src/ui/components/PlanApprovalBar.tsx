import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type {
  PlanApprovalDecision,
  PlanApprovalRequest,
} from '../../core/orchestrator/engine.js';
import { THEME } from '../theme.js';
import { getMouseWheelDirection, useTerminalMouse } from '../terminalInput.js';
import { wrapInspectorLogLine } from './AgentInspectorView.js';
import { wrapComposerLines } from './Composer.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from './textEdit.js';

export interface PlanApprovalBarProps {
  request: PlanApprovalRequest;
  width: number;
  maxHeight?: number;
  onRespond: (decision: PlanApprovalDecision) => void;
}

export const PlanApprovalBar: React.FC<PlanApprovalBarProps> = ({
  request,
  width,
  maxHeight = 16,
  onRespond,
}) => {
  const [reviseMode, setReviseMode] = useState(false);
  const [feedbackEdit, setFeedbackEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [scrollOffset, setScrollOffset] = useState(0);

  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = Math.max(24, panelWidth - 4);
  const bodyHeight = Math.max(2, maxHeight - (reviseMode ? 10 : 8));
  const feedbackLines = wrapComposerLines(feedbackEdit.value, feedbackEdit.cursor, innerWidth - 3);
  const feedbackStart = Math.max(0, feedbackLines.cursorLineIdx - 1);
  const rows = useMemo(() => {
    const fallback = [
      request.plan.rationale,
      ...request.plan.phases.flatMap((ph) => [
        `${ph.phase_id}: ${ph.title}`,
        `Owned paths: ${ph.owned_paths.join(', ') || '(unrestricted)'}`,
        `Depends on: ${ph.depends_on.join(', ') || '(none)'}`,
        ph.spec_summary,
        ...ph.acceptance_criteria.map((c) => `Acceptance: ${c}`),
        ...ph.deterministic_checks.map((c) => `Check: ${c}`),
      ]),
      `Locked contracts: ${request.plan.locked_contract_paths.join(', ') || '(none)'}`,
      ...request.plan.integration_checks.map((c) => `Integration: ${c}`),
      ...request.plan.open_assumptions.map((a) => `Assumption: ${a}`),
    ].join('\n');
    const sections = [
      ...request.reviewerDefects.map((d) => ({
        text: `${request.reviewerExhausted ? '⚠ Reviewer unresolved' : 'Reviewer note'}: ${d}`,
        warning: true,
      })),
      { text: request.planMarkdown.trim() || fallback, warning: false },
    ];
    return sections.flatMap((section) => section.text.split(/\r?\n/).flatMap((line) =>
      wrapInspectorLogLine(line, innerWidth).map((text) => ({ text, warning: section.warning })),
    ));
  }, [request, innerWidth]);
  const maxScroll = Math.max(0, rows.length - bodyHeight);
  const offset = Math.min(scrollOffset, maxScroll);
  const scroll = (delta: number) =>
    setScrollOffset((prev) => Math.max(0, Math.min(maxScroll, prev + delta)));

  useEffect(() => {
    setScrollOffset(0);
    setReviseMode(false);
    setFeedbackEdit(EMPTY_TEXT_STATE);
  }, [request]);

  useTerminalMouse((ev) => {
    const direction = getMouseWheelDirection(ev);
    if (direction) scroll(direction === 'down' ? 3 : -3);
  });

  useInput(
    (input, key) => {
      // Leave unmodified arrows available for editing revision feedback.
      if (key.pageDown || (key.ctrl && input === 'd')) {
        scroll(bodyHeight);
        return;
      }
      if (key.pageUp || (key.ctrl && input === 'u')) {
        scroll(-bodyHeight);
        return;
      }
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

      if (key.downArrow) {
        scroll(1);
        return;
      }
      if (key.upArrow) {
        scroll(-1);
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
      <Box flexDirection="column" width={innerWidth}>
        <Text color={THEME.accentBright} bold>
          {`PLAN APPROVAL · /${request.mode} · ${request.plan.sizing_tier.toUpperCase()} · ${request.plan.phases.length} phases`}
        </Text>
        <Text color={THEME.inkMuted}>{request.runId}</Text>
      </Box>

      <Box flexDirection="column" height={bodyHeight} overflow="hidden">
        {rows.slice(offset, offset + bodyHeight).map((row, i) => (
          <Text key={offset + i} color={row.warning ? THEME.warn : THEME.inkSecondary}>
            {row.text || ' '}
          </Text>
        ))}
      </Box>
      <Text color={THEME.inkMuted}>
        {`${offset + 1}–${Math.min(rows.length, offset + bodyHeight)}/${rows.length} · ↑↓ PgUp/PgDn · Wheel`}
      </Text>

      {reviseMode ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={THEME.accent}>Revision feedback · Enter: send · Esc: back</Text>
          <Box flexDirection="column" height={2} overflow="hidden">
            {feedbackLines.lines.slice(feedbackStart, feedbackStart + 2).map((line, i) => (
              <Text key={feedbackStart + i} color={THEME.inkPrimary}>{`> ${line.text}`}</Text>
            ))}
          </Box>
        </Box>
      ) : (
        <Box justifyContent="space-between" width={innerWidth} marginTop={1}>
          <Text color={THEME.ok} bold>
            {innerWidth >= 84 ? '[Enter / a] Approve & Execute' : '[Enter/a] Approve'}
          </Text>
          <Text color={THEME.warn}>[r] Revise</Text>
          <Text color={THEME.err}>[Esc/c] Cancel</Text>
        </Box>
      )}
    </Box>
  );
};
