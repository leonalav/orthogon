import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getOrthogonHome } from './customize.js';
const SNAPSHOT_GIT_EXCLUDES = [
    ':(exclude).git',
    ':(exclude)node_modules',
    ':(exclude).agent',
    ':(exclude)refs',
    ':(exclude)dist',
    ':(exclude)build',
    ':(exclude)out',
    ':(exclude)target',
    ':(exclude).venv',
    ':(exclude)venv',
    ':(exclude)__pycache__',
    ':(exclude).next',
    ':(exclude)coverage',
    ':(exclude).cache',
    ':(exclude).turbo',
    ':(exclude)vendor',
];
function getSnapshotGitDir(workspaceCwd) {
    const resolved = path.resolve(workspaceCwd);
    const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
    return path.join(getOrthogonHome(), 'snapshots', hash);
}
function runGitCmd(args, cwd, signal) {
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
            maxBuffer: 4 * 1024 * 1024,
            timeout: 4000,
        }, (err, stdout, stderr) => {
            signal?.removeEventListener('abort', onAbort);
            if (settled)
                return;
            settled = true;
            resolve({
                ok: !err,
                stdout: (stdout ?? '').trim(),
                stderr: (stderr ?? '').trim(),
            });
        });
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
async function ensureSidecarRepo(gitDir, signal) {
    if (signal?.aborted)
        return false;
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
        await fs.promises.mkdir(gitDir, { recursive: true });
        const initRes = await runGitCmd(['init', '--bare', gitDir], undefined, signal);
        if (!initRes.ok)
            return false;
    }
    await runGitCmd(['--git-dir', gitDir, 'config', 'core.autocrlf', 'false'], undefined, signal);
    return true;
}
/**
 * Capture a content-addressed full-workspace tree snapshot in a sidecar bare git store
 * without touching the repository's own `.git` index or history.
 */
export async function captureWorkspaceTreeSnapshot(workspaceCwd, signal) {
    if (signal?.aborted)
        return null;
    const gitDir = getSnapshotGitDir(workspaceCwd);
    const ready = await ensureSidecarRepo(gitDir, signal);
    if (!ready || signal?.aborted)
        return null;
    const base = ['--git-dir', gitDir, '--work-tree', workspaceCwd];
    const addRes = await runGitCmd([...base, 'add', '-A', '--', '.', ...SNAPSHOT_GIT_EXCLUDES], undefined, signal);
    if (!addRes.ok || signal?.aborted)
        return null;
    const treeRes = await runGitCmd([...base, 'write-tree'], undefined, signal);
    if (!treeRes.ok || !treeRes.stdout)
        return null;
    return treeRes.stdout.trim();
}
/** List changed paths between a captured sidecar tree snapshot and current disk state. */
export async function diffWorkspaceTreeSnapshot(workspaceCwd, treeHash) {
    const gitDir = getSnapshotGitDir(workspaceCwd);
    if (!fs.existsSync(gitDir))
        return [];
    const base = ['--git-dir', gitDir, '--work-tree', workspaceCwd];
    await runGitCmd([...base, 'add', '-A', '--', '.', ...SNAPSHOT_GIT_EXCLUDES]);
    const diffRes = await runGitCmd([...base, 'diff-index', '--name-only', treeHash]);
    if (!diffRes.ok || !diffRes.stdout)
        return [];
    return diffRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
}
/** Restore tracked/untracked workspace files (including shell mutations) back to `treeHash`. */
export async function restoreWorkspaceTreeSnapshot(workspaceCwd, treeHash) {
    const gitDir = getSnapshotGitDir(workspaceCwd);
    if (!fs.existsSync(gitDir))
        return { ok: false, filesChanged: [] };
    const changed = await diffWorkspaceTreeSnapshot(workspaceCwd, treeHash);
    if (changed.length === 0)
        return { ok: true, filesChanged: [] };
    const base = ['--git-dir', gitDir, '--work-tree', workspaceCwd];
    const readRes = await runGitCmd([...base, 'read-tree', treeHash]);
    if (!readRes.ok)
        return { ok: false, filesChanged: [] };
    // Remove files created after the snapshot that weren't in treeHash
    const lsRes = await runGitCmd([...base, 'ls-tree', '-r', '--name-only', treeHash]);
    const snapshotFiles = new Set((lsRes.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean));
    for (const rel of changed) {
        if (!snapshotFiles.has(rel)) {
            const target = path.resolve(workspaceCwd, rel);
            try {
                if (fs.existsSync(target) && fs.statSync(target).isFile()) {
                    fs.unlinkSync(target);
                }
            }
            catch {
                // ignore
            }
        }
    }
    const checkoutRes = await runGitCmd([...base, 'checkout-index', '-a', '-f']);
    return { ok: checkoutRes.ok, filesChanged: changed };
}
