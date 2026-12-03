import React from 'react';
import { Box, Text, useInput } from 'ink';
import type { TreeNodeRole } from '../../core/orchestrator/events.js';
import type { FsmState, RunMode } from '../../core/orchestrator/schema.js';
import { THEME } from '../theme.js';

export interface InterruptResumeRequest {
  runId: string;
  mode: RunMode;
  role: TreeNodeRole;
  fsmState: FsmState;
  phaseId: string | null;
  error: string;
}

export interface InterruptResumeBarProps {
  request: InterruptResumeRequest;
  width: number;
  onRespond: (resume: boolean) => void;
}

function truncateLine(text: string, maxLen: number): string {
  if (maxLen <= 1) return '';
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return single.slice(0, maxLen - 1) + '…';
}

export const InterruptResumeBar: React.FC<InterruptResumeBarProps> = ({
  request,
  width,
  onRespond,
}) => {
  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = Math.max(24, panelWidth - 4);
  const roleLabel = request.role.toUpperCase();

  useInput(
    (input, key) => {
      if (key.return || input.toLowerCase() === 'y') {
        onRespond(true);
        return;
      }
      if (key.escape || input.toLowerCase() === 'n') {
        onRespond(false);
      }
    },
    { isActive: true },
  );

  return (
    <Box
      flexDirection="column"
      width={panelWidth}
      borderStyle="round"
      borderColor={THEME.warn}
      paddingX={1}
    >
      <Box justifyContent="space-between" width={innerWidth}>
        <Text color={THEME.warn} bold>
          {`⚠ AGENT INTERRUPTED · ${roleLabel} (/${request.mode})`}
        </Text>
        <Text color={THEME.inkMuted}>
          {request.phaseId ? `${request.fsmState} · ${request.phaseId}` : request.fsmState}
        </Text>
      </Box>

      <Text color={THEME.err}>
        {truncateLine(`Agent got interrupted: ${request.error}. Resume?`, innerWidth)}
      </Text>

      <Box justifyContent="space-between" width={innerWidth} marginTop={1}>
        <Text color={THEME.ok} bold>
          {`[Enter / y] Resume ${roleLabel}`}
        </Text>
        <Text color={THEME.inkMuted}>{`Run: ${request.runId}`}</Text>
        <Text color={THEME.err}>[Esc / n] Stop</Text>
      </Box>
    </Box>
  );
};
