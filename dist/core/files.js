import fs from 'node:fs';
import path from 'node:path';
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
/** Non-blocking async workspace walker for `@` mention indexing. */
export async function listWorkspaceFilesAsync(cwd, limit = 400) {
    const root = path.resolve(cwd);
    const results = [];
    const queue = [root];
    let visited = 0;
    while (queue.length > 0 && results.length < limit) {
        const dirPath = queue.shift();
        let entries;
        try {
            entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        }
        catch {
            continue;
        }
        entries.sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory())
                return a.isDirectory() ? 1 : -1;
            return a.name.localeCompare(b.name);
        });
        for (const entry of entries) {
            if (results.length >= limit)
                break;
            visited++;
            if (visited % 40 === 0) {
                await new Promise((r) => setImmediate(r));
            }
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) {
                    queue.push(path.join(dirPath, entry.name));
                }
                continue;
            }
            if (!entry.isFile())
                continue;
            const fullPath = path.join(dirPath, entry.name);
            const relPath = path.relative(root, fullPath).split(path.sep).join('/');
            const slashIdx = relPath.lastIndexOf('/');
            const dir = slashIdx >= 0 ? relPath.slice(0, slashIdx + 1) : '';
            const name = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
            const ext = path.extname(name).toLowerCase();
            let sizeBytes = 0;
            try {
                sizeBytes = (await fs.promises.stat(fullPath)).size;
            }
            catch {
                sizeBytes = 0;
            }
            results.push({ relPath, dir, name, ext, sizeBytes });
        }
    }
    return results.sort((a, b) => {
        const depthA = a.relPath.split('/').length;
        const depthB = b.relPath.split('/').length;
        if (depthA !== depthB)
            return depthA - depthB;
        return a.relPath.localeCompare(b.relPath);
    });
}
/** Walk `cwd` recursively (skipping heavy artifacts) to index files for `@` mention. */
export function listWorkspaceFiles(cwd, limit = 400) {
    const root = path.resolve(cwd);
    const results = [];
    const queue = [root];
    while (queue.length > 0 && results.length < limit) {
        const dirPath = queue.shift();
        let entries;
        try {
            entries = fs.readdirSync(dirPath, { withFileTypes: true });
        }
        catch {
            continue;
        }
        entries.sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory())
                return a.isDirectory() ? 1 : -1;
            return a.name.localeCompare(b.name);
        });
        for (const entry of entries) {
            if (results.length >= limit)
                break;
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) {
                    queue.push(path.join(dirPath, entry.name));
                }
                continue;
            }
            if (!entry.isFile())
                continue;
            const fullPath = path.join(dirPath, entry.name);
            const relPath = path.relative(root, fullPath).split(path.sep).join('/');
            const slashIdx = relPath.lastIndexOf('/');
            const dir = slashIdx >= 0 ? relPath.slice(0, slashIdx + 1) : '';
            const name = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
            const ext = path.extname(name).toLowerCase();
            let sizeBytes = 0;
            try {
                sizeBytes = fs.statSync(fullPath).size;
            }
            catch {
                sizeBytes = 0;
            }
            results.push({ relPath, dir, name, ext, sizeBytes });
        }
    }
    return results.sort((a, b) => {
        const depthA = a.relPath.split('/').length;
        const depthB = b.relPath.split('/').length;
        if (depthA !== depthB)
            return depthA - depthB;
        return a.relPath.localeCompare(b.relPath);
    });
}
function subsequenceScore(haystack, needle) {
    let hi = 0;
    let score = 0;
    let streak = 0;
    for (let ni = 0; ni < needle.length; ni++) {
        const ch = needle[ni];
        const found = haystack.indexOf(ch, hi);
        if (found < 0)
            return -1;
        if (found === hi) {
            streak++;
            score += 4 + streak;
        }
        else {
            streak = 0;
            score += 1;
        }
        hi = found + 1;
    }
    return score;
}
/** Filter and rank workspace files for `@` mention queries. */
export function filterWorkspaceFiles(files, query, limit = 50) {
    const q = query.trim().toLowerCase();
    if (!q)
        return files.slice(0, limit);
    const ranked = [];
    for (const file of files) {
        const nameLower = file.name.toLowerCase();
        const relLower = file.relPath.toLowerCase();
        let score = -1;
        if (nameLower.startsWith(q)) {
            score = 1000 - nameLower.length;
        }
        else if (nameLower.includes(q)) {
            score = 700 - nameLower.indexOf(q);
        }
        else if (relLower.includes(q)) {
            score = 450 - relLower.indexOf(q);
        }
        else {
            const sub = subsequenceScore(relLower, q);
            if (sub >= 0) {
                score = 100 + sub;
            }
        }
        if (score >= 0) {
            ranked.push({ file, score });
        }
    }
    ranked.sort((a, b) => {
        if (b.score !== a.score)
            return b.score - a.score;
        return a.file.relPath.localeCompare(b.file.relPath);
    });
    return ranked.slice(0, limit).map((r) => r.file);
}
/** Format byte size into compact human-readable label. */
export function formatFileSize(bytes) {
    if (bytes < 1024)
        return `${bytes} B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
/** Return architectural glyph & Ice-Cyan/Slate accent color by file extension. */
export function getFileGlyph(ext) {
    switch (ext.toLowerCase()) {
        case '.ts':
        case '.tsx':
            return { icon: '◈', color: '#7DD3FC' };
        case '.js':
        case '.jsx':
        case '.mjs':
        case '.cjs':
            return { icon: '◇', color: '#67E8F9' };
        case '.json':
        case '.yaml':
        case '.yml':
        case '.toml':
            return { icon: '◫', color: '#A5B4FC' };
        case '.md':
        case '.txt':
            return { icon: '▤', color: '#94A3B8' };
        case '.png':
        case '.jpg':
        case '.jpeg':
        case '.svg':
        case '.webp':
            return { icon: '▣', color: '#BAE6FD' };
        default:
            return { icon: '▪', color: '#64748B' };
    }
}
