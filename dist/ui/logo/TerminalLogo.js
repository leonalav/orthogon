import { jsx as _jsx } from "react/jsx-runtime";
import { useEffect, useMemo } from 'react';
import { Box, Text, useStdout } from 'ink';
import { hexToRgb, THEME } from '../theme.js';
import { formatBrailleLines, renderBrailleGrid } from './braille.js';
import { KITTY_CLEAR_IMAGES, renderNativeLogoSequence } from './protocols.js';
export const TerminalLogo = ({ variant, cols, protocol, shimmerPhase, centerInViewport, }) => {
    const { stdout } = useStdout();
    const grid = useMemo(() => renderBrailleGrid(variant, cols), [variant, cols]);
    const brailleLines = useMemo(() => {
        if (protocol !== 'braille')
            return [];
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
                const seq = renderNativeLogoSequence(protocol, variant, grid.cols, grid.rows, hexToRgb(THEME.inkPrimary));
                if (protocol === 'kitty') {
                    stdout.write(KITTY_CLEAR_IMAGES);
                }
                stdout.write(`\x1b7\x1b[${startRow};${startCol}H${seq}\x1b8`);
            }
            catch {
                // Ignore graphics write errors on unsupported streams
            }
        }, 30);
        return () => {
            clearTimeout(timer);
            if (protocol === 'kitty') {
                try {
                    stdout.write(KITTY_CLEAR_IMAGES);
                }
                catch {
                    // Ignore cleanup errors
                }
            }
        };
    }, [protocol, variant, grid.cols, grid.rows, centerInViewport?.termCols, centerInViewport?.startRow, stdout]);
    if (protocol !== 'braille') {
        return _jsx(Box, { width: grid.cols, height: grid.rows });
    }
    return (_jsx(Box, { flexDirection: "column", width: grid.cols, height: grid.rows, children: brailleLines.map((line, idx) => (_jsx(Text, { children: line }, idx))) }));
};
