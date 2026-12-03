import { fgRgb, hexToRgb, lerpRgb, RESET, THEME } from '../theme.js';
import { loadTrimmedAlphaMap, resampleAlpha } from './processor.js';
const BRAILLE_BITS = [
    [0, 0, 0x01],
    [0, 1, 0x02],
    [0, 2, 0x04],
    [0, 3, 0x40],
    [1, 0, 0x08],
    [1, 1, 0x10],
    [1, 2, 0x20],
    [1, 3, 0x80],
];
const gridCache = new Map();
/**
 * Render a logo PNG into a 2x4-subpixel Unicode Braille grid at `cols` terminal columns.
 */
export function renderBrailleGrid(variant, cols, threshold = 62) {
    const safeCols = Math.max(8, Math.floor(cols));
    const key = `${variant}:${safeCols}:${threshold}`;
    const cached = gridCache.get(key);
    if (cached)
        return cached;
    const src = loadTrimmedAlphaMap(variant);
    const pxW = safeCols * 2;
    const rawPxH = Math.max(4, Math.round(src.height * (pxW / src.width)));
    const pxH = Math.ceil(rawPxH / 4) * 4;
    const rows = pxH / 4;
    const sampled = resampleAlpha(src, pxW, pxH);
    const cells = new Array(safeCols * rows);
    for (let row = 0; row < rows; row++) {
        const baseY = row * 4;
        for (let col = 0; col < safeCols; col++) {
            const baseX = col * 2;
            let code = 0x2800;
            let sum = 0;
            let activeDots = 0;
            for (const [dx, dy, bit] of BRAILLE_BITS) {
                const a = sampled.alpha[(baseY + dy) * pxW + (baseX + dx)];
                sum += a;
                if (a >= threshold) {
                    code |= bit;
                    activeDots++;
                }
            }
            cells[row * safeCols + col] = {
                char: String.fromCharCode(code),
                active: activeDots > 0,
                density: sum / (8 * 255),
            };
        }
    }
    const grid = { cols: safeCols, rows, cells };
    gridCache.set(key, grid);
    return grid;
}
/**
 * Format a BrailleGrid into ANSI 24-bit colored terminal lines, merging adjacent runs
 * of identical colors so terminal updates stay compact and flicker-free.
 */
export function formatBrailleLines(grid, options = {}) {
    const baseRgb = hexToRgb(options.baseHex ?? THEME.inkPrimary);
    const accentRgb = hexToRgb(options.accentHex ?? THEME.accent);
    const peakRgb = hexToRgb(options.peakHex ?? THEME.accentBright);
    const { shimmerPhase } = options;
    const lines = [];
    for (let row = 0; row < grid.rows; row++) {
        if (shimmerPhase === undefined) {
            const baseEsc = fgRgb(baseRgb);
            let rowStr = '';
            let inColor = false;
            for (let col = 0; col < grid.cols; col++) {
                const cell = grid.cells[row * grid.cols + col];
                if (cell.active) {
                    if (!inColor) {
                        rowStr += baseEsc;
                        inColor = true;
                    }
                    rowStr += cell.char;
                }
                else {
                    if (inColor) {
                        rowStr += RESET;
                        inColor = false;
                    }
                    rowStr += cell.char;
                }
            }
            if (inColor)
                rowStr += RESET;
            lines.push(rowStr);
            continue;
        }
        let rowStr = '';
        let activeEsc = null;
        for (let col = 0; col < grid.cols; col++) {
            const cell = grid.cells[row * grid.cols + col];
            if (!cell.active) {
                if (activeEsc !== null) {
                    rowStr += RESET;
                    activeEsc = null;
                }
                rowStr += cell.char;
                continue;
            }
            const diag = col + row * 2;
            const dist = Math.abs(diag - shimmerPhase);
            let rgb = baseRgb;
            if (dist <= 10) {
                const t = 1 - dist / 10;
                if (t < 0.65) {
                    rgb = lerpRgb(baseRgb, accentRgb, t / 0.65);
                }
                else {
                    rgb = lerpRgb(accentRgb, peakRgb, (t - 0.65) / 0.35);
                }
            }
            const esc = fgRgb(rgb);
            if (esc !== activeEsc) {
                rowStr += esc;
                activeEsc = esc;
            }
            rowStr += cell.char;
        }
        if (activeEsc !== null) {
            rowStr += RESET;
        }
        lines.push(rowStr);
    }
    return lines;
}
