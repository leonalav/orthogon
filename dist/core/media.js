import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandTilde } from './workspace.js';
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB raw cap
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
/** Detect supported image MIME type from magic header bytes. */
export function detectImageMediaType(buf) {
    if (buf.length < 4)
        return null;
    // PNG: 89 50 4E 47
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return 'image/png';
    }
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return 'image/jpeg';
    }
    // GIF: GIF8
    if (buf.length >= 6 && buf.toString('ascii', 0, 4) === 'GIF8') {
        return 'image/gif';
    }
    // WebP: RIFF....WEBP
    if (buf.length >= 12 &&
        buf.toString('ascii', 0, 4) === 'RIFF' &&
        buf.toString('ascii', 8, 12) === 'WEBP') {
        return 'image/webp';
    }
    return null;
}
/** Extract pixel width/height from PNG, GIF, WebP, or JPEG headers without native image libs. */
export function extractImageDimensions(buf, mediaType) {
    if (mediaType === 'image/png' && buf.length >= 24) {
        if (buf.toString('ascii', 12, 16) === 'IHDR') {
            const width = buf.readUInt32BE(16);
            const height = buf.readUInt32BE(20);
            if (width > 0 && height > 0)
                return { width, height };
        }
    }
    if (mediaType === 'image/gif' && buf.length >= 10) {
        const width = buf.readUInt16LE(6);
        const height = buf.readUInt16LE(8);
        if (width > 0 && height > 0)
            return { width, height };
    }
    if (mediaType === 'image/webp' && buf.length >= 30) {
        const chunk = buf.toString('ascii', 12, 16);
        if (chunk === 'VP8X' && buf.length >= 30) {
            const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
            const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
            return { width, height };
        }
        if (chunk === 'VP8L' && buf.length >= 25) {
            const b0 = buf[21];
            const b1 = buf[22];
            const b2 = buf[23];
            const b3 = buf[24];
            const width = 1 + (((b1 & 0x3f) << 8) | b0);
            const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
            return { width, height };
        }
    }
    if (mediaType === 'image/jpeg') {
        let i = 2;
        while (i + 8 < buf.length) {
            if (buf[i] !== 0xff) {
                i++;
                continue;
            }
            const marker = buf[i + 1];
            if (marker === 0xd9 || marker === 0xda)
                break;
            if (i + 3 >= buf.length)
                break;
            const segLen = buf.readUInt16BE(i + 2);
            if ((marker >= 0xc0 && marker <= 0xc3) ||
                (marker >= 0xc5 && marker <= 0xc7) ||
                (marker >= 0xc9 && marker <= 0xcb) ||
                (marker >= 0xcd && marker <= 0xcf)) {
                if (i + 8 < buf.length) {
                    const height = buf.readUInt16BE(i + 5);
                    const width = buf.readUInt16BE(i + 7);
                    if (width > 0 && height > 0)
                        return { width, height };
                }
                break;
            }
            i += 2 + Math.max(2, segLen);
        }
    }
    return undefined;
}
/** Build a MediaAttachment from raw image bytes. */
export function createImageAttachmentFromBuffer(buf, options) {
    const maxBytes = options?.maxBytes ?? MAX_IMAGE_BYTES;
    if (buf.length === 0) {
        throw new Error('Image buffer is empty.');
    }
    if (buf.length > maxBytes) {
        throw new Error(`Image size (${(buf.length / (1024 * 1024)).toFixed(1)} MB) exceeds ${(maxBytes / (1024 * 1024)).toFixed(1)} MB limit.`);
    }
    const mediaType = detectImageMediaType(buf);
    if (!mediaType) {
        throw new Error('File is not a supported image format (PNG, JPEG, GIF, WebP).');
    }
    const dims = extractImageDimensions(buf, mediaType);
    return {
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: 'image',
        mediaType,
        label: options?.label || `clipboard.${mediaType.split('/')[1]}`,
        sizeBytes: buf.length,
        base64: buf.toString('base64'),
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        ...(options?.sourcePath ? { sourcePath: options.sourcePath } : {}),
    };
}
/** Build a PDF MediaAttachment from a local `.pdf` file. */
export function readPdfFromPath(absPath, maxBytes = 10 * 1024 * 1024) {
    const st = fs.statSync(absPath);
    if (!st.isFile())
        throw new Error('PDF attachment must be a regular file.');
    if (st.size === 0)
        throw new Error('PDF file is empty.');
    if (st.size > maxBytes) {
        throw new Error(`PDF size (${(st.size / (1024 * 1024)).toFixed(1)} MB) exceeds ${(maxBytes / (1024 * 1024)).toFixed(1)} MB limit.`);
    }
    const buf = fs.readFileSync(absPath);
    if (!buf.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
        throw new Error('File does not contain a PDF header.');
    }
    return {
        id: 'pdf-' + randomUUID(),
        kind: 'document',
        mediaType: 'application/pdf',
        label: path.basename(absPath),
        sizeBytes: buf.length,
        base64: buf.toString('base64'),
        sourcePath: absPath,
    };
}
/** Read an image file from disk into a base64 MediaAttachment. */
export function readImageFromPath(rawPath, cwd = process.cwd(), maxBytes = MAX_IMAGE_BYTES) {
    const cleaned = rawPath.trim().replace(/^["']|["']$/g, '');
    if (!cleaned)
        throw new Error('Empty image path.');
    const expanded = expandTilde(cleaned);
    const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
    if (!fs.existsSync(abs)) {
        throw new Error(`Image file not found: ${abs}`);
    }
    const st = fs.statSync(abs);
    if (!st.isFile()) {
        throw new Error(`Not a file: ${abs}`);
    }
    if (st.size > maxBytes) {
        throw new Error(`Image size (${(st.size / (1024 * 1024)).toFixed(1)} MB) exceeds ${(maxBytes / (1024 * 1024)).toFixed(1)} MB limit.`);
    }
    const buf = fs.readFileSync(abs);
    return createImageAttachmentFromBuffer(buf, {
        label: path.basename(abs),
        sourcePath: abs,
        maxBytes,
    });
}
/** Check whether a raw clipboard string points to an existing local image file. */
export function tryExtractImagePathFromText(raw, cwd = process.cwd()) {
    const cleaned = raw.trim().replace(/^["']|["']$/g, '');
    if (!cleaned || cleaned.includes('\n'))
        return null;
    const ext = path.extname(cleaned).toLowerCase();
    if (!IMAGE_EXTS.has(ext))
        return null;
    try {
        const expanded = expandTilde(cleaned);
        const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile())
            return abs;
    }
    catch {
        return null;
    }
    return null;
}
export function readAttachmentFromPath(raw, cwd = process.cwd()) {
    const candidate = raw.trim().replace(/^["']|["']$/g, '');
    if (!candidate || /[\r\n]/.test(candidate))
        return null;
    if (path.extname(candidate).toLowerCase() === '.pdf') {
        const file = path.resolve(cwd, expandTilde(candidate));
        return fs.existsSync(file) ? readPdfFromPath(file) : null;
    }
    const image = tryExtractImagePathFromText(raw, cwd);
    return image ? readImageFromPath(image, cwd) : null;
}
export function toAttachmentSummary(a) {
    const { base64: _omitted, ...summary } = a;
    return summary;
}
export function formatAttachmentChip(a, index) {
    const dims = a.width && a.height ? ` · ${a.width}x${a.height}` : '';
    const kb = Math.max(1, Math.round(a.sizeBytes / 1024));
    if (a.kind === 'document')
        return 'PDF #' + (index + 1) + ' · ' + a.label + ' · ' + kb + ' KB';
    return `[Image #${index + 1}${dims} · ${kb} KB]`;
}
function runCommandCapture(cmd, args, timeoutMs = 5000) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (code, stdout) => {
            if (settled)
                return;
            settled = true;
            resolve({ code, stdout });
        };
        try {
            const child = spawn(cmd, args, {
                stdio: ['ignore', 'pipe', 'ignore'],
                windowsHide: true,
            });
            const chunks = [];
            child.stdout?.on('data', (c) => chunks.push(c));
            const timer = setTimeout(() => {
                try {
                    child.kill();
                }
                catch {
                    // ignore
                }
                done(1, Buffer.alloc(0));
            }, timeoutMs);
            child.on('error', () => {
                clearTimeout(timer);
                done(1, Buffer.alloc(0));
            });
            child.on('close', (code) => {
                clearTimeout(timer);
                done(code ?? 1, Buffer.concat(chunks));
            });
        }
        catch {
            done(1, Buffer.alloc(0));
        }
    });
}
/**
 * Capture an image from the OS clipboard (Windows PowerShell WinForms/Get-Clipboard,
 * macOS osascript, Linux wl-paste/xclip), falling back to copied image file paths.
 */
export async function readAttachmentFromClipboard(cwd = process.cwd()) {
    const tempShot = path.join(os.tmpdir(), `orthogon_clip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`);
    try {
        if (process.platform === 'win32') {
            const escapedTemp = tempShot.replace(/'/g, "''");
            const psScript = [
                'Add-Type -AssemblyName System.Windows.Forms',
                'Add-Type -AssemblyName System.Drawing',
                '$img = [System.Windows.Forms.Clipboard]::GetImage()',
                'if ($img -ne $null) {',
                `  $img.Save('${escapedTemp}', [System.Drawing.Imaging.ImageFormat]::Png)`,
                '  Write-Output "IMAGE"',
                '  exit 0',
                '}',
                '$files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
                'if ($files -ne $null -and $files.Count -gt 0) {',
                '  Write-Output ("FILE:" + $files[0])',
                '  exit 0',
                '}',
                '$txt = [System.Windows.Forms.Clipboard]::GetText()',
                'if ($txt) { Write-Output ("TEXT:" + $txt.Trim()) }',
            ].join('; ');
            const res = await runCommandCapture('powershell.exe', [
                '-NoProfile',
                '-NonInteractive',
                '-STA',
                '-Command',
                psScript,
            ]);
            const out = res.stdout.toString('utf8').trim();
            if (out === 'IMAGE' && fs.existsSync(tempShot)) {
                const buf = fs.readFileSync(tempShot);
                return {
                    ok: true,
                    attachment: createImageAttachmentFromBuffer(buf, { label: 'clipboard.png' }),
                };
            }
            const pathCandidate = out.startsWith('FILE:')
                ? out.slice(5)
                : out.startsWith('TEXT:')
                    ? out.slice(5)
                    : '';
            const attachment = readAttachmentFromPath(pathCandidate, cwd);
            if (attachment) {
                return { ok: true, attachment };
            }
            return {
                ok: false,
                reason: 'Copy a screenshot or a PDF or image file path, then press Alt+V.',
            };
        }
        if (process.platform === 'darwin') {
            const saveRes = await runCommandCapture('osascript', [
                '-e',
                `set png_data to (the clipboard as «class PNGf»)` +
                    ` \n set fp to open for access POSIX file "${tempShot}" with write permission` +
                    ` \n write png_data to fp \n close access fp`,
            ]);
            if (saveRes.code === 0 && fs.existsSync(tempShot)) {
                const buf = fs.readFileSync(tempShot);
                return {
                    ok: true,
                    attachment: createImageAttachmentFromBuffer(buf, { label: 'clipboard.png' }),
                };
            }
            const furlRes = await runCommandCapture('osascript', [
                '-e',
                'get POSIX path of (the clipboard as «class furl»)',
            ]);
            if (furlRes.code === 0) {
                const attachment = readAttachmentFromPath(furlRes.stdout.toString('utf8'), cwd);
                if (attachment)
                    return { ok: true, attachment };
            }
            const text = await runCommandCapture('pbpaste', []);
            const attachment = readAttachmentFromPath(text.stdout.toString('utf8'), cwd);
            if (attachment)
                return { ok: true, attachment };
            return {
                ok: false,
                reason: 'No image or PDF path found in clipboard.',
            };
        }
        // Linux (Wayland wl-paste then X11 xclip)
        for (const [cmd, args] of [
            ['wl-paste', ['--type', 'image/png']],
            ['xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']],
        ]) {
            const r = await runCommandCapture(cmd, [...args]);
            if (r.code === 0 && detectImageMediaType(r.stdout)) {
                return {
                    ok: true,
                    attachment: createImageAttachmentFromBuffer(r.stdout, { label: 'clipboard.png' }),
                };
            }
        }
        for (const [cmd, args] of [
            ['wl-paste', ['--type', 'text/plain']],
            ['xclip', ['-selection', 'clipboard', '-t', 'text/plain', '-o']],
        ]) {
            const text = await runCommandCapture(cmd, [...args]);
            const attachment = readAttachmentFromPath(text.stdout.toString('utf8'), cwd);
            if (attachment)
                return { ok: true, attachment };
        }
        return { ok: false, reason: 'No image or PDF path found in clipboard.' };
    }
    catch (err) {
        return {
            ok: false,
            reason: err instanceof Error ? err.message : 'Failed to read clipboard attachment.',
        };
    }
    finally {
        try {
            if (fs.existsSync(tempShot))
                fs.unlinkSync(tempShot);
        }
        catch {
            // ignore temp cleanup failure
        }
    }
}
