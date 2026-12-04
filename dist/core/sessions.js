import fs from 'node:fs';
import path from 'node:path';
import { getOrthogonHome } from './customize.js';
import { createEmptyFileHistoryState, deleteSessionFileHistory, normalizeFileHistoryState, sameWorkspacePath, } from './fileHistory.js';
import { createEmptySessionUsage } from './usage.js';
import { expandTilde } from './workspace.js';
/** Match persisted local directories independently of display shortening or Windows casing. */
export function matchesSessionWorkspace(session, workspacePath) {
    if (!session.workspacePath || !workspacePath)
        return false;
    if (session.workspacePath.startsWith('ssh://') || workspacePath.startsWith('ssh://')) {
        return session.workspacePath === workspacePath;
    }
    return sameWorkspacePath(expandTilde(session.workspacePath), expandTilde(workspacePath));
}
export function getSessionsDir() {
    return path.join(getOrthogonHome(), 'sessions');
}
function getSessionFilePath(id) {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(getSessionsDir(), `${safeId}.json`);
}
export function deriveFallbackTitle(prompt) {
    const cleaned = prompt
        .replace(/@[^\s]+/g, (m) => m.slice(1))
        .replace(/[`"'#*[\]()]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned)
        return 'New Chat';
    const words = cleaned.split(' ').slice(0, 5).join(' ');
    if (words.length <= 42)
        return words;
    return words.slice(0, 41).trimEnd() + '…';
}
/** Determine whether a ChatEntry represents a real model prompt turn (eligible for /revert). */
export function isRevertibleUserEntry(entry) {
    if (entry.role !== 'user')
        return false;
    if (entry.turnKind === 'prompt')
        return true;
    if (entry.turnKind === 'command')
        return false;
    return !entry.text.trim().startsWith('/');
}
export function createNewSession(params) {
    const now = new Date().toISOString();
    const rand = Math.random().toString(36).slice(2, 7);
    return {
        id: `sess_${Date.now()}_${rand}`,
        title: 'New Chat',
        titleGenerated: false,
        createdAt: now,
        updatedAt: now,
        workspacePath: params.workspacePath,
        modelId: params.modelId ?? null,
        providerName: params.providerName ?? null,
        mode: params.mode ?? 'CODE',
        effort: params.effort ?? 'auto',
        costUsd: 0,
        totalTokens: 0,
        usage: createEmptySessionUsage(),
        entries: [],
        fileHistory: createEmptyFileHistoryState(),
    };
}
const sessionSummaryCache = new Map();
function buildSessionSummary(rec) {
    if (rec.entries.length === 0)
        return null;
    let previewText = '';
    for (let i = rec.entries.length - 1; i >= 0; i--) {
        if (rec.entries[i].text.trim()) {
            previewText = rec.entries[i].text.replace(/\s+/g, ' ').trim();
            break;
        }
    }
    return {
        id: rec.id,
        title: rec.title,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        workspacePath: rec.workspacePath,
        modelId: rec.modelId,
        providerName: rec.providerName,
        messageCount: rec.entries.length,
        previewText,
        costUsd: rec.costUsd,
    };
}
function updateSummaryCache(target, rec) {
    try {
        const st = fs.statSync(target);
        sessionSummaryCache.set(target, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            summary: buildSessionSummary(rec),
        });
    }
    catch {
        sessionSummaryCache.delete(target);
    }
}
/** Persist a chat session atomically when it contains at least one message. */
export function saveSession(session) {
    if (session.entries.length === 0)
        return session;
    const updated = {
        ...session,
        updatedAt: new Date().toISOString(),
    };
    const dir = getSessionsDir();
    fs.mkdirSync(dir, { recursive: true });
    const target = getSessionFilePath(updated.id);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(updated, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
    });
    fs.renameSync(tmp, target);
    updateSummaryCache(target, updated);
    return updated;
}
const sessionWriteQueues = new Map();
/** Persist a chat session asynchronously off the UI thread (serialized per session ID). */
export function saveSessionAsync(session) {
    if (session.entries.length === 0)
        return Promise.resolve(session);
    const updated = {
        ...session,
        updatedAt: new Date().toISOString(),
    };
    const prev = sessionWriteQueues.get(updated.id) ?? Promise.resolve();
    const nextWrite = prev
        .catch(() => { })
        .then(async () => {
        const dir = getSessionsDir();
        await fs.promises.mkdir(dir, { recursive: true });
        const target = getSessionFilePath(updated.id);
        const tmp = `${target}.tmp`;
        const payload = JSON.stringify(updated, null, 2) + '\n';
        await fs.promises.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
        try {
            await fs.promises.rename(tmp, target);
        }
        catch {
            await fs.promises.writeFile(target, payload, { encoding: 'utf8', mode: 0o600 });
        }
        updateSummaryCache(target, updated);
    });
    sessionWriteQueues.set(updated.id, nextWrite);
    return nextWrite.then(() => updated);
}
/** Load a saved chat session by ID, or null if absent/corrupt. */
export function loadSession(id) {
    const target = getSessionFilePath(id);
    try {
        if (!fs.existsSync(target))
            return null;
        const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (!raw || typeof raw.id !== 'string' || !Array.isArray(raw.entries)) {
            return null;
        }
        return {
            id: raw.id,
            title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : 'Untitled Chat',
            titleGenerated: Boolean(raw.titleGenerated),
            createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
            workspacePath: typeof raw.workspacePath === 'string' ? raw.workspacePath : process.cwd(),
            modelId: typeof raw.modelId === 'string' ? raw.modelId : null,
            providerName: typeof raw.providerName === 'string' ? raw.providerName : null,
            mode: raw.mode === 'PLAN' || raw.mode === 'ASK' || raw.mode === 'ORCHESTRATOR'
                ? raw.mode
                : 'CODE',
            effort: typeof raw.effort === 'string' ? raw.effort : 'auto',
            costUsd: typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd) ? raw.costUsd : 0,
            totalTokens: typeof raw.totalTokens === 'number' && Number.isFinite(raw.totalTokens)
                ? raw.totalTokens
                : 0,
            usage: raw.usage && typeof raw.usage === 'object'
                ? {
                    ...createEmptySessionUsage(),
                    ...raw.usage,
                }
                : createEmptySessionUsage(),
            entries: raw.entries,
            fileHistory: normalizeFileHistoryState(raw.fileHistory),
            ...(typeof raw.compactionSummary === 'string' && raw.compactionSummary
                ? { compactionSummary: raw.compactionSummary }
                : {}),
            ...(typeof raw.compactedThroughEntryId === 'string' && raw.compactedThroughEntryId
                ? { compactedThroughEntryId: raw.compactedThroughEntryId }
                : {}),
            ...(typeof raw.compactionCount === 'number' && Number.isFinite(raw.compactionCount)
                ? { compactionCount: raw.compactionCount }
                : {}),
            ...(typeof raw.lastCompactionSavedTokens === 'number' &&
                Number.isFinite(raw.lastCompactionSavedTokens)
                ? { lastCompactionSavedTokens: raw.lastCompactionSavedTokens }
                : {}),
            ...(raw.orchestratorTelemetrySynced &&
                typeof raw.orchestratorTelemetrySynced === 'object' &&
                !Array.isArray(raw.orchestratorTelemetrySynced)
                ? { orchestratorTelemetrySynced: raw.orchestratorTelemetrySynced }
                : {}),
        };
    }
    catch {
        return null;
    }
}
/** List all saved chat sessions ordered newest-first by `updatedAt` (cached by mtime+size). */
export function listSessions() {
    const dir = getSessionsDir();
    if (!fs.existsSync(dir))
        return [];
    let files;
    try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    }
    catch {
        return [];
    }
    const seenTargets = new Set();
    const summaries = [];
    for (const file of files) {
        const id = file.slice(0, -5);
        const target = path.join(dir, file);
        seenTargets.add(target);
        let st = null;
        try {
            st = fs.statSync(target);
        }
        catch {
            continue;
        }
        const cached = sessionSummaryCache.get(target);
        if (cached && cached.size === st.size && Math.abs(cached.mtimeMs - st.mtimeMs) < 1) {
            if (cached.summary)
                summaries.push(cached.summary);
            continue;
        }
        const rec = loadSession(id);
        const summary = rec ? buildSessionSummary(rec) : null;
        sessionSummaryCache.set(target, { mtimeMs: st.mtimeMs, size: st.size, summary });
        if (summary)
            summaries.push(summary);
    }
    for (const key of sessionSummaryCache.keys()) {
        if (!seenTargets.has(key))
            sessionSummaryCache.delete(key);
    }
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
}
export function deleteSession(id, options) {
    const target = getSessionFilePath(id);
    sessionSummaryCache.delete(target);
    try {
        if (fs.existsSync(target)) {
            fs.unlinkSync(target);
        }
    }
    catch {
        // ignore cleanup errors
    }
    if (!options?.keepFileHistory) {
        deleteSessionFileHistory(id);
    }
}
export function formatRelativeTime(iso) {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts))
        return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 45)
        return 'just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60)
        return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24)
        return `${diffHr}h ago`;
    const diffDays = Math.floor(diffHr / 24);
    if (diffDays === 1)
        return 'yesterday';
    if (diffDays < 7)
        return `${diffDays}d ago`;
    const d = new Date(ts);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${months[d.getMonth()]} ${d.getDate()}`;
}
