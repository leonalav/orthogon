import React, { useEffect, useMemo } from 'react';
import { Box, Text, useStdout } from 'ink';
import { hexToRgb, THEME } from '../theme.js';
import { formatBrailleLines, renderBrailleGrid } from './braille.js';
import type { ResolvedLogoProtocol } from './capabilities.js';
import type { LogoVariant } from './processor.js';
import { KITTY_CLEAR_IMAGES, renderNativeLogoSequence } from './protocols.js';

export interface TerminalLogoProps {
  variant: LogoVariant;
  cols: number;
  protocol: ResolvedLogoProtocol;
  shimmerPhase?: number;
  centerInViewport?: {
    termCols: number;
    startRow: number;
  };
}

export const TerminalLogo: React.FC<TerminalLogoProps> = ({
  variant,
  cols,
  protocol,
  shimmerPhase,
  centerInViewport,
}) => {
  const { stdout } = useStdout();
  const grid = useMemo(() => renderBrailleGrid(variant, cols), [variant, cols]);

  const brailleLines = useMemo(() => {
    if (protocol !== 'braille') return [];
    return formatBrailleLines(grid, { shimmerPhase });
  }, [protocol, grid, shimmerPhase]);

  useEffect(() => {
    if (protocol === 'braille' || !stdout || !stdout.isTTY) {
      return;
    }

    const termCols = centerInViewport?.termCols ?? stdout.columns ?? 80;
    const startCol = Math.max(1, Math.floor((termCols - grid.cols) / 2) + 1);
    const startRow = Math.max(1, centerInViewport?.startRow ?? 3);

    const timer = setTimeout(() => {
      try {
        const seq = renderNativeLogoSequence(
          protocol,
          variant,
          grid.cols,
          grid.rows,
          hexToRgb(THEME.inkPrimary),
        );
        if (protocol === 'kitty') {
          stdout.write(KITTY_CLEAR_IMAGES);
        }
        stdout.write(`\x1b7\x1b[${startRow};${startCol}H${seq}\x1b8`);
      } catch {
        // Ignore graphics write errors on unsupported streams
      }
    }, 30);

    return () => {
      clearTimeout(timer);
      if (protocol === 'kitty') {
        try {
          stdout.write(KITTY_CLEAR_IMAGES);
        } catch {
          // Ignore cleanup errors
        }
      }
    };
  }, [protocol, variant, grid.cols, grid.rows, centerInViewport?.termCols, centerInViewport?.startRow, stdout]);

  if (protocol !== 'braille') {
    return <Box width={grid.cols} height={grid.rows} />;
  }

  return (
    <Box flexDirection="column" width={grid.cols} height={grid.rows}>
      {brailleLines.map((line, idx) => (
        <Text key={idx}>{line}</Text>
      ))}
    </Box>
  );
};
