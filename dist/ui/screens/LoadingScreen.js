import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { getBootSteps } from '../../core/workspace.js';
import { renderBrailleGrid } from '../logo/braille.js';
import { TerminalLogo } from '../logo/TerminalLogo.js';
import { THEME } from '../theme.js';
import { Spinner } from '../components/Spinner.js';
export function selectLoadingLogo(termCols) {
    if (termCols >= 64) {
        return {
            variant: '1',
            cols: Math.max(46, Math.min(68, termCols - 12)),
        };
    }
    return {
        variant: '2',
        cols: Math.max(28, Math.min(44, termCols - 10)),
    };
}
export const LoadingScreen = ({ workspace, protocol, termCols, termRows, durationMs, hold = false, onComplete, }) => {
    const steps = useMemo(() => getBootSteps(workspace), [workspace]);
    const [progress, setProgress] = useState(hold ? 0.52 : 0.08);
    const [shimmerPhase, setShimmerPhase] = useState(-8);
    const { variant, cols } = useMemo(() => selectLoadingLogo(termCols), [termCols]);
    const grid = useMemo(() => renderBrailleGrid(variant, cols), [variant, cols]);
    const maxDiag = cols + grid.rows * 2 + 12;
    useInput((input, key) => {
        if (key.return || input === ' ') {
            onComplete();
        }
    }, { isActive: true });
    useEffect(() => {
        const shimmerTimer = setInterval(() => {
            setShimmerPhase((prev) => (prev > maxDiag ? -10 : prev + 3));
        }, 55);
        return () => clearInterval(shimmerTimer);
    }, [maxDiag]);
    useEffect(() => {
        if (hold)
            return;
        const started = Date.now();
        const tick = setInterval(() => {
            const elapsed = Date.now() - started;
            const ratio = Math.min(1, elapsed / Math.max(250, durationMs));
            setProgress(ratio);
            if (ratio >= 1) {
                clearInterval(tick);
                onComplete();
            }
        }, 50);
        return () => clearInterval(tick);
    }, [durationMs, hold, onComplete]);
    const stepIndex = Math.min(steps.length - 1, Math.floor(progress * steps.length));
    const barWidth = Math.max(22, Math.min(38, termCols - 16));
    const filled = Math.round(progress * barWidth);
    const empty = Math.max(0, barWidth - filled);
    const footerLeft = workspace.gitBranch
        ? `${workspace.displayPath} (${workspace.gitBranch})`
        : workspace.displayPath;
    const footerRight = hold
        ? 'v0.1.0 · Enter to continue'
        : 'v0.1.0';
    const centerContentRows = grid.rows + 4;
    const startRow = Math.max(2, Math.floor((termRows - 1 - centerContentRows) / 2) + 1);
    return (_jsxs(Box, { flexDirection: "column", width: termCols, height: Math.max(10, termRows - 1), children: [_jsxs(Box, { flexGrow: 1, flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 1, children: [_jsx(TerminalLogo, { variant: variant, cols: cols, protocol: protocol, shimmerPhase: shimmerPhase, centerInViewport: { termCols, startRow } }), _jsxs(Box, { flexDirection: "column", alignItems: "center", marginTop: 1, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: '━'.repeat(filled) }), _jsx(Text, { color: THEME.inkSubtle, children: '─'.repeat(empty) })] }), _jsxs(Box, { gap: 1, marginTop: 1, children: [_jsx(Spinner, {}), _jsx(Text, { color: THEME.inkSecondary, children: steps[stepIndex] })] })] })] }), _jsxs(Box, { justifyContent: "space-between", width: termCols, paddingX: 2, children: [_jsx(Text, { color: THEME.inkMuted, children: footerLeft }), _jsx(Text, { color: THEME.inkMuted, children: footerRight })] })] }));
};
