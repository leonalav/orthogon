import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOrthogonHome } from '../customize.js';
import { expandTilde } from '../workspace.js';
export function normalizePathForCompare(p) {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
function realpathOrNearestExisting(targetPath) {
    const resolved = path.resolve(targetPath);
    const trailing = [];
    let cursor = resolved;
    while (true) {
        try {
            const real = fs.realpathSync(cursor);
            return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
        }
        catch {
            const parent = path.dirname(cursor);
            if (parent === cursor) {
                return resolved;
            }
            trailing.push(path.basename(cursor));
            cursor = parent;
        }
    }
}
/** Resolve a user/model-supplied path relative to `workspaceCwd`, expanding `~`. */
export function resolveToolPath(rawPath, workspaceCwd) {
    const trimmed = rawPath.trim();
    if (!trimmed)
        return path.resolve(workspaceCwd);
    const expanded = expandTilde(trimmed);
    if (path.isAbsolute(expanded)) {
        return path.resolve(expanded);
    }
    return path.resolve(workspaceCwd, expanded);
}
/** Format an absolute path concisely relative to `workspaceCwd` when inside it. */
export function toDisplayRelPath(absPath, workspaceCwd) {
    if (isPathInsideWorkspace(absPath, workspaceCwd)) {
        const rel = path.relative(path.resolve(workspaceCwd), path.resolve(absPath));
        if (!rel)
            return '.';
        return rel.split(path.sep).join('/');
    }
    return path.resolve(absPath).split(path.sep).join('/');
}
/** Check whether `absPath` resolves inside `workspaceCwd` (symlink & Windows-casing safe). */
export function isPathInsideWorkspace(absPath, workspaceCwd) {
    const realRoot = realpathOrNearestExisting(workspaceCwd);
    const realTarget = realpathOrNearestExisting(absPath);
    const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const cmpTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
    if (cmpTarget === cmpRoot)
        return true;
    const rootWithSep = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
    return cmpTarget.startsWith(rootWithSep);
}
/** Return true if `absPath` targets `.git` metadata directory or any file inside it. */
export function isGitInternalPath(absPath, _workspaceCwd) {
    const realTarget = realpathOrNearestExisting(absPath);
    const segments = realTarget
        .split(/[/\\]+/)
        .filter(Boolean)
        .map((s) => (process.platform === 'win32' ? s.toLowerCase() : s));
    return segments.includes('.git');
}
const SAFE_ENV_EXAMPLES = new Set([
    '.env.example',
    '.env.sample',
    '.env.template',
    '.env.schema',
]);
/** Return true if `absPath` points to credentials, keys, `.env*` secrets, or Orthogonalis config. */
export function isSensitivePath(absPath, _workspaceCwd) {
    const realTarget = realpathOrNearestExisting(absPath);
    const lower = realTarget.toLowerCase().replace(/\\/g, '/');
    const base = path.basename(lower);
    if (isGitInternalPath(absPath))
        return true;
    // .env and .env.* (excluding safe templates)
    if ((base === '.env' || base.startsWith('.env.')) && !SAFE_ENV_EXAMPLES.has(base)) {
        return true;
    }
    // Private keys & certificates
    if (base.endsWith('.pem') ||
        base.endsWith('.key') ||
        base.endsWith('.p12') ||
        base.endsWith('.pfx') ||
        base.startsWith('id_rsa') ||
        base.startsWith('id_ed25519') ||
        base.startsWith('id_ecdsa') ||
        base.startsWith('id_dsa')) {
        return true;
    }
    if (base === 'credentials.json' || base === '.npmrc' || base === '.netrc' || base === '.pypirc') {
        return true;
    }
    const sshDir = path.join(os.homedir(), '.ssh').toLowerCase().replace(/\\/g, '/');
    if (lower === sshDir || lower.startsWith(`${sshDir}/`)) {
        return true;
    }
    const orthogonConfig = path
        .join(getOrthogonHome(), 'config.json')
        .toLowerCase()
        .replace(/\\/g, '/');
    if (lower === orthogonConfig) {
        return true;
    }
    return false;
}
