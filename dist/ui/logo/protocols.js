import { hexToRgb, lerpRgb, THEME } from '../theme.js';
import { encodeTintedPng, loadTrimmedAlphaMap, resampleAlpha, } from './processor.js';
export const KITTY_CLEAR_IMAGES = '\x1b_Ga=d,d=A,q=2\x1b\\';
/** Encode a PNG buffer as chunked Kitty Graphics Protocol escape sequences. */
export function encodeKittyGraphics(pngBuf, cols, rows) {
    const b64 = pngBuf.toString('base64');
    const chunkSize = 4096;
    let out = '';
    for (let offset = 0; offset < b64.length; offset += chunkSize) {
        const chunk = b64.slice(offset, offset + chunkSize);
        const more = offset + chunkSize < b64.length ? 1 : 0;
        if (offset === 0) {
            out += `\x1b_Gf=100,a=T,q=2,c=${cols},r=${rows},m=${more};${chunk}\x1b\\`;
        }
        else {
            out += `\x1b_Gm=${more};${chunk}\x1b\\`;
        }
    }
    return out;
}
/** Encode a PNG buffer as an iTerm2 / WezTerm inline image sequence. */
export function encodeITerm2Image(pngBuf, cols, rows) {
    const b64 = pngBuf.toString('base64');
    return `\x1b]1337;File=inline=1;width=${cols};height=${rows};preserveAspectRatio=1:${b64}\x07`;
}
/**
 * Encode an alpha map into a 4-shade anti-aliased Sixel DCS stream.
 * Color register 0 is skipped (transparent background); registers 1..4 represent 25%..100% tint.
 */
export function encodeSixelImage(alphaMap, targetPxW, targetPxH, rgb) {
    const sampled = resampleAlpha(alphaMap, targetPxW, targetPxH);
    const bgRgb = hexToRgb('#0B0F17');
    const levels = [0.25, 0.5, 0.75, 1.0];
    let out = `\x1bP0;1q"1;1;${targetPxW};${targetPxH}`;
    for (let i = 0; i < levels.length; i++) {
        const [r, g, b] = lerpRgb(bgRgb, rgb, levels[i]);
        const rp = Math.round((r / 255) * 100);
        const gp = Math.round((g / 255) * 100);
        const bp = Math.round((b / 255) * 100);
        out += `#${i + 1};2;${rp};${gp};${bp}`;
    }
    const bandMask = new Uint8Array(targetPxW);
    for (let bandY = 0; bandY < targetPxH; bandY += 6) {
        let anyInBand = false;
        for (let colorIdx = 1; colorIdx <= 4; colorIdx++) {
            let hasColor = false;
            bandMask.fill(0);
            for (let x = 0; x < targetPxW; x++) {
                let bits = 0;
                for (let bit = 0; bit < 6; bit++) {
                    const y = bandY + bit;
                    if (y >= targetPxH)
                        break;
                    const a = sampled.alpha[y * targetPxW + x];
                    if (a < 32)
                        continue;
                    const bucket = Math.min(4, Math.max(1, Math.ceil((a / 255) * 4)));
                    if (bucket === colorIdx) {
                        bits |= 1 << bit;
                    }
                }
                if (bits !== 0) {
                    bandMask[x] = bits;
                    hasColor = true;
                    anyInBand = true;
                }
            }
            if (!hasColor)
                continue;
            out += `#${colorIdx}`;
            let x = 0;
            while (x < targetPxW) {
                const val = bandMask[x];
                let run = 1;
                while (x + run < targetPxW && bandMask[x + run] === val) {
                    run++;
                }
                const ch = String.fromCharCode(63 + val);
                if (run >= 4) {
                    out += `!${run}${ch}`;
                }
                else {
                    out += ch.repeat(run);
                }
                x += run;
            }
            out += '$';
        }
        if (!anyInBand) {
            out += '#1';
        }
        if (bandY + 6 < targetPxH) {
            out += '-';
        }
    }
    out += '\x1b\\';
    return out;
}
/**
 * Build a native terminal graphics escape sequence for the requested protocol and cell bounds.
 */
export function renderNativeLogoSequence(protocol, variant, cols, rows, rgb = hexToRgb(THEME.inkPrimary)) {
    const alphaMap = loadTrimmedAlphaMap(variant);
    const maxPxW = Math.min(960, Math.max(80, cols * 12));
    const pxW = maxPxW;
    const pxH = Math.max(24, Math.round(alphaMap.height * (pxW / alphaMap.width)));
    if (protocol === 'sixel') {
        const sixelPxW = Math.min(640, cols * 10);
        const sixelPxH = Math.max(24, Math.round(alphaMap.height * (sixelPxW / alphaMap.width)));
        return encodeSixelImage(alphaMap, sixelPxW, sixelPxH, rgb);
    }
    const pngBuf = encodeTintedPng(alphaMap, pxW, pxH, rgb);
    if (protocol === 'kitty') {
        return encodeKittyGraphics(pngBuf, cols, rows);
    }
    return encodeITerm2Image(pngBuf, cols, rows);
}
