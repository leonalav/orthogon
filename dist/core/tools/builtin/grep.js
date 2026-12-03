import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { quotePosixShell } from '../../sshTransport.js';
import { resolveToolPath, toDisplayRelPath } from '../paths.js';
import { globToRegExp } from './glob.js';
const DEFAULT_GREP_LIMIT = 200;
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCANNED_FILES = 1500;
const SKIP_DIRS = new Set([
    '.git',
    'node_modules',
    'dist',
    '.next',
    'build',
    'coverage',
    '.cache',
    '.turbo',
    '.venv',
    'venv',
    '__pycache__',
    'target',
]);
function escapeRegExp(raw) {
    return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function isLikelyBinary(buf) {
    const sampleLen = Math.min(buf.length, 4096);
    for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0)
            return true;
    }
    return false;
}
/** Pure-Node text search fallback when `rg` is unavailable. */
export function pureNodeGrep(targetPath, opts) {
    const limit = opts.limit ?? DEFAULT_GREP_LIMIT;
    const ctxLines = Math.max(0, opts.contextLines ?? 0);
    const flags = opts.caseInsensitive ? 'i' : '';
    const regex = new RegExp(opts.literal ? escapeRegExp(opts.pattern) : opts.pattern, flags);
    const globMatcher = opts.glob
        ? globToRegExp(!opts.glob.includes('/') && !opts.glob.startsWith('**')
            ? `**/${opts.glob}`
            : opts.glob)
        : null;
    const stat = fs.statSync(targetPath);
    const filesToScan = [];
    if (stat.isFile()) {
        filesToScan.push(targetPath);
    }
    else {
        const queue = [targetPath];
        while (queue.length > 0) {
            const dir = queue.shift();
            let entries;
            try {
                entries = fs.readdirSync(dir, { withFileTypes: true });
            }
            catch {
                continue;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (entry.isDirectory()) {
                    if (!SKIP_DIRS.has(entry.name)) {
                        queue.push(path.join(dir, entry.name));
                    }
                    continue;
                }
                if (!entry.isFile())
                    continue;
                const full = path.join(dir, entry.name);
                const rel = path.relative(targetPath, full).split(path.sep).join('/');
                if (globMatcher && !globMatcher.test(rel))
                    continue;
                filesToScan.push(full);
            }
        }
    }
    const outLines = [];
    let matchCount = 0;
    let truncated = false;
    for (const file of filesToScan) {
        let fileStat;
        try {
            fileStat = fs.statSync(file);
        }
        catch {
            continue;
        }
        if (fileStat.size > MAX_SCAN_FILE_BYTES)
            continue;
        let buf;
        try {
            buf = fs.readFileSync(file);
        }
        catch {
            continue;
        }
        if (isLikelyBinary(buf))
            continue;
        const rel = stat.isFile()
            ? path.basename(file)
            : path.relative(targetPath, file).split(path.sep).join('/');
        const textLines = buf.toString('utf8').split(/\r?\n/);
        const matchedLineNums = new Set();
        for (let i = 0; i < textLines.length; i++) {
            regex.lastIndex = 0;
            if (regex.test(textLines[i])) {
                matchCount++;
                matchedLineNums.add(i);
                if (matchCount >= limit) {
                    truncated = true;
                    break;
                }
            }
        }
        if (matchedLineNums.size > 0) {
            const included = new Set();
            for (const idx of matchedLineNums) {
                const from = Math.max(0, idx - ctxLines);
                const to = Math.min(textLines.length - 1, idx + ctxLines);
                for (let j = from; j <= to; j++)
                    included.add(j);
            }
            const sortedIdx = Array.from(included).sort((a, b) => a - b);
            for (const idx of sortedIdx) {
                const sep = matchedLineNums.has(idx) ? ':' : '-';
                outLines.push(`${rel}${sep}${idx + 1}${sep}${textLines[idx]}`);
            }
        }
        if (truncated)
            break;
    }
    return { lines: outLines, matchCount, truncated };
}
/** Non-blocking async text search fallback yielding periodically to the event loop. */
export async function pureNodeGrepAsync(targetPath, opts, signal) {
    const limit = opts.limit ?? DEFAULT_GREP_LIMIT;
    const ctxLines = Math.max(0, opts.contextLines ?? 0);
    const flags = opts.caseInsensitive ? 'i' : '';
    const regex = new RegExp(opts.literal ? escapeRegExp(opts.pattern) : opts.pattern, flags);
    const globMatcher = opts.glob
        ? globToRegExp(!opts.glob.includes('/') && !opts.glob.startsWith('**')
            ? `**/${opts.glob}`
            : opts.glob)
        : null;
    const stat = await fs.promises.stat(targetPath);
    const filesToScan = [];
    if (stat.isFile()) {
        filesToScan.push(targetPath);
    }
    else {
        const queue = [targetPath];
        let walked = 0;
        while (queue.length > 0 && filesToScan.length < MAX_SCANNED_FILES) {
            if (signal?.aborted)
                break;
            const dir = queue.shift();
            let entries;
            try {
                entries = await fs.promises.readdir(dir, { withFileTypes: true });
            }
            catch {
                continue;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                walked++;
                if (walked % 60 === 0)
                    await new Promise((r) => setImmediate(r));
                if (entry.isDirectory()) {
                    if (!SKIP_DIRS.has(entry.name)) {
                        queue.push(path.join(dir, entry.name));
                    }
                    continue;
                }
                if (!entry.isFile())
                    continue;
                const full = path.join(dir, entry.name);
                const rel = path.relative(targetPath, full).split(path.sep).join('/');
                if (globMatcher && !globMatcher.test(rel))
                    continue;
                filesToScan.push(full);
                if (filesToScan.length >= MAX_SCANNED_FILES)
                    break;
            }
        }
    }
    const outLines = [];
    let matchCount = 0;
    let truncated = filesToScan.length >= MAX_SCANNED_FILES;
    for (let fi = 0; fi < filesToScan.length; fi++) {
        if (signal?.aborted)
            break;
        if (fi % 25 === 0)
            await new Promise((r) => setImmediate(r));
        const file = filesToScan[fi];
        let fileStat;
        try {
            fileStat = await fs.promises.stat(file);
        }
        catch {
            continue;
        }
        if (fileStat.size > MAX_SCAN_FILE_BYTES)
            continue;
        let buf;
        try {
            buf = await fs.promises.readFile(file);
        }
        catch {
            continue;
        }
        if (isLikelyBinary(buf))
            continue;
        const rel = stat.isFile()
            ? path.basename(file)
            : path.relative(targetPath, file).split(path.sep).join('/');
        const textLines = buf.toString('utf8').split(/\r?\n/);
        const matchedLineNums = new Set();
        for (let i = 0; i < textLines.length; i++) {
            regex.lastIndex = 0;
            if (regex.test(textLines[i])) {
                matchCount++;
                matchedLineNums.add(i);
                if (matchCount >= limit) {
                    truncated = true;
                    break;
                }
            }
        }
        if (matchedLineNums.size > 0) {
            const included = new Set();
            for (const idx of matchedLineNums) {
                const from = Math.max(0, idx - ctxLines);
                const to = Math.min(textLines.length - 1, idx + ctxLines);
                for (let j = from; j <= to; j++)
                    included.add(j);
            }
            const sortedIdx = Array.from(included).sort((a, b) => a - b);
            for (const idx of sortedIdx) {
                const sep = matchedLineNums.has(idx) ? ':' : '-';
                outLines.push(`${rel}${sep}${idx + 1}${sep}${textLines[idx]}`);
            }
        }
        if (truncated)
            break;
    }
    return { lines: outLines, matchCount, truncated };
}
function tryRipgrepGrep(targetPath, opts, signal) {
    return new Promise((resolve) => {
        const limit = opts.limit ?? DEFAULT_GREP_LIMIT;
        const args = ['--line-number', '--no-heading', '--color', 'never'];
        if (opts.caseInsensitive)
            args.push('-i');
        if (opts.literal)
            args.push('-F');
        if (typeof opts.contextLines === 'number' && opts.contextLines > 0) {
            args.push('-C', String(Math.min(10, Math.trunc(opts.contextLines))));
        }
        if (opts.glob)
            args.push('--glob', opts.glob);
        args.push('--', opts.pattern, '.');
        const isFile = fs.statSync(targetPath).isFile();
        const cwd = isFile ? path.dirname(targetPath) : targetPath;
        if (isFile) {
            args[args.length - 1] = path.basename(targetPath);
        }
        let settled = false;
        let truncated = false;
        const lines = [];
        let remainder = '';
        const child = spawn('rg', args, {
            cwd,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        const done = (res) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve(res);
        };
        const onAbort = () => {
            try {
                child.kill();
            }
            catch {
                // ignore
            }
            done({ ok: true, lines, truncated });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
            try {
                child.kill();
            }
            catch {
                // ignore
            }
            done(lines.length > 0 ? { ok: true, lines, truncated: true } : { ok: false });
        }, 15000);
        const pushLine = (raw) => {
            if (!raw)
                return;
            if (lines.length >= limit) {
                truncated = true;
                try {
                    child.kill();
                }
                catch {
                    // ignore
                }
                done({ ok: true, lines, truncated: true });
                return;
            }
            lines.push(raw);
        };
        child.stdout?.on('data', (chunk) => {
            if (settled)
                return;
            remainder += chunk.toString('utf8');
            let nl;
            while ((nl = remainder.indexOf('\n')) >= 0) {
                let line = remainder.slice(0, nl);
                if (line.endsWith('\r'))
                    line = line.slice(0, -1);
                remainder = remainder.slice(nl + 1);
                pushLine(line);
                if (settled)
                    return;
            }
        });
        child.on('error', () => done({ ok: false }));
        child.on('close', (code) => {
            if (settled)
                return;
            const tail = remainder.replace(/\r$/, '');
            if (tail) {
                pushLine(tail);
                if (settled)
                    return;
            }
            if (code === 1 && lines.length === 0) {
                done({ ok: true, lines: [], truncated: false });
                return;
            }
            if (code !== 0 && code !== null && lines.length === 0) {
                done({ ok: false });
                return;
            }
            done({ ok: true, lines, truncated });
        });
    });
}
export const grepTool = {
    name: 'grep',
    description: 'Search file contents using regex or literal matching. Returns file:line:text matches.',
    activityKind: 'search',
    truncationMode: 'head-tail',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pattern'],
        properties: {
            pattern: { type: 'string', description: 'Regex or literal pattern to search for.' },
            path: { type: 'string', description: 'File or directory to search (defaults to workspace).' },
            glob: { type: 'string', description: 'Optional file glob filter (e.g. "*.ts").' },
            case_insensitive: { type: 'boolean', description: 'Case-insensitive search.' },
            literal: { type: 'boolean', description: 'Treat pattern as a literal string rather than regex.' },
            context_lines: { type: 'integer', minimum: 0, description: 'Lines of context around matches.' },
            limit: { type: 'integer', minimum: 1, description: 'Max matches/lines to return (default 200).' },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: (input, ctx) => {
        const p = input.path
            ? toDisplayRelPath(resolveToolPath(String(input.path), ctx.workspaceCwd), ctx.workspaceCwd)
            : '.';
        return { target: `/${String(input.pattern ?? '')}/ in ${p}` };
    },
    toClassifierInput: (input) => `grep ${String(input.pattern ?? '')} ${String(input.path ?? '')}`.trim(),
    validateInput: (input) => {
        const pat = String(input.pattern ?? '');
        if (!pat)
            return 'Parameter "pattern" must be a non-empty string.';
        if (input.literal !== true) {
            try {
                new RegExp(pat);
            }
            catch (err) {
                return `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`;
            }
        }
        return null;
    },
    execute: async (input, ctx) => {
        const pattern = String(input.pattern ?? '');
        if (ctx.isSshWorkspace && ctx.sshClient) {
            const limit = typeof input.limit === 'number' ? Math.max(1, Math.trunc(input.limit)) : DEFAULT_GREP_LIMIT;
            const targetRemote = input.path ? ctx.sshClient.resolveRemotePath(String(input.path)) : '.';
            const flags = [
                '-rn',
                '--exclude-dir=.git',
                '--exclude-dir=node_modules',
                ...(input.case_insensitive === true ? ['-i'] : []),
                ...(input.literal === true ? ['-F'] : ['-E']),
            ].join(' ');
            const cmd = `grep ${flags} -- ${quotePosixShell(pattern)} ${quotePosixShell(targetRemote)} | head -n ${limit}`;
            const sshRes = await ctx.sshClient.exec(cmd, { signal: ctx.signal });
            const lines = sshRes.stdout.split(/\r?\n/).filter(Boolean);
            return {
                output: lines.length > 0 ? lines.join('\n') : `No matches found for "${pattern}".`,
                activityTitle: `"${pattern}" (${lines.length} ssh lines)`,
            };
        }
        const targetPath = input.path
            ? resolveToolPath(String(input.path), ctx.workspaceCwd)
            : ctx.workspaceCwd;
        const relTarget = toDisplayRelPath(targetPath, ctx.workspaceCwd);
        if (!fs.existsSync(targetPath)) {
            return {
                output: `Path not found: ${relTarget}`,
                isError: true,
                activityTitle: `grep "${pattern}" (missing path)`,
            };
        }
        const opts = {
            pattern,
            glob: typeof input.glob === 'string' && input.glob.trim() ? input.glob.trim() : undefined,
            caseInsensitive: input.case_insensitive === true,
            literal: input.literal === true,
            contextLines: typeof input.context_lines === 'number' ? Math.trunc(input.context_lines) : undefined,
            limit: typeof input.limit === 'number' ? Math.max(1, Math.trunc(input.limit)) : DEFAULT_GREP_LIMIT,
        };
        const rgRes = await tryRipgrepGrep(targetPath, opts, ctx.signal);
        const { lines, truncated } = rgRes.ok
            ? rgRes
            : await pureNodeGrepAsync(targetPath, opts, ctx.signal);
        if (lines.length === 0) {
            return {
                output: `No matches found for "${pattern}" in ${relTarget}.`,
                activityTitle: `"${pattern}" (0 matches)`,
            };
        }
        const footer = truncated
            ? `\n[Results capped at ${opts.limit}; narrow path/glob/pattern for more]`
            : '';
        return {
            output: `${lines.join('\n')}${footer}`,
            activityTitle: `"${pattern}" (${lines.length} line${lines.length === 1 ? '' : 's'})`,
        };
    },
};
