import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { isIgnoredWorkspaceArtifact, isLegacyTestPath } from './workspaceGuard.js';
export async function collectWorkspaceEnv(root) {
    const git = (args) => new Promise((resolve) => {
        execFile('git', args, { cwd: root, timeout: 3000, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout.trim()));
    });
    const gitRoot = await git(['rev-parse', '--show-toplevel']);
    const [headCommit, status] = gitRoot
        ? await Promise.all([git(['rev-parse', 'HEAD']), git(['status', '--porcelain'])]) : [null, null];
    let sourceFileCount = 0;
    let testFileCount = 0;
    const manifests = [];
    const dependencies = new Set();
    const largeModules = [];
    const walk = async (relDir) => {
        for (const entry of await fs.promises.readdir(path.join(root, relDir), { withFileTypes: true })) {
            const rel = path.posix.join(relDir, entry.name);
            if (isIgnoredWorkspaceArtifact(rel) || entry.isSymbolicLink())
                continue;
            if (entry.isDirectory()) {
                await walk(rel);
                continue;
            }
            if (!entry.isFile())
                continue;
            if (/^(package\.json|pyproject\.toml|requirements[^/]*\.txt|Cargo\.toml|go\.mod)$/i.test(entry.name)) {
                manifests.push(rel);
                const content = await fs.promises.readFile(path.join(root, rel), 'utf8');
                if (entry.name === 'package.json') {
                    try {
                        const p = JSON.parse(content);
                        Object.keys({ ...p.dependencies, ...p.devDependencies }).forEach((d) => dependencies.add(d));
                    }
                    catch { /* invalid manifest is checked by gates */ }
                }
                else if (/requirements.*\.txt/i.test(entry.name)) {
                    for (const line of content.split(/\r?\n/)) {
                        const dep = line.match(/^\s*([a-z][\w.-]*)(?:\[|[<>=!~;\s]|$)/i);
                        if (dep)
                            dependencies.add(dep[1]);
                    }
                }
                else if (entry.name === 'pyproject.toml') {
                    for (const block of content.matchAll(/\bdependencies\s*=\s*\[([\s\S]*?)\]/g)) {
                        for (const dep of block[1].matchAll(/["']([a-z][\w.-]*)/gi))
                            dependencies.add(dep[1]);
                    }
                }
                else if (entry.name === 'Cargo.toml') {
                    const block = content.match(/\[(?:dev-)?dependencies\]([\s\S]*?)(?=\n\[|$)/)?.[1] ?? '';
                    for (const dep of block.matchAll(/^([\w-]+)\s*=/gm))
                        dependencies.add(dep[1]);
                }
                else {
                    for (const dep of content.matchAll(/(?:require\s+|^\s+)([\w.-]+\/[\w/.-]+)\s+v/gm))
                        dependencies.add(dep[1]);
                }
            }
            if (/\.(?:[cm]?[jt]sx?|py|rs|go|java|c|cpp|h|cs|rb|php|swift|kt)$/i.test(rel)) {
                if (isLegacyTestPath(rel))
                    testFileCount++;
                else
                    sourceFileCount++;
                const content = await fs.promises.readFile(path.join(root, rel), 'utf8');
                const lines = content.split(/\r?\n/).length;
                if (lines > 450 && !isLegacyTestPath(rel))
                    largeModules.push({ path: rel, lines });
            }
        }
    };
    await walk('');
    return Object.freeze({ isGitRepo: gitRoot !== null, gitRoot, headCommit,
        isDirty: Boolean(status), sourceFileCount, testFileCount, manifests: manifests.sort(),
        isGreenfield: sourceFileCount + testFileCount === 0,
        thirdPartyDependencies: [...dependencies].sort(), largeModules,
        refactoringHint: largeModules.length ? `Consider module splits before adding responsibilities: ${largeModules.map((m) => `${m.path} (${m.lines} LOC)`).join(', ')}.` : null });
}
export function workspaceEnvHeader(env) {
    return `## Immutable workspaceEnv (measured by harness)\n${JSON.stringify(env)}\n` +
        (env.isGitRepo ? '' : 'This workspace has no Git repository. Do not use git commands in gates or integration checks. Provenance uses SHA-256 baseline_hashes.json.\n');
}
