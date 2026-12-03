import React from 'react';
import { Box, Text } from 'ink';
import { THEME } from '../theme.js';

export interface HeaderBarProps {
  leftLabel?: string;
  rightLabel: string;
  width: number;
}

export const HeaderBar: React.FC<HeaderBarProps> = ({
  leftLabel = 'ORTHOGONALIS',
  rightLabel,
  width,
}) => {
  const safeWidth = Math.max(20, width);
  const rule = '─'.repeat(safeWidth);

  return (
    <Box flexDirection="column" width={safeWidth}>
      <Box justifyContent="space-between" width={safeWidth} paddingX={1}>
        <Box gap={1}>
          <Text color={THEME.accent}>❖</Text>
          <Text color={THEME.inkPrimary} bold>
            {leftLabel}
          </Text>
        </Box>
        <Text color={THEME.inkSecondary}>{rightLabel}</Text>
      </Box>
      <Text color={THEME.inkSubtle}>{rule}</Text>
    </Box>
  );
};
