import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
const alphaCache = new Map();
/** Resolve a logo PNG path relative to the module directory, with cwd fallback. */
export function resolveLogoPath(variant) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
        path.resolve(here, '../../../logo', `${variant}.png`),
        path.resolve(here, '../../logo', `${variant}.png`),
        path.resolve(process.cwd(), 'logo', `${variant}.png`),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return candidates[0];
}
/**
 * Load a logo PNG, luminance-key its opaque white background to transparent alpha,
 * and crop tightly around the non-transparent strokes.
 */
export function loadTrimmedAlphaMap(variant) {
    const cached = alphaCache.get(variant);
    if (cached)
        return cached;
    const filePath = resolveLogoPath(variant);
    const raw = fs.readFileSync(filePath);
    const png = PNG.sync.read(raw);
    const { width, height, data } = png;
    const fullAlpha = new Uint8Array(width * height);
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            const r = data[idx];
            const g = data[idx + 1];
            const b = data[idx + 2];
            const srcA = data[idx + 3];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const lumaAlpha = Math.max(0, Math.min(255, Math.round((255 - lum) * 1.15)));
            const a = srcA < 255 ? Math.round((lumaAlpha * srcA) / 255) : lumaAlpha;
            fullAlpha[y * width + x] = a;
            if (a > 12) {
                if (x < minX)
                    minX = x;
                if (x > maxX)
                    maxX = x;
                if (y < minY)
                    minY = y;
                if (y > maxY)
                    maxY = y;
            }
        }
    }
    let result;
    if (maxX < minX || maxY < minY) {
        result = { width, height, alpha: fullAlpha };
    }
    else {
        const cropW = maxX - minX + 1;
        const cropH = maxY - minY + 1;
        const cropped = new Uint8Array(cropW * cropH);
        for (let y = 0; y < cropH; y++) {
            const srcRow = (minY + y) * width + minX;
            cropped.set(fullAlpha.subarray(srcRow, srcRow + cropW), y * cropW);
        }
        result = { width: cropW, height: cropH, alpha: cropped };
    }
    alphaCache.set(variant, result);
    return result;
}
/**
 * Area-averaging box downsampler (with bilinear fallback when upscaling) so thin
 * 45-degree diagonal strokes in 1.png and 3.png stay continuous without gaps.
 */
export function resampleAlpha(src, dstW, dstH) {
    const out = new Uint8Array(dstW * dstH);
    const scaleX = src.width / dstW;
    const scaleY = src.height / dstH;
    for (let dy = 0; dy < dstH; dy++) {
        const sy0 = dy * scaleY;
        const sy1 = Math.min(src.height, (dy + 1) * scaleY);
        const iy0 = Math.floor(sy0);
        const iy1 = Math.min(src.height - 1, Math.floor(Math.max(sy0, sy1 - 1e-6)));
        for (let dx = 0; dx < dstW; dx++) {
            const sx0 = dx * scaleX;
            const sx1 = Math.min(src.width, (dx + 1) * scaleX);
            const ix0 = Math.floor(sx0);
            const ix1 = Math.min(src.width - 1, Math.floor(Math.max(sx0, sx1 - 1e-6)));
            let sum = 0;
            let weightSum = 0;
            for (let sy = iy0; sy <= iy1; sy++) {
                const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
                const effWy = wy > 0 ? wy : 1;
                const rowOffset = sy * src.width;
                for (let sx = ix0; sx <= ix1; sx++) {
                    const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
                    const effWx = wx > 0 ? wx : 1;
                    const w = effWx * effWy;
                    sum += src.alpha[rowOffset + sx] * w;
                    weightSum += w;
                }
            }
            out[dy * dstW + dx] = weightSum > 0 ? Math.round(sum / weightSum) : 0;
        }
    }
    return { width: dstW, height: dstH, alpha: out };
}
/**
 * Render an alpha map into an RGBA PNG buffer tinted with `rgb` on a transparent background.
 */
export function encodeTintedPng(alphaMap, targetPxW, targetPxH, rgb) {
    const resampled = resampleAlpha(alphaMap, targetPxW, targetPxH);
    const png = new PNG({ width: targetPxW, height: targetPxH });
    const [r, g, b] = rgb;
    for (let i = 0; i < resampled.alpha.length; i++) {
        const idx = i * 4;
        png.data[idx] = r;
        png.data[idx + 1] = g;
        png.data[idx + 2] = b;
        png.data[idx + 3] = resampled.alpha[i];
    }
    return PNG.sync.write(png);
}
