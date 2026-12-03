import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export const MAX_COPY_LOOKBACK = 20;
export const DEFAULT_RESPONSE_FILENAME = 'response.md';
const DEFAULT_COPY_DIR = path.join(os.tmpdir(), 'orthogonalis');
function countLines(text) {
    if (!text)
        return 0;
    let count = 1;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10)
            count++;
    }
    return count;
}
/**
 * Single-pass line scanner extracting CommonMark fenced code blocks (``` or ~~~).
 * Handles longer outer fences wrapping shorter inner fences without AST allocation.
 */
export function extractCodeBlocks(markdown) {
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const blocks = [];
    let openChar = null;
    let openLen = 0;
    let openLang;
    let buf = [];
    for (const line of lines) {
        if (openChar === null) {
            const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
            if (openMatch) {
                const fence = openMatch[1];
                const rest = openMatch[2].trim();
                const fChar = fence[0];
                // CommonMark: backtick info strings cannot contain unescaped backticks.
                if (fChar === '`' && rest.includes('`'))
                    continue;
                openChar = fChar;
                openLen = fence.length;
                const langToken = rest ? rest.split(/\s+/)[0] : '';
                openLang = langToken || undefined;
                buf = [];
            }
            continue;
        }
        const trimmed = line.trim();
        const closeMatch = openChar === '`'
            ? trimmed.match(/^(`{3,})$/)
            : trimmed.match(/^(~{3,})$/);
        if (closeMatch && closeMatch[1].length >= openLen && /^[ ]{0,3}[`~]+[ ]*$/.test(line)) {
            const code = buf.join('\n');
            const firstNonEmpty = buf.find((l) => l.trim().length > 0)?.trim() ?? '(empty block)';
            blocks.push({
                code,
                lang: openLang,
                lineCount: buf.length,
                previewLine: firstNonEmpty,
            });
            openChar = null;
            openLen = 0;
            openLang = undefined;
            buf = [];
            continue;
        }
        buf.push(line);
    }
    return blocks;
}
/** Sanitize fenced language identifier into a safe filename extension. */
export function sanitizeLangExtension(lang) {
    if (!lang)
        return '.txt';
    const cleaned = lang.replace(/[^a-zA-Z0-9]/g, '');
    if (!cleaned || cleaned.toLowerCase() === 'plaintext')
        return '.txt';
    return `.${cleaned}`;
}
function isSkippableAssistantEntry(entry) {
    const trimmed = entry.text.trim();
    if (!trimmed)
        return true;
    if (trimmed === '(empty response)' || trimmed === '[Generation stopped by user]')
        return true;
    if (entry.activity?.summary === 'Request failed' && trimmed.startsWith('Error: '))
        return true;
    return false;
}
/** Collect recent non-empty assistant replies newest-first (index 0 = latest). */
export function collectRecentAssistantReplies(entries, maxLookback = MAX_COPY_LOOKBACK) {
    const out = [];
    for (let i = entries.length - 1; i >= 0 && out.length < maxLookback; i--) {
        const entry = entries[i];
        if (entry.role !== 'assistant' || isSkippableAssistantEntry(entry))
            continue;
        out.push(entry.text);
    }
    return out;
}
/** Parse `/copy [N|full]` or `/copy [N] full` arguments. */
export function parseCopyArgs(rawArg, availableCount) {
    const trimmed = rawArg.trim();
    if (!trimmed) {
        return { ok: true, age: 0, forceFull: false };
    }
    const tokens = trimmed.split(/\s+/);
    let forceFull = false;
    let numToken = null;
    for (const tok of tokens) {
        if (tok.toLowerCase() === 'full' && !forceFull) {
            forceFull = true;
        }
        else if (numToken === null) {
            numToken = tok;
        }
        else {
            return { ok: false, error: 'Usage: /copy [N|full] (1 = latest)' };
        }
    }
    let age = 0;
    if (numToken !== null) {
        const n = Number(numToken);
        if (!Number.isInteger(n) || n < 1) {
            return {
                ok: false,
                error: `Usage: /copy [N|full] where N is 1 (latest), 2, … Got "${trimmed}".`,
            };
        }
        if (n > availableCount) {
            return {
                ok: false,
                error: `Only ${availableCount} assistant ${availableCount === 1 ? 'message' : 'messages'} available to copy.`,
            };
        }
        age = n - 1;
    }
    return { ok: true, age, forceFull };
}
/** Format an OSC 52 clipboard escape sequence, wrapping for tmux/screen when attached. */
export function buildOsc52Sequence(text, env = process.env) {
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const raw = `\x1b]52;c;${b64}\x07`;
    if (env.TMUX) {
        return `\x1bPtmux;${raw.replaceAll('\x1b', '\x1b\x1b')}\x1b\\`;
    }
    if (env.STY) {
        return `\x1bP${raw}\x1b\\`;
    }
    return raw;
}
function runStdinCommand(cmd, args, input, timeoutMs = 3000) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (ok) => {
            if (settled)
                return;
            settled = true;
            resolve(ok);
        };
        try {
            const child = spawn(cmd, args, {
                stdio: ['pipe', 'ignore', 'ignore'],
                windowsHide: true,
            });
            const timer = setTimeout(() => {
                try {
                    child.kill();
                }
                catch {
                    // ignore
                }
                done(false);
            }, timeoutMs);
            child.on('error', () => {
                clearTimeout(timer);
                done(false);
            });
            child.on('close', (code) => {
                clearTimeout(timer);
                done(code === 0);
            });
            child.stdin?.on('error', () => {
                // ignore broken pipe errors
            });
            child.stdin?.end(input, 'utf8');
        }
        catch {
            done(false);
        }
    });
}
let cachedLinuxClipTool;
async function copyNativeClipboard(text) {
    if (process.env.SSH_CONNECTION)
        return false;
    switch (process.platform) {
        case 'win32': {
            const psScript = '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())';
            const psOk = await runStdinCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], text);
            if (psOk)
                return true;
            return runStdinCommand('clip', [], text);
        }
        case 'darwin':
            return runStdinCommand('pbcopy', [], text);
        case 'linux': {
            if (cachedLinuxClipTool === null)
                return false;
            if (cachedLinuxClipTool === 'wl-copy')
                return runStdinCommand('wl-copy', [], text);
            if (cachedLinuxClipTool === 'xclip') {
                return runStdinCommand('xclip', ['-selection', 'clipboard'], text);
            }
            if (cachedLinuxClipTool === 'xsel') {
                return runStdinCommand('xsel', ['--clipboard', '--input'], text);
            }
            if (await runStdinCommand('wl-copy', [], text)) {
                cachedLinuxClipTool = 'wl-copy';
                return true;
            }
            if (await runStdinCommand('xclip', ['-selection', 'clipboard'], text)) {
                cachedLinuxClipTool = 'xclip';
                return true;
            }
            if (await runStdinCommand('xsel', ['--clipboard', '--input'], text)) {
                cachedLinuxClipTool = 'xsel';
                return true;
            }
            cachedLinuxClipTool = null;
            return false;
        }
        default:
            return false;
    }
}
/** Write copied content to a deterministic temp file as reliable fallback or explicit `w` export. */
export async function writeCopyFallbackFile(text, filename, fallbackDir = DEFAULT_COPY_DIR) {
    const safeName = path.basename(filename) || DEFAULT_RESPONSE_FILENAME;
    const target = path.join(fallbackDir, safeName);
    await fs.promises.mkdir(fallbackDir, { recursive: true });
    await fs.promises.writeFile(target, text, 'utf8');
    return target;
}
/** Copy text via native clipboard + OSC 52 (+ tmux buffer when attached) and save temp fallback file. */
export async function copyTextToClipboard(text, filename = DEFAULT_RESPONSE_FILENAME, options) {
    const osc52 = buildOsc52Sequence(text);
    const [nativeOk, tmuxOk, fallbackPath] = await Promise.all([
        options?.skipNative ? Promise.resolve(false) : copyNativeClipboard(text),
        !options?.skipNative && process.env.TMUX
            ? runStdinCommand('tmux', process.env.LC_TERMINAL === 'iTerm2' ? ['load-buffer', '-'] : ['load-buffer', '-w', '-'], text)
            : Promise.resolve(false),
        writeCopyFallbackFile(text, filename, options?.fallbackDir).catch(() => null),
    ]);
    if (!options?.skipStdout && process.stdout?.writable) {
        try {
            process.stdout.write(osc52);
        }
        catch {
            // Ignore stdout write failures
        }
    }
    return {
        charCount: text.length,
        lineCount: countLines(text),
        fallbackPath,
        nativeOk: nativeOk || tmuxOk,
        osc52,
    };
}
