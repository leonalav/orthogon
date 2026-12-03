import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { quotePosixShell } from '../../sshTransport.js';
import { resolveToolPath, toDisplayRelPath } from '../paths.js';
const DEFAULT_GLOB_LIMIT = 200;
const MAX_VISITED_FILES = 5000;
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
/** Convert a glob pattern (`*`, `**`, `?`, `{a,b}`) into a RegExp matching POSIX relative paths. */
export function globToRegExp(rawPattern) {
    const pattern = rawPattern.replace(/\\/g, '/').replace(/^\.\//, '');
    let regex = '^';
    let i = 0;
    while (i < pattern.length) {
        const ch = pattern[i];
        if (ch === '*') {
            if (pattern[i + 1] === '*') {
                if (pattern[i + 2] === '/') {
                    regex += '(?:.*/)?';
                    i += 3;
                }
                else {
                    regex += '.*';
                    i += 2;
                }
            }
            else {
                regex += '[^/]*';
                i += 1;
            }
        }
        else if (ch === '?') {
            regex += '[^/]';
            i += 1;
        }
        else if (ch === '{') {
            const closeIdx = pattern.indexOf('}', i);
            if (closeIdx > i) {
                const alts = pattern
                    .slice(i + 1, closeIdx)
                    .split(',')
                    .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
                regex += `(?:${alts.join('|')})`;
                i = closeIdx + 1;
            }
            else {
                regex += '\\{';
                i += 1;
            }
        }
        else if (/[.+^$()|[\]\\]/.test(ch)) {
            regex += '\\' + ch;
            i += 1;
        }
        else {
            regex += ch;
            i += 1;
        }
    }
    regex += '$';
    return new RegExp(regex, process.platform === 'win32' ? 'i' : '');
}
/** Pure-Node recursive glob fallback when `rg` is unavailable. */
export function pureNodeGlob(searchDir, pattern, limit = DEFAULT_GLOB_LIMIT) {
    const effectivePattern = !pattern.includes('/') && !pattern.startsWith('**') ? `**/${pattern}` : pattern;
    const matcher = globToRegExp(effectivePattern);
    const directMatcher = globToRegExp(pattern);
    const includeIgnored = pattern.includes('.git') || pattern.includes('node_modules');
    const files = [];
    const queue = [searchDir];
    let truncated = false;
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
                if (!includeIgnored && SKIP_DIRS.has(entry.name))
                    continue;
                queue.push(path.join(dir, entry.name));
                continue;
            }
            if (!entry.isFile())
                continue;
            const full = path.join(dir, entry.name);
            const rel = path.relative(searchDir, full).split(path.sep).join('/');
            if (matcher.test(rel) || directMatcher.test(rel)) {
                if (files.length >= limit) {
                    truncated = true;
                    return { files, truncated };
                }
                files.push(rel);
            }
        }
    }
    return { files, truncated };
}
/** Non-blocking async pure-Node glob fallback yielding to the event loop. */
export async function pureNodeGlobAsync(searchDir, pattern, limit = DEFAULT_GLOB_LIMIT, signal) {
    const effectivePattern = !pattern.includes('/') && !pattern.startsWith('**') ? `**/${pattern}` : pattern;
    const matcher = globToRegExp(effectivePattern);
    const directMatcher = globToRegExp(pattern);
    const includeIgnored = pattern.includes('.git') || pattern.includes('node_modules');
    const files = [];
    const queue = [searchDir];
    let truncated = false;
    let visited = 0;
    while (queue.length > 0) {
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
            if (signal?.aborted)
                break;
            visited++;
            if (visited % 50 === 0) {
                await new Promise((r) => setImmediate(r));
            }
            if (visited > MAX_VISITED_FILES) {
                truncated = true;
                return { files, truncated };
            }
            if (entry.isDirectory()) {
                if (!includeIgnored && SKIP_DIRS.has(entry.name))
                    continue;
                queue.push(path.join(dir, entry.name));
                continue;
            }
            if (!entry.isFile())
                continue;
            const full = path.join(dir, entry.name);
            const rel = path.relative(searchDir, full).split(path.sep).join('/');
            if (matcher.test(rel) || directMatcher.test(rel)) {
                if (files.length >= limit) {
                    truncated = true;
                    return { files, truncated };
                }
                files.push(rel);
            }
        }
    }
    return { files, truncated };
}
function tryRipgrepGlob(searchDir, pattern, limit, signal) {
    return new Promise((resolve) => {
        const args = ['--files', '--glob', pattern];
        let settled = false;
        let truncated = false;
        const files = [];
        let remainder = '';
        const child = spawn('rg', args, {
            cwd: searchDir,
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
            done({ ok: true, files: files.sort((a, b) => a.localeCompare(b)), truncated });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
            try {
                child.kill();
            }
            catch {
                // ignore
            }
            done(files.length > 0
                ? { ok: true, files: files.sort((a, b) => a.localeCompare(b)), truncated: true }
                : { ok: false });
        }, 15000);
        const pushLine = (raw) => {
            const clean = raw.trim().replace(/\\/g, '/');
            if (!clean)
                return;
            if (files.length >= limit) {
                truncated = true;
                try {
                    child.kill();
                }
                catch {
                    // ignore
                }
                done({ ok: true, files: files.sort((a, b) => a.localeCompare(b)), truncated: true });
                return;
            }
            files.push(clean);
        };
        child.stdout?.on('data', (chunk) => {
            if (settled)
                return;
            remainder += chunk.toString('utf8');
            let nl;
            while ((nl = remainder.indexOf('\n')) >= 0) {
                const line = remainder.slice(0, nl);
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
            if (remainder.trim()) {
                pushLine(remainder);
                if (settled)
                    return;
            }
            if (code === 1 && files.length === 0) {
                done({ ok: true, files: [], truncated: false });
                return;
            }
            if (code !== 0 && code !== null && files.length === 0) {
                done({ ok: false });
                return;
            }
            done({
                ok: true,
                files: files.sort((a, b) => a.localeCompare(b)),
                truncated,
            });
        });
    });
}
export const globTool = {
    name: 'glob',
    description: 'Find files matching a glob pattern (e.g. "src/**/*.ts", "*.json"). Respects common ignores.',
    activityKind: 'search',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pattern'],
        properties: {
            pattern: { type: 'string', description: 'Glob pattern to match files.' },
            path: { type: 'string', description: 'Optional directory to search in (defaults to workspace).' },
            limit: { type: 'integer', minimum: 1, description: 'Maximum files to return (default 200).' },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: (input, ctx) => {
        const dir = input.path
            ? toDisplayRelPath(resolveToolPath(String(input.path), ctx.workspaceCwd), ctx.workspaceCwd)
            : '.';
        return { target: `${String(input.pattern ?? '')} in ${dir}` };
    },
    toClassifierInput: (input) => `glob ${String(input.pattern ?? '')} ${String(input.path ?? '')}`.trim(),
    validateInput: (input) => {
        if (typeof input.pattern !== 'string' || !input.pattern.trim()) {
            return 'Parameter "pattern" must be a non-empty string.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const pattern = String(input.pattern ?? '').trim();
        const limit = typeof input.limit === 'number' ? Math.max(1, Math.trunc(input.limit)) : DEFAULT_GLOB_LIMIT;
        if (ctx.isSshWorkspace && ctx.sshClient) {
            const remoteDir = input.path
                ? ctx.sshClient.resolveRemotePath(String(input.path))
                : undefined;
            const baseNamePat = path.posix.basename(pattern.replace(/\\/g, '/')) || '*';
            const cmd = `find . -maxdepth 8 -not -path '*/.git*' -not -path '*/node_modules*' -type f -name ${quotePosixShell(baseNamePat)} | head -n ${limit}`;
            const sshRes = await ctx.sshClient.exec(cmd, { cwd: remoteDir, signal: ctx.signal });
            if (sshRes.exitCode !== 0 && !sshRes.stdout.trim()) {
                return {
                    output: sshRes.stderr.trim() || `Remote glob failed (exit ${sshRes.exitCode}).`,
                    isError: true,
                    activityTitle: `glob ${pattern} (ssh error)`,
                };
            }
            const files = sshRes.stdout
                .split(/\r?\n/)
                .map((l) => l.trim().replace(/^\.\//, ''))
                .filter(Boolean);
            return {
                output: files.length > 0 ? files.join('\n') : `No files matched "${pattern}".`,
                activityTitle: `${pattern} (${files.length} ssh files)`,
            };
        }
        const searchDir = input.path
            ? resolveToolPath(String(input.path), ctx.workspaceCwd)
            : ctx.workspaceCwd;
        if (!fs.existsSync(searchDir) || !fs.statSync(searchDir).isDirectory()) {
            return {
                output: `Directory not found: ${toDisplayRelPath(searchDir, ctx.workspaceCwd)}`,
                isError: true,
                activityTitle: `glob ${pattern} (missing dir)`,
            };
        }
        const rgRes = await tryRipgrepGlob(searchDir, pattern, limit, ctx.signal);
        const { files, truncated } = rgRes.ok
            ? rgRes
            : await pureNodeGlobAsync(searchDir, pattern, limit, ctx.signal);
        if (files.length === 0) {
            return {
                output: `No files matched "${pattern}".`,
                activityTitle: `${pattern} (0 matches)`,
            };
        }
        const basePrefix = searchDir === ctx.workspaceCwd
            ? ''
            : toDisplayRelPath(searchDir, ctx.workspaceCwd).replace(/\/$/, '') + '/';
        const lines = files.map((f) => `${basePrefix}${f}`);
        const footer = truncated
            ? `\n[Showing first ${files.length} matches; narrow pattern or path for more]`
            : '';
        return {
            output: `${lines.join('\n')}${footer}`,
            activityTitle: `${pattern} (${files.length} files)`,
        };
    },
};
