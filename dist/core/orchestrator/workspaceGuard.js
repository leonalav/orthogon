import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isTestOrDocPath } from './autoclassify.js';
import { writeFileAtomicSync } from './stateStore.js';
import { toRepoRelativePosix } from '../tools/paths.js';
const SKIP_DIRS = new Set([
    '.git',
    '.agent',
    'node_modules',
    'dist',
    'build',
    'out',
    'refs',
    'target',
    '.venv',
    'venv',
    '__pycache__',
    '.next',
    '.nuxt',
    '.svelte-kit',
    'coverage',
    '.cache',
    '.turbo',
    '.pytest_cache',
    '.mypy_cache',
    '.ruff_cache',
    'vendor',
]);
const SIDECAR_GIT_EXCLUDES = [
    ':(exclude).git',
    ':(exclude).agent',
    ':(exclude)node_modules',
    ':(exclude)dist',
    ':(exclude)build',
    ':(exclude)out',
    ':(exclude)refs',
    ':(exclude)target',
    ':(exclude).venv',
    ':(exclude)venv',
    ':(exclude)__pycache__',
    ':(exclude).next',
    ':(exclude)coverage',
    ':(exclude).cache',
    ':(exclude).turbo',
    ':(exclude).pytest_cache',
    ':(exclude).mypy_cache',
    ':(exclude).ruff_cache',
    ':(exclude)vendor',
    ':(exclude)*.egg-info',
    ':(exclude)*.dist-info',
];
/** Return true if a directory name should be excluded from workspace snapshots and tree digests. */
export function isSkippedDirName(name) {
    const lower = name.toLowerCase();
    return SKIP_DIRS.has(name) || lower.endsWith('.egg-info') || lower.endsWith('.dist-info');
}
const MAX_SNAPSHOT_FILES = 3000;
const MAX_SNAPSHOT_SINGLE_FILE_BYTES = 256 * 1024;
const MAX_SNAPSHOT_TOTAL_CONTENT_BYTES = 8 * 1024 * 1024;
const EXCLUDED_DIFF_BASENAMES = new Set([
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lock',
    'bun.lockb',
    'cargo.lock',
    'uv.lock',
    'poetry.lock',
    'gemfile.lock',
    'composer.lock',
]);
const EXCLUDED_DIFF_EXTENSIONS = new Set([
    '.lock',
    '.map',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.ico',
    '.pdf',
    '.zip',
    '.gz',
    '.wasm',
    '.woff',
    '.woff2',
    '.ttf',
]);
export function normalizeRepoPath(p, workspaceRoot) {
    return toRepoRelativePosix(p, workspaceRoot ?? process.cwd());
}
export function isIgnoredWorkspaceArtifact(relPath) {
    const parts = relPath.replace(/\\/g, '/').split('/');
    return parts.some(isSkippedDirName) || /\.(?:pyc|pyo)$/i.test(relPath);
}
export function isExcludedDiffArtifact(relPath) {
    if (isIgnoredWorkspaceArtifact(relPath))
        return true;
    const norm = normalizeRepoPath(relPath).toLowerCase();
    const base = path.posix.basename(norm);
    if (EXCLUDED_DIFF_BASENAMES.has(base))
        return true;
    if (norm.endsWith('.min.js') || norm.endsWith('.min.css'))
        return true;
    const ext = path.posix.extname(base);
    if (EXCLUDED_DIFF_EXTENSIONS.has(ext))
        return true;
    if (/(^|\/)[^/]+\.(egg-info|dist-info)(\/|$)/.test(norm))
        return true;
    if (norm.includes('/__snapshots__/') || norm.endsWith('.snap'))
        return true;
    return false;
}
export function isLegacyTestPath(rel) {
    return /(^|\/)(tests?|__tests__|specs?)(\/|$)|\.(test|spec)\.[^/]+$|(^|\/)test[^/]*\.py$|_(?:test|spec)\.(?:py|go|rb|rs)$/i.test(rel);
}
export function isContractPath(rel) {
    return /(^|\/)(contracts?|schemas?|interfaces?|types|openapi|proto)(\/|\.|$)/i.test(rel);
}
export async function captureBaselineHashes(workspaceCwd, runDir) {
    const manifestPath = path.join(runDir, 'baseline_hashes.json');
    if (fs.existsSync(manifestPath))
        return;
    const manifest = { files: {}, tests: [] };
    for (const [rel, absolute] of await collectWorkspaceFilesAsync(workspaceCwd, undefined, Infinity)) {
        if (!isLegacyTestPath(rel) && !isContractPath(rel))
            continue;
        const hash = sha256File(absolute);
        if (hash === null)
            throw new Error(`Cannot hash baseline file: ${rel}`);
        manifest.files[rel] = hash;
        if (isLegacyTestPath(rel))
            manifest.tests.push(rel);
    }
    writeFileAtomicSync(manifestPath, JSON.stringify(manifest, null, 2));
}
export function freezeContractHashes(workspaceCwd, runDir, paths) {
    const target = path.join(runDir, 'frozen_hashes.json');
    const hashes = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : {};
    for (const rel of paths) {
        const hash = sha256File(path.join(workspaceCwd, rel));
        if (hash === null)
            throw new Error(`Cannot freeze missing contract: ${rel}`);
        hashes[rel] = hash;
    }
    writeFileAtomicSync(target, JSON.stringify(hashes, null, 2));
}
/** External frozen suites are read-only provenance, never repository mutation scope. */
export function captureExternalBaselineHashes(runDir, paths) {
    const target = path.join(runDir, 'external_baseline_hashes.json');
    const hashes = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : {};
    for (const absolute of paths) {
        if (!path.isAbsolute(absolute))
            throw new Error(`External contract must be an absolute path: ${absolute}`);
        if (Object.hasOwn(hashes, absolute))
            continue;
        const hash = sha256File(absolute);
        if (hash === null)
            throw new Error(`Cannot hash external frozen contract: ${absolute}`);
        hashes[absolute] = hash;
    }
    writeFileAtomicSync(target, JSON.stringify(hashes, null, 2));
}
export function verifyBaselineHashes(workspaceCwd, runDir, options) {
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'baseline_hashes.json'), 'utf8'));
    const authorized = new Set((options.authorizedTestEdits ?? []).map((p) => normalizeRepoPath(p, workspaceCwd)));
    const frozen = new Set((options.frozenPaths ?? []).map((p) => normalizeRepoPath(p, workspaceCwd)));
    const protectedHashesPath = path.join(runDir, 'frozen_hashes.json');
    const protectedHashes = fs.existsSync(protectedHashesPath)
        ? JSON.parse(fs.readFileSync(protectedHashesPath, 'utf8')) : {};
    const violations = Object.entries({ ...manifest.files, ...protectedHashes }).filter(([rel, hash]) => (frozen.has(rel) || (options.protectLegacyTests && manifest.tests.includes(rel) && !authorized.has(rel))) &&
        sha256File(path.join(workspaceCwd, rel)) !== hash).map(([rel]) => rel);
    const externalPath = path.join(runDir, 'external_baseline_hashes.json');
    if (fs.existsSync(externalPath)) {
        const external = JSON.parse(fs.readFileSync(externalPath, 'utf8'));
        for (const [absolute, hash] of Object.entries(external))
            if (sha256File(absolute) !== hash)
                violations.push(absolute);
    }
    return violations;
}
/** Implementation placeholders must never become frozen contracts merely because P0 created them. */
export function containsUnimplementedStub(workspaceCwd, rel) {
    try {
        return /\braise\s+NotImplementedError|\bthrow\s+new\s+Error\(['"](?:not implemented|TODO)|\b(?:async\s+)?def\s+[^\n]+:\s*(?:\n[ \t]+)?(?:pass|\.\.\.)(?:\s*(?:#.*)?)?$/im
            .test(fs.readFileSync(path.join(workspaceCwd, rel), 'utf8'));
    }
    catch {
        return true;
    }
}
function runGit(args, cwd, timeoutMs = 10_000, signal) {
    if (signal?.aborted) {
        return Promise.resolve({ ok: false, stdout: '', stderr: 'aborted' });
    }
    return new Promise((resolve) => {
        let settled = false;
        const onAbort = () => {
            if (settled)
                return;
            settled = true;
            try {
                child.kill();
            }
            catch {
                // ignore kill errors
            }
            resolve({ ok: false, stdout: '', stderr: 'aborted' });
        };
        const child = execFile('git', args, {
            cwd,
            encoding: 'utf8',
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
            timeout: timeoutMs,
        }, (err, stdout, stderr) => {
            signal?.removeEventListener('abort', onAbort);
            if (settled)
                return;
            settled = true;
            resolve({
                ok: !err,
                stdout: stdout ?? '',
                stderr: stderr ?? '',
            });
        });
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
function sha256File(absPath) {
    try {
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile())
            return null;
        const buf = fs.readFileSync(absPath);
        return crypto.createHash('sha256').update(buf).digest('hex');
    }
    catch {
        return null;
    }
}
function getSidecarGitDir(runDir) {
    return path.join(runDir, 'snapshots', 'vcs.git');
}
async function ensureSidecarGit(runDir, signal) {
    const gitDir = getSidecarGitDir(runDir);
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
        await fs.promises.mkdir(gitDir, { recursive: true });
        const initRes = await runGit(['init', '--bare', gitDir], undefined, 5000, signal);
        if (!initRes.ok)
            return false;
    }
    await runGit(['--git-dir', gitDir, 'config', 'core.autocrlf', 'false'], undefined, 3000, signal);
    return true;
}
async function captureSidecarTree(workspaceCwd, runDir, signal) {
    if (signal?.aborted)
        return null;
    const ready = await ensureSidecarGit(runDir, signal);
    if (!ready || signal?.aborted)
        return null;
    const gitDir = getSidecarGitDir(runDir);
    const base = ['--git-dir', gitDir, '--work-tree', workspaceCwd];
    const addRes = await runGit([...base, 'add', '-A', '--', '.', ...SIDECAR_GIT_EXCLUDES], undefined, 5000, signal);
    if (!addRes.ok || signal?.aborted)
        return null;
    const treeRes = await runGit([...base, 'write-tree'], undefined, 5000, signal);
    if (!treeRes.ok)
        return null;
    const hash = treeRes.stdout.trim();
    return hash || null;
}
async function collectWorkspaceFilesAsync(workspaceCwd, signal, maxFiles = MAX_SNAPSHOT_FILES) {
    const map = new Map();
    const queue = [workspaceCwd];
    let visited = 0;
    while (queue.length > 0 && map.size < maxFiles) {
        if (signal?.aborted)
            break;
        const dir = queue.shift();
        let entries;
        try {
            entries = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            if (signal?.aborted || map.size >= maxFiles)
                break;
            visited++;
            if (visited % 40 === 0) {
                await new Promise((r) => setImmediate(r));
            }
            if (isSkippedDirName(entry.name) || /\.(pyc|pyo)$/i.test(entry.name))
                continue;
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                queue.push(abs);
            }
            else if (entry.isFile()) {
                const rel = normalizeRepoPath(path.relative(workspaceCwd, abs));
                map.set(rel, abs);
            }
        }
    }
    return map;
}
async function captureNodeSnapshotAsync(workspaceCwd, runDir, label, signal) {
    const fileMap = signal?.aborted
        ? new Map()
        : await collectWorkspaceFilesAsync(workspaceCwd, signal);
    const files = {};
    const digestHasher = crypto.createHash('sha256');
    let totalContentBytes = 0;
    let processed = 0;
    for (const [rel, abs] of Array.from(fileMap.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        if (signal?.aborted)
            break;
        processed++;
        if (processed % 24 === 0) {
            await new Promise((r) => setImmediate(r));
        }
        try {
            const stat = await fs.promises.stat(abs);
            if (stat.size > MAX_SNAPSHOT_SINGLE_FILE_BYTES ||
                isExcludedDiffArtifact(rel) ||
                totalContentBytes + stat.size > MAX_SNAPSHOT_TOTAL_CONTENT_BYTES) {
                const hashOnly = crypto
                    .createHash('sha256')
                    .update(`large:${stat.size}:${Math.trunc(stat.mtimeMs)}`)
                    .digest('hex');
                files[rel] = { sha256: hashOnly, contentBase64: '' };
                digestHasher.update(`${rel}:${hashOnly}\n`);
                continue;
            }
            const buf = await fs.promises.readFile(abs);
            totalContentBytes += buf.length;
            const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
            files[rel] = { sha256, contentBase64: buf.toString('base64') };
            digestHasher.update(`${rel}:${sha256}\n`);
        }
        catch {
            // skip unreadable
        }
    }
    const snapId = `snap_${Date.now()}_${digestHasher.digest('hex').slice(0, 12)}`;
    const manifest = {
        id: snapId,
        label,
        createdAt: new Date().toISOString(),
        files,
    };
    const snapsDir = path.join(runDir, 'snapshots');
    const snapPath = path.join(snapsDir, `${snapId}.json`);
    const tmpPath = `${snapPath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(manifest);
    await fs.promises.mkdir(snapsDir, { recursive: true });
    await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
        await fs.promises.rename(tmpPath, snapPath);
    }
    catch {
        await fs.promises.writeFile(snapPath, payload, { encoding: 'utf8', mode: 0o600 });
        try {
            await fs.promises.unlink(tmpPath);
        }
        catch {
            // ignore
        }
    }
    return snapId;
}
async function loadNodeSnapshotAsync(runDir, snapId) {
    const snapPath = path.join(runDir, 'snapshots', `${snapId}.json`);
    try {
        const raw = await fs.promises.readFile(snapPath, 'utf8');
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
function buildLineUnifiedDiff(relPath, oldText, newText) {
    const oldLines = oldText === '' ? [] : oldText.replace(/\r\n/g, '\n').split('\n');
    const newLines = newText === '' ? [] : newText.replace(/\r\n/g, '\n').split('\n');
    // Trim common prefix & suffix for compact deterministic patch output
    let prefix = 0;
    while (prefix < oldLines.length &&
        prefix < newLines.length &&
        oldLines[prefix] === newLines[prefix]) {
        prefix++;
    }
    let suffix = 0;
    while (suffix < oldLines.length - prefix &&
        suffix < newLines.length - prefix &&
        oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) {
        suffix++;
    }
    const removedSlice = oldLines.slice(prefix, oldLines.length - suffix);
    const addedSlice = newLines.slice(prefix, newLines.length - suffix);
    const ctxStart = Math.max(0, prefix - 2);
    const ctxBefore = oldLines.slice(ctxStart, prefix);
    const ctxAfter = oldLines.slice(oldLines.length - suffix, Math.min(oldLines.length, oldLines.length - suffix + 2));
    const hunkLines = [
        `diff --git a/${relPath} b/${relPath}`,
        `--- a/${relPath}`,
        `+++ b/${relPath}`,
        `@@ -${ctxStart + 1},${ctxBefore.length + removedSlice.length + ctxAfter.length} +${ctxStart + 1},${ctxBefore.length + addedSlice.length + ctxAfter.length} @@`,
        ...ctxBefore.map((l) => ` ${l}`),
        ...removedSlice.map((l) => `-${l}`),
        ...addedSlice.map((l) => `+${l}`),
        ...ctxAfter.map((l) => ` ${l}`),
    ];
    return {
        diff: hunkLines.join('\n'),
        added: addedSlice.length,
        removed: removedSlice.length,
    };
}
/**
 * Inspect workspace VCS state before any agent writes occur.
 * - In git repos: records pre-existing dirty/untracked paths + hashes and captures a
 *   baseline tree in `.agent/runs/<run_id>/snapshots/vcs.git` so unrelated dirty user
 *   edits never leak into phase diffs.
 * - In non-git directories: falls back to deterministic content-hash snapshotting
 *   unless `initGitIfMissing` is explicitly requested.
 */
export async function inspectWorkspaceVcs(workspaceCwd, runDir, options) {
    await captureBaselineHashes(workspaceCwd, runDir);
    if (!options?.forceSnapshotFallback && !options?.signal?.aborted) {
        const inside = await runGit(['rev-parse', '--is-inside-work-tree'], workspaceCwd, 3000, options?.signal);
        let isGit = inside.ok && inside.stdout.trim() === 'true';
        if (!isGit && options?.initGitIfMissing && !options?.signal?.aborted) {
            const initRes = await runGit(['init'], workspaceCwd, 5000, options?.signal);
            if (initRes.ok)
                isGit = true;
        }
        if (isGit && !options?.signal?.aborted) {
            const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workspaceCwd, 3000, options?.signal);
            const branchName = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;
            const statusRes = await runGit(['status', '--porcelain', '-z'], workspaceCwd, 5000, options?.signal);
            const preexistingDirtyFiles = [];
            if (statusRes.ok && statusRes.stdout) {
                const records = statusRes.stdout.split('\0').filter(Boolean);
                for (const rec of records) {
                    const status = rec.slice(0, 2);
                    const rawRel = rec.slice(3).trim();
                    if (!rawRel)
                        continue;
                    const rel = normalizeRepoPath(rawRel);
                    if (rel === '.agent' || rel.startsWith('.agent/'))
                        continue;
                    preexistingDirtyFiles.push({
                        path: rel,
                        sha256: sha256File(path.resolve(workspaceCwd, rel)),
                        status: status.trim() || '??',
                    });
                }
            }
            const baseTree = await captureSidecarTree(workspaceCwd, runDir, options?.signal);
            if (baseTree) {
                return {
                    vcsMode: 'git',
                    branchName,
                    runBaseRef: baseTree,
                    preexistingDirtyFiles,
                };
            }
        }
    }
    const snapRef = await captureNodeSnapshotAsync(workspaceCwd, runDir, 'run_base', options?.signal);
    return {
        vcsMode: 'snapshot_fallback',
        branchName: null,
        runBaseRef: snapRef,
        preexistingDirtyFiles: [],
    };
}
export async function captureCheckpoint(workspaceCwd, runDir, vcsMode, label, signal) {
    if (vcsMode === 'git') {
        const tree = await captureSidecarTree(workspaceCwd, runDir, signal);
        if (tree)
            return tree;
    }
    return captureNodeSnapshotAsync(workspaceCwd, runDir, label, signal);
}
/**
 * Compute ground-truth diff strictly since `baseRef` (ignoring `.agent/`, `.git/`, `node_modules/`
 * and pre-existing dirty files already captured in `baseRef`).
 * Excludes lockfiles & generated artifacts from diff body and enforces prompt budget truncation.
 */
export async function computePhaseDiff(workspaceCwd, runDir, vcsMode, baseRef, options) {
    const maxDiffChars = options?.maxDiffChars ?? 48_000;
    if (vcsMode === 'git') {
        const gitDir = getSidecarGitDir(runDir);
        if (fs.existsSync(gitDir)) {
            const base = ['--git-dir', gitDir, '--work-tree', workspaceCwd];
            await runGit([...base, 'add', '-A', '--', '.', ...SIDECAR_GIT_EXCLUDES]);
            const numstatRes = await runGit([
                ...base,
                'diff-index',
                '--cached',
                '--numstat',
                baseRef,
            ]);
            const changedFiles = [];
            const includedFiles = [];
            const excludedStatLines = [];
            const statLines = [];
            let changedLines = 0;
            let linesAdded = 0;
            let linesDeleted = 0;
            let productionChangedLines = 0;
            for (const line of numstatRes.stdout.split(/\r?\n/)) {
                if (!line.trim())
                    continue;
                const parts = line.split('\t');
                if (parts.length < 3)
                    continue;
                const addCount = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
                const delCount = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
                const rel = normalizeRepoPath(parts.slice(2).join('\t').trim());
                if (isIgnoredWorkspaceArtifact(rel))
                    continue;
                if (!rel || rel === '.agent' || rel.startsWith('.agent/'))
                    continue;
                const totalForFile = addCount + delCount;
                const lineDesc = `${rel} (+${addCount}/-${delCount})`;
                if (isExcludedDiffArtifact(rel)) {
                    if (/(^|\/)[^/]+\.(egg-info|dist-info)(\/|$)/i.test(rel)) {
                        continue;
                    }
                    changedFiles.push(rel);
                    excludedStatLines.push(`${lineDesc} [excluded lockfile/generated]`);
                    statLines.push(`${lineDesc} [excluded]`);
                }
                else {
                    changedFiles.push(rel);
                    changedLines += totalForFile;
                    linesAdded += addCount;
                    linesDeleted += delCount;
                    if (!isTestOrDocPath(rel)) {
                        productionChangedLines += totalForFile;
                    }
                    includedFiles.push(rel);
                    statLines.push(lineDesc);
                }
            }
            let rawDiff = '';
            if (includedFiles.length > 0) {
                const patchRes = await runGit([
                    ...base,
                    'diff-index',
                    '--cached',
                    '-p',
                    '--no-color',
                    baseRef,
                    '--',
                    ...includedFiles,
                ]);
                rawDiff = patchRes.stdout;
            }
            const diffSha256 = crypto
                .createHash('sha256')
                .update(changedFiles.join('\n') + '\n---\n' + rawDiff, 'utf8')
                .digest('hex');
            const truncated = rawDiff.length > maxDiffChars;
            const diffText = truncated
                ? rawDiff.slice(0, maxDiffChars) +
                    `\n\n[TRUNCATED: diff was ${rawDiff.length} chars > ${maxDiffChars} limit. Inspect remaining files with read_file/grep.]`
                : rawDiff;
            return {
                linesAdded, linesDeleted,
                diffSha256,
                changedFiles,
                changedLines,
                productionChangedLines,
                statSummary: statLines.join('\n') || '(no changes)',
                excludedStatLines,
                diffText,
                truncated,
            };
        }
    }
    // Pure-Node snapshot fallback diff computation
    const baseSnap = await loadNodeSnapshotAsync(runDir, baseRef);
    const currentFiles = await collectWorkspaceFilesAsync(workspaceCwd);
    const allPaths = new Set([
        ...Object.keys(baseSnap?.files ?? {}),
        ...currentFiles.keys(),
    ]);
    const changedFiles = [];
    const excludedStatLines = [];
    const statLines = [];
    const diffChunks = [];
    let changedLines = 0;
    let linesAdded = 0;
    let linesDeleted = 0;
    let productionChangedLines = 0;
    let checked = 0;
    for (const rel of Array.from(allPaths).sort()) {
        if (isIgnoredWorkspaceArtifact(rel))
            continue;
        if (rel === '.agent' || rel.startsWith('.agent/'))
            continue;
        checked++;
        if (checked % 24 === 0) {
            await new Promise((r) => setImmediate(r));
        }
        const prevEntry = baseSnap?.files[rel];
        const abs = currentFiles.get(rel);
        let currHash = null;
        let currText = '';
        if (abs) {
            try {
                const stat = await fs.promises.stat(abs);
                if (stat.size > MAX_SNAPSHOT_SINGLE_FILE_BYTES || isExcludedDiffArtifact(rel)) {
                    currHash = crypto
                        .createHash('sha256')
                        .update(`large:${stat.size}:${Math.trunc(stat.mtimeMs)}`)
                        .digest('hex');
                }
                else {
                    const buf = await fs.promises.readFile(abs);
                    currHash = crypto.createHash('sha256').update(buf).digest('hex');
                    currText = buf.toString('utf8');
                }
            }
            catch {
                currHash = null;
            }
        }
        if ((prevEntry?.sha256 ?? null) === currHash)
            continue;
        if (/(^|\/)[^/]+\.(egg-info|dist-info)(\/|$)/i.test(rel)) {
            continue;
        }
        changedFiles.push(rel);
        const oldText = prevEntry?.contentBase64
            ? Buffer.from(prevEntry.contentBase64, 'base64').toString('utf8')
            : '';
        const { diff, added, removed } = buildLineUnifiedDiff(rel, oldText, currText);
        const lineDesc = `${rel} (+${added}/-${removed})`;
        if (isExcludedDiffArtifact(rel)) {
            excludedStatLines.push(`${lineDesc} [excluded lockfile/generated]`);
            statLines.push(`${lineDesc} [excluded]`);
        }
        else {
            const totalForFile = added + removed;
            changedLines += totalForFile;
            linesAdded += added;
            linesDeleted += removed;
            if (!isTestOrDocPath(rel)) {
                productionChangedLines += totalForFile;
            }
            statLines.push(lineDesc);
            diffChunks.push(diff);
        }
    }
    const rawDiff = diffChunks.join('\n\n');
    const diffSha256 = crypto
        .createHash('sha256')
        .update(changedFiles.join('\n') + '\n---\n' + rawDiff, 'utf8')
        .digest('hex');
    const truncated = rawDiff.length > maxDiffChars;
    const diffText = truncated
        ? rawDiff.slice(0, maxDiffChars) +
            `\n\n[TRUNCATED: diff was ${rawDiff.length} chars > ${maxDiffChars} limit. Inspect remaining files with read_file/grep.]`
        : rawDiff;
    return {
        linesAdded, linesDeleted,
        diffSha256,
        changedFiles,
        changedLines,
        productionChangedLines,
        statSummary: statLines.join('\n') || '(no changes)',
        excludedStatLines,
        diffText,
        truncated,
    };
}
/**
 * Deterministically flag any locked Phase 0 contract files modified by a Coder
 * without an explicit unlock decision.
 */
export function checkLockedContractViolations(changedFiles, lockedContractPaths, unlockedPaths = []) {
    const lockedSet = new Set(lockedContractPaths.map((p) => normalizeRepoPath(p)));
    const unlockedSet = new Set(Array.from(unlockedPaths, (p) => normalizeRepoPath(p)));
    const violations = [];
    for (const raw of changedFiles) {
        const norm = normalizeRepoPath(raw);
        if (lockedSet.has(norm) && !unlockedSet.has(norm)) {
            violations.push(norm);
        }
    }
    return violations;
}
