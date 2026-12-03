import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getOrthogonHome } from './customize.js';
import {
  captureWorkspaceTreeSnapshot,
  diffWorkspaceTreeSnapshot,
  restoreWorkspaceTreeSnapshot,
} from './workspaceSnapshot.js';

export const MAX_SNAPSHOTS = 50;
export const MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_DIFF_BYTES = 512 * 1024; // 512 KiB
export const MAX_LCS_LINES = 4000;

export interface FileHistoryBackup {
  /** Content-addressed blob filename (<pathHash16>@<contentHash16>), or null if absent / skippedLarge. */
  backupFileName: string | null;
  size: number;
  mtimeMs: number;
  contentHash: string | null;
  skippedLarge?: boolean;
}

export interface FileHistorySnapshot {
  userEntryId: string;
  timestamp: string;
  workspaceCwd: string;
  backups: Record<string, FileHistoryBackup>;
  gitTreeHash?: string;
}

export interface FileHistoryState {
  snapshots: FileHistorySnapshot[];
  trackedFiles: string[];
  /** Preserves earliest pre-session backups if old snapshots were evicted or truncated conversation-only. */
  baselineBackups?: Record<string, FileHistoryBackup>;
  sequence: number;
}

export interface SnapshotDiffStats {
  filesChanged: string[];
  insertions: number;
  deletions: number;
  skippedDiffFiles: string[];
}

function getFileHistoryRoot(): string {
  const cfgOverride = process.env.ORTHOGON_CONFIG_PATH?.trim();
  const base = cfgOverride ? path.dirname(path.resolve(cfgOverride)) : getOrthogonHome();
  return path.join(base, 'file-history');
}

export function getFileHistorySessionDir(sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  return path.join(getFileHistoryRoot(), safeId);
}

export function createEmptyFileHistoryState(): FileHistoryState {
  return {
    snapshots: [],
    trackedFiles: [],
    sequence: 0,
  };
}

function isValidBackup(raw: unknown): raw is FileHistoryBackup {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Partial<FileHistoryBackup>;
  const validName = obj.backupFileName === null || typeof obj.backupFileName === 'string';
  const validHash = obj.contentHash === null || typeof obj.contentHash === 'string';
  return (
    validName &&
    validHash &&
    typeof obj.size === 'number' &&
    Number.isFinite(obj.size) &&
    typeof obj.mtimeMs === 'number' &&
    Number.isFinite(obj.mtimeMs)
  );
}

/** Validate and normalize persisted FileHistoryState (safe on missing/legacy session fields). */
export function normalizeFileHistoryState(raw: unknown): FileHistoryState {
  if (!raw || typeof raw !== 'object') return createEmptyFileHistoryState();
  const obj = raw as Partial<FileHistoryState>;
  const snapshots: FileHistorySnapshot[] = [];
  if (Array.isArray(obj.snapshots)) {
    for (const s of obj.snapshots) {
      if (!s || typeof s !== 'object') continue;
      const snap = s as Partial<FileHistorySnapshot>;
      if (typeof snap.userEntryId !== 'string' || !snap.userEntryId) continue;
      const backups: Record<string, FileHistoryBackup> = {};
      if (snap.backups && typeof snap.backups === 'object') {
        for (const [k, v] of Object.entries(snap.backups)) {
          if (isValidBackup(v)) backups[k] = { ...v };
        }
      }
      snapshots.push({
        userEntryId: snap.userEntryId,
        timestamp: typeof snap.timestamp === 'string' ? snap.timestamp : new Date().toISOString(),
        workspaceCwd: typeof snap.workspaceCwd === 'string' ? snap.workspaceCwd : '',
        backups,
        ...(typeof snap.gitTreeHash === 'string' && snap.gitTreeHash
          ? { gitTreeHash: snap.gitTreeHash }
          : {}),
      });
    }
  }

  const trackedSet = new Set<string>();
  if (Array.isArray(obj.trackedFiles)) {
    for (const f of obj.trackedFiles) {
      if (typeof f === 'string' && f) trackedSet.add(f);
    }
  }
  for (const s of snapshots) {
    for (const k of Object.keys(s.backups)) trackedSet.add(k);
  }

  let baselineBackups: Record<string, FileHistoryBackup> | undefined;
  if (obj.baselineBackups && typeof obj.baselineBackups === 'object') {
    baselineBackups = {};
    for (const [k, v] of Object.entries(obj.baselineBackups)) {
      if (isValidBackup(v)) {
        baselineBackups[k] = { ...v };
        trackedSet.add(k);
      }
    }
    if (Object.keys(baselineBackups).length === 0) baselineBackups = undefined;
  }

  return {
    snapshots,
    trackedFiles: Array.from(trackedSet),
    ...(baselineBackups ? { baselineBackups } : {}),
    sequence: typeof obj.sequence === 'number' && Number.isFinite(obj.sequence) ? obj.sequence : 0,
  };
}

/** Compare two workspace paths accounting for Windows case-insensitivity and trailing separators. */
export function sameWorkspacePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  if (process.platform === 'win32') {
    return na.toLowerCase() === nb.toLowerCase();
  }
  return na === nb;
}

/** Convert an absolute path to a compact POSIX workspace-relative tracking key when inside cwd. */
export function toTrackingPath(absPath: string, workspaceCwd: string): string {
  const resolvedAbs = path.resolve(absPath);
  const resolvedCwd = path.resolve(workspaceCwd);
  const rel = path.relative(resolvedCwd, resolvedAbs);
  const isOutside =
    !rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (!isOutside) {
    return rel.split(path.sep).join('/');
  }
  if (sameWorkspacePath(resolvedAbs, resolvedCwd)) {
    return '.';
  }
  return resolvedAbs.split(path.sep).join('/');
}

/** Resolve a stored tracking key back to an absolute disk path inside workspaceCwd. */
export function fromTrackingPath(trackingPath: string, workspaceCwd: string): string {
  const osRel = trackingPath.split('/').join(path.sep);
  if (path.isAbsolute(osRel)) return path.resolve(osRel);
  return path.resolve(workspaceCwd, osRel);
}

function makeBlobFileName(trackingPath: string, contentHash: string): string {
  const pathHash = crypto.createHash('sha256').update(trackingPath).digest('hex').slice(0, 16);
  return `${pathHash}@${contentHash.slice(0, 16)}`;
}

async function streamSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 65536 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'ENOENT'
  );
}

function sameMtimeAndSize(size: number, mtimeMs: number, prev: FileHistoryBackup): boolean {
  return (
    size === prev.size &&
    Math.abs(mtimeMs - prev.mtimeMs) < 1
  );
}

async function ensureBlobOnDisk(
  sessionId: string,
  srcPath: string,
  trackingPath: string,
  contentHash: string,
  mode: number,
): Promise<string> {
  const blobName = makeBlobFileName(trackingPath, contentHash);
  const dir = getFileHistorySessionDir(sessionId);
  const destPath = path.join(dir, blobName);

  // Content-addressed blobs are immutable: skip copy if blob already exists.
  if (fs.existsSync(destPath)) {
    return blobName;
  }

  try {
    await fs.promises.copyFile(srcPath, destPath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.copyFile(srcPath, destPath);
  }
  try {
    await fs.promises.chmod(destPath, mode);
  } catch {
    // Windows chmod granularity differences are non-fatal
  }
  return blobName;
}

async function captureBackupForFile(params: {
  sessionId: string;
  absPath: string;
  trackingPath: string;
  prevBackup?: FileHistoryBackup;
  maxBackupBytes: number;
}): Promise<FileHistoryBackup> {
  const { sessionId, absPath, trackingPath, prevBackup, maxBackupBytes } = params;

  let st: fs.Stats;
  try {
    st = await fs.promises.stat(absPath);
  } catch (err) {
    if (isEnoent(err)) {
      return { backupFileName: null, size: 0, mtimeMs: 0, contentHash: null };
    }
    throw err;
  }

  if (st.size > maxBackupBytes) {
    return {
      backupFileName: null,
      size: st.size,
      mtimeMs: st.mtimeMs,
      contentHash: null,
      skippedLarge: true,
    };
  }

  // O(1) stat fast path when file was already snapshotted with matching size & mtime.
  if (
    prevBackup &&
    !prevBackup.skippedLarge &&
    prevBackup.backupFileName !== null &&
    sameMtimeAndSize(st.size, st.mtimeMs, prevBackup)
  ) {
    return prevBackup;
  }

  const contentHash = await streamSha256(absPath);

  // Content deduplication when mtime touched without content change.
  if (
    prevBackup &&
    !prevBackup.skippedLarge &&
    prevBackup.backupFileName !== null &&
    prevBackup.contentHash === contentHash
  ) {
    return {
      backupFileName: prevBackup.backupFileName,
      size: st.size,
      mtimeMs: st.mtimeMs,
      contentHash,
    };
  }

  const blobName = await ensureBlobOnDisk(sessionId, absPath, trackingPath, contentHash, st.mode);
  return {
    backupFileName: blobName,
    size: st.size,
    mtimeMs: st.mtimeMs,
    contentHash,
  };
}

function mergeBaselineFromEvicted(
  existingBaseline: Record<string, FileHistoryBackup> | undefined,
  evicted: FileHistorySnapshot[],
): Record<string, FileHistoryBackup> | undefined {
  const next: Record<string, FileHistoryBackup> = { ...(existingBaseline ?? {}) };
  for (const snap of evicted) {
    for (const [file, backup] of Object.entries(snap.backups)) {
      if (!(file in next)) {
        next[file] = backup;
      }
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Record a turn-start snapshot of all currently tracked files before the agent loop runs. */
export async function fileHistoryMakeTurnSnapshot(params: {
  sessionId: string;
  state: FileHistoryState;
  userEntryId: string;
  workspaceCwd: string;
  maxBackupBytes?: number;
  captureWorkspaceTree?: boolean;
  signal?: AbortSignal;
}): Promise<FileHistoryState> {
  const { sessionId, state, userEntryId, workspaceCwd } = params;
  const maxBackupBytes = params.maxBackupBytes ?? MAX_BACKUP_FILE_BYTES;
  const latest = state.snapshots[state.snapshots.length - 1];
  const backups: Record<string, FileHistoryBackup> = {};

  const gitTreePromise =
    params.captureWorkspaceTree === true && !params.signal?.aborted
      ? captureWorkspaceTreeSnapshot(workspaceCwd, params.signal).catch(() => null)
      : Promise.resolve(null);

  if (state.trackedFiles.length > 0) {
    await Promise.all(
      state.trackedFiles.map(async (trackingPath) => {
        const absPath = fromTrackingPath(trackingPath, workspaceCwd);
        const prev = latest?.backups[trackingPath];
        backups[trackingPath] = await captureBackupForFile({
          sessionId,
          absPath,
          trackingPath,
          prevBackup: prev,
          maxBackupBytes,
        });
      }),
    );
  }

  const gitTreeHash = await gitTreePromise;

  const nextSnap: FileHistorySnapshot = {
    userEntryId,
    timestamp: new Date().toISOString(),
    workspaceCwd: path.resolve(workspaceCwd),
    backups,
    ...(gitTreeHash ? { gitTreeHash } : {}),
  };

  let allSnapshots = [...state.snapshots, nextSnap];
  let baselineBackups = state.baselineBackups;
  if (allSnapshots.length > MAX_SNAPSHOTS) {
    const excess = allSnapshots.length - MAX_SNAPSHOTS;
    const evicted = allSnapshots.slice(0, excess);
    allSnapshots = allSnapshots.slice(excess);
    baselineBackups = mergeBaselineFromEvicted(baselineBackups, evicted);
  }

  return {
    snapshots: allSnapshots,
    trackedFiles: [...state.trackedFiles],
    ...(baselineBackups ? { baselineBackups } : {}),
    sequence: state.sequence + 1,
  };
}

/**
 * Return an async pre-mutation hook that captures a file's pre-edit/pre-write state into
 * the active turn snapshot once per turn, serializing concurrent calls for the same path.
 */
export function createTurnMutationTracker(params: {
  sessionId: string;
  workspaceCwd: string;
  getState: () => FileHistoryState;
  setState: (next: FileHistoryState) => void;
  maxBackupBytes?: number;
}): (absPath: string) => Promise<void> {
  const { sessionId, workspaceCwd, getState, setState } = params;
  const maxBackupBytes = params.maxBackupBytes ?? MAX_BACKUP_FILE_BYTES;
  const inFlight = new Map<string, Promise<void>>();

  return async (absPath: string): Promise<void> => {
    const trackingPath = toTrackingPath(absPath, workspaceCwd);
    const prev = inFlight.get(trackingPath) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        const current = getState();
        const latest = current.snapshots[current.snapshots.length - 1];
        if (!latest) return;
        // Preserve the pre-turn state if this file was already captured in the active turn.
        if (trackingPath in latest.backups) return;

        const backup = await captureBackupForFile({
          sessionId,
          absPath: path.resolve(absPath),
          trackingPath,
          maxBackupBytes,
        });

        const fresh = getState();
        const freshLastIdx = fresh.snapshots.length - 1;
        if (freshLastIdx < 0) return;
        const freshLast = fresh.snapshots[freshLastIdx];
        if (trackingPath in freshLast.backups) return;

        const nextTracked = fresh.trackedFiles.includes(trackingPath)
          ? fresh.trackedFiles
          : [...fresh.trackedFiles, trackingPath];
        const nextSnapshots = fresh.snapshots.slice();
        nextSnapshots[freshLastIdx] = {
          ...freshLast,
          backups: {
            ...freshLast.backups,
            [trackingPath]: backup,
          },
        };
        setState({
          ...fresh,
          snapshots: nextSnapshots,
          trackedFiles: nextTracked,
        });
      });

    inFlight.set(trackingPath, run);
    try {
      await run;
    } finally {
      if (inFlight.get(trackingPath) === run) {
        inFlight.delete(trackingPath);
      }
    }
  };
}

function findSnapshotIndex(state: FileHistoryState, userEntryId: string): number {
  for (let i = state.snapshots.length - 1; i >= 0; i--) {
    if (state.snapshots[i].userEntryId === userEntryId) return i;
  }
  return -1;
}

function resolveBackupForSnapshot(
  state: FileHistoryState,
  snapIdx: number,
  trackingPath: string,
): FileHistoryBackup | undefined {
  const snap = state.snapshots[snapIdx];
  if (snap && snap.backups[trackingPath]) {
    return snap.backups[trackingPath];
  }
  // File had not been modified as of target snapshot: resolve earliest known pre-mutation state.
  if (state.baselineBackups?.[trackingPath]) {
    return state.baselineBackups[trackingPath];
  }
  for (let i = snapIdx + 1; i < state.snapshots.length; i++) {
    const b = state.snapshots[i].backups[trackingPath];
    if (b) return b;
  }
  for (let i = 0; i < Math.min(snapIdx, state.snapshots.length); i++) {
    const b = state.snapshots[i].backups[trackingPath];
    if (b) return b;
  }
  return undefined;
}

/** Verify whether code restore is safe for the selected checkpoint and active workspace. */
export function fileHistoryCheckWorkspace(
  state: FileHistoryState,
  userEntryId: string,
  currentWorkspaceCwd: string,
  isSshWorkspace: boolean,
): { ok: boolean; reason?: string } {
  if (isSshWorkspace) {
    return { ok: false, reason: 'SSH workspace preview active; code restore disabled.' };
  }
  const idx = findSnapshotIndex(state, userEntryId);
  if (idx < 0) {
    return { ok: false, reason: 'No file checkpoint recorded for this turn.' };
  }
  const snap = state.snapshots[idx];
  if (!snap.workspaceCwd || !sameWorkspacePath(snap.workspaceCwd, currentWorkspaceCwd)) {
    return {
      ok: false,
      reason: 'Workspace changed since this checkpoint; code restore disabled.',
    };
  }
  return { ok: true };
}

async function hasDiskFileChanged(
  sessionId: string,
  absPath: string,
  backup: FileHistoryBackup,
): Promise<boolean> {
  let st: fs.Stats | null = null;
  try {
    st = await fs.promises.stat(absPath);
  } catch (err) {
    if (!isEnoent(err)) return true;
  }

  if (backup.backupFileName === null) {
    if (backup.skippedLarge) return false;
    return st !== null;
  }

  if (!st) return true;
  if (st.size !== backup.size) return true;
  if (Math.abs(st.mtimeMs - backup.mtimeMs) < 1) return false;

  if (!backup.contentHash) return true;
  const blobPath = path.join(getFileHistorySessionDir(sessionId), backup.backupFileName);
  if (!fs.existsSync(blobPath)) return true;
  const diskHash = await streamSha256(absPath);
  return diskHash !== backup.contentHash;
}

async function areBackupsDifferent(
  sessionId: string,
  a: FileHistoryBackup,
  b: FileHistoryBackup,
): Promise<boolean> {
  if (a.skippedLarge || b.skippedLarge) return false;
  if ((a.backupFileName === null) !== (b.backupFileName === null)) return true;
  if (a.backupFileName === null && b.backupFileName === null) return false;
  if (a.contentHash && b.contentHash) return a.contentHash !== b.contentHash;
  if (a.backupFileName === b.backupFileName) return false;
  const pA = path.join(getFileHistorySessionDir(sessionId), a.backupFileName!);
  const pB = path.join(getFileHistorySessionDir(sessionId), b.backupFileName!);
  if (!fs.existsSync(pA) || !fs.existsSync(pB)) return true;
  const [hA, hB] = await Promise.all([streamSha256(pA), streamSha256(pB)]);
  return hA !== hB;
}

/**
 * Stream a file into compact 32-bit FNV-1a line hashes without retaining UTF-8 strings on the heap.
 * Returns null if the file exceeds MAX_DIFF_BYTES or contains NUL bytes (binary).
 */
async function readFileLineHashes(filePath: string): Promise<Uint32Array | null> {
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(filePath);
  } catch (err) {
    if (isEnoent(err)) return new Uint32Array(0);
    return null;
  }
  if (st.size > MAX_DIFF_BYTES) return null;
  if (st.size === 0) return new Uint32Array(0);

  return new Promise((resolve) => {
    const hashes: number[] = [];
    let h = 2166136261 >>> 0;
    let hasBytesInLine = false;
    let endsWithNewline = false;
    let aborted = false;

    const stream = fs.createReadStream(filePath, { highWaterMark: 65536 });
    stream.on('data', (chunk: Buffer | string) => {
      if (aborted) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      for (let i = 0; i < buf.length; i++) {
        const byte = buf[i];
        if (byte === 0) {
          aborted = true;
          stream.destroy();
          resolve(null);
          return;
        }
        if (byte === 0x0d) continue; // ignore CR for LF normalization
        if (byte === 0x0a) {
          hashes.push(h >>> 0);
          h = 2166136261 >>> 0;
          hasBytesInLine = false;
          endsWithNewline = true;
        } else {
          h = Math.imul(h ^ byte, 16777619) >>> 0;
          hasBytesInLine = true;
          endsWithNewline = false;
        }
      }
    });
    stream.on('error', () => {
      if (!aborted) resolve(null);
    });
    stream.on('end', () => {
      if (aborted) return;
      if (hasBytesInLine || (!endsWithNewline && hashes.length > 0)) {
        hashes.push(h >>> 0);
      }
      resolve(Uint32Array.from(hashes));
    });
  });
}

function diffLineHashArrays(
  before: Uint32Array,
  after: Uint32Array,
): { insertions: number; deletions: number } {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start++;
  }
  let endA = before.length;
  let endB = after.length;
  while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) {
    endA--;
    endB--;
  }

  const lenA = endA - start;
  const lenB = endB - start;
  if (lenA === 0) return { insertions: lenB, deletions: 0 };
  if (lenB === 0) return { insertions: 0, deletions: lenA };

  // Use 2-row O(min(N,M))-space LCS DP when the changed slice fits within bounds.
  if (lenA + lenB <= MAX_LCS_LINES && lenA * lenB <= 4_000_000) {
    const swap = lenB > lenA;
    const cols = swap ? lenA : lenB;
    const rows = swap ? lenB : lenA;
    let prev = new Int32Array(cols + 1);
    let curr = new Int32Array(cols + 1);

    for (let i = 1; i <= rows; i++) {
      const aVal = swap ? after[start + i - 1] : before[start + i - 1];
      curr.fill(0);
      for (let j = 1; j <= cols; j++) {
        const bVal = swap ? before[start + j - 1] : after[start + j - 1];
        if (aVal === bVal) {
          curr[j] = prev[j - 1] + 1;
        } else {
          curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
        }
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }

    const lcs = prev[cols];
    return {
      deletions: lenA - lcs,
      insertions: lenB - lcs,
    };
  }

  // Fallback O(N) multiset frequency intersection for very large hunks.
  const counts = new Map<number, number>();
  for (let i = start; i < endA; i++) {
    counts.set(before[i], (counts.get(before[i]) ?? 0) + 1);
  }
  let matched = 0;
  for (let i = start; i < endB; i++) {
    const c = counts.get(after[i]) ?? 0;
    if (c > 0) {
      counts.set(after[i], c - 1);
      matched++;
    }
  }
  return {
    deletions: lenA - matched,
    insertions: lenB - matched,
  };
}

async function computeDiffBetweenPaths(
  beforePath: string | null,
  afterPath: string | null,
): Promise<{ insertions: number; deletions: number; skippedDiff: boolean }> {
  const beforeHashes = beforePath ? await readFileLineHashes(beforePath) : new Uint32Array(0);
  const afterHashes = afterPath ? await readFileLineHashes(afterPath) : new Uint32Array(0);
  if (beforeHashes === null || afterHashes === null) {
    return { insertions: 0, deletions: 0, skippedDiff: true };
  }
  const counts = diffLineHashArrays(beforeHashes, afterHashes);
  return { ...counts, skippedDiff: false };
}

/** Compute cumulative diff stats between a checkpoint snapshot and current disk state. */
export async function fileHistoryGetDiffStats(params: {
  sessionId: string;
  state: FileHistoryState;
  userEntryId: string;
  workspaceCwd: string;
}): Promise<SnapshotDiffStats> {
  const { sessionId, state, userEntryId, workspaceCwd } = params;
  const empty: SnapshotDiffStats = {
    filesChanged: [],
    insertions: 0,
    deletions: 0,
    skippedDiffFiles: [],
  };
  const snapIdx = findSnapshotIndex(state, userEntryId);
  if (snapIdx < 0) return empty;
  const snap = state.snapshots[snapIdx];
  const effectiveCwd = snap.workspaceCwd || workspaceCwd;
  const dir = getFileHistorySessionDir(sessionId);

  const filesChanged: string[] = [];
  const skippedDiffFiles: string[] = [];
  let insertions = 0;
  let deletions = 0;

  await Promise.all(
    state.trackedFiles.map(async (trackingPath) => {
      const target = resolveBackupForSnapshot(state, snapIdx, trackingPath);
      if (!target || target.skippedLarge) return;
      const absPath = fromTrackingPath(trackingPath, effectiveCwd);
      if (!(await hasDiskFileChanged(sessionId, absPath, target))) return;

      filesChanged.push(trackingPath);
      const beforePath = target.backupFileName ? path.join(dir, target.backupFileName) : null;
      const afterPath = fs.existsSync(absPath) ? absPath : null;
      const d = await computeDiffBetweenPaths(beforePath, afterPath);
      if (d.skippedDiff) {
        skippedDiffFiles.push(trackingPath);
      } else {
        insertions += d.insertions;
        deletions += d.deletions;
      }
    }),
  );

  if (snap.gitTreeHash) {
    const treeChanged = await diffWorkspaceTreeSnapshot(effectiveCwd, snap.gitTreeHash).catch(
      () => [],
    );
    const seen = new Set(filesChanged);
    for (const rel of treeChanged) {
      if (!seen.has(rel)) {
        seen.add(rel);
        filesChanged.push(rel);
      }
    }
  }

  filesChanged.sort();
  skippedDiffFiles.sort();
  return { filesChanged, insertions, deletions, skippedDiffFiles };
}

/** Compute diff stats for a single turn (compared against nextUserEntryId or current disk). */
export async function fileHistoryGetTurnDeltaStats(params: {
  sessionId: string;
  state: FileHistoryState;
  userEntryId: string;
  nextUserEntryId?: string;
  workspaceCwd: string;
}): Promise<SnapshotDiffStats> {
  if (!params.nextUserEntryId) {
    return fileHistoryGetDiffStats({
      sessionId: params.sessionId,
      state: params.state,
      userEntryId: params.userEntryId,
      workspaceCwd: params.workspaceCwd,
    });
  }

  const { sessionId, state, userEntryId, nextUserEntryId } = params;
  const idxA = findSnapshotIndex(state, userEntryId);
  const idxB = findSnapshotIndex(state, nextUserEntryId);
  if (idxA < 0 || idxB < 0) {
    return { filesChanged: [], insertions: 0, deletions: 0, skippedDiffFiles: [] };
  }

  const dir = getFileHistorySessionDir(sessionId);
  const filesChanged: string[] = [];
  const skippedDiffFiles: string[] = [];
  let insertions = 0;
  let deletions = 0;

  await Promise.all(
    state.trackedFiles.map(async (trackingPath) => {
      const bA = resolveBackupForSnapshot(state, idxA, trackingPath);
      const bB = resolveBackupForSnapshot(state, idxB, trackingPath);
      if (!bA || !bB) return;
      if (!(await areBackupsDifferent(sessionId, bA, bB))) return;

      filesChanged.push(trackingPath);
      const pA = bA.backupFileName ? path.join(dir, bA.backupFileName) : null;
      const pB = bB.backupFileName ? path.join(dir, bB.backupFileName) : null;
      const d = await computeDiffBetweenPaths(pA, pB);
      if (d.skippedDiff) {
        skippedDiffFiles.push(trackingPath);
      } else {
        insertions += d.insertions;
        deletions += d.deletions;
      }
    }),
  );

  filesChanged.sort();
  skippedDiffFiles.sort();
  return { filesChanged, insertions, deletions, skippedDiffFiles };
}

/** Restore tracked workspace files on disk to their pre-turn checkpoint for userEntryId. */
export async function fileHistoryRewind(params: {
  sessionId: string;
  state: FileHistoryState;
  userEntryId: string;
  workspaceCwd: string;
  isSshWorkspace: boolean;
}): Promise<{ filesChanged: string[]; skippedLarge: string[] }> {
  const { sessionId, state, userEntryId, workspaceCwd, isSshWorkspace } = params;
  const wsCheck = fileHistoryCheckWorkspace(state, userEntryId, workspaceCwd, isSshWorkspace);
  if (!wsCheck.ok) {
    throw new Error(wsCheck.reason || 'Workspace mismatch during revert');
  }

  const snapIdx = findSnapshotIndex(state, userEntryId);
  const snap = state.snapshots[snapIdx];
  const dir = getFileHistorySessionDir(sessionId);
  const filesChanged: string[] = [];
  const skippedLarge: string[] = [];

  for (const trackingPath of state.trackedFiles) {
    const target = resolveBackupForSnapshot(state, snapIdx, trackingPath);
    if (!target) continue;
    if (target.skippedLarge) {
      skippedLarge.push(trackingPath);
      continue;
    }

    const absPath = fromTrackingPath(trackingPath, snap.workspaceCwd);
    if (target.backupFileName === null) {
      try {
        await fs.promises.unlink(absPath);
        filesChanged.push(trackingPath);
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
      continue;
    }

    const changed = await hasDiskFileChanged(sessionId, absPath, target);
    if (!changed) continue;

    const blobPath = path.join(dir, target.backupFileName);
    if (!fs.existsSync(blobPath)) {
      throw new Error(`Missing backup blob for ${trackingPath}`);
    }

    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    await fs.promises.copyFile(blobPath, absPath);
    try {
      const blobStat = await fs.promises.stat(blobPath);
      await fs.promises.chmod(absPath, blobStat.mode);
    } catch {
      // Non-fatal on Windows
    }
    filesChanged.push(trackingPath);
  }

  if (snap.gitTreeHash) {
    const treeRes = await restoreWorkspaceTreeSnapshot(snap.workspaceCwd, snap.gitTreeHash).catch(
      () => ({ ok: false, filesChanged: [] }),
    );
    const seen = new Set(filesChanged);
    const skipSet = new Set(skippedLarge);
    for (const rel of treeRes.filesChanged) {
      if (!seen.has(rel) && !skipSet.has(rel)) {
        seen.add(rel);
        filesChanged.push(rel);
      }
    }
  }

  return { filesChanged, skippedLarge };
}

/**
 * Truncate snapshot history strictly before userEntryId after a conversation revert.
 * When codeRestored=false (conversation-only revert), preserve earliest baselines in
 * baselineBackups so files remaining on disk stay tracked and revertible later.
 */
export function truncateFileHistoryAfterRevert(
  state: FileHistoryState,
  userEntryId: string,
  codeRestored: boolean,
): FileHistoryState {
  const idx = findSnapshotIndex(state, userEntryId);
  if (idx < 0) return state;

  const kept = state.snapshots.slice(0, idx);
  const removed = state.snapshots.slice(idx);

  if (codeRestored) {
    const keptTracked = new Set<string>();
    for (const s of kept) {
      for (const k of Object.keys(s.backups)) keptTracked.add(k);
    }
    let nextBaseline: Record<string, FileHistoryBackup> | undefined;
    if (kept.length > 0 && state.baselineBackups) {
      nextBaseline = {};
      for (const [k, v] of Object.entries(state.baselineBackups)) {
        if (keptTracked.has(k)) nextBaseline[k] = v;
      }
      if (Object.keys(nextBaseline).length === 0) nextBaseline = undefined;
    }
    return {
      snapshots: kept,
      trackedFiles: Array.from(keptTracked),
      ...(nextBaseline ? { baselineBackups: nextBaseline } : {}),
      sequence: state.sequence + 1,
    };
  }

  // Conversation-only: retain trackedFiles and earliest baseline backup per file.
  const nextBaseline = mergeBaselineFromEvicted(state.baselineBackups, removed);
  return {
    snapshots: kept,
    trackedFiles: [...state.trackedFiles],
    ...(nextBaseline ? { baselineBackups: nextBaseline } : {}),
    sequence: state.sequence + 1,
  };
}

/** Remove backup blobs inside the session directory no longer referenced by snapshots/baselines. */
export async function pruneUnreferencedBackups(
  sessionId: string,
  state: FileHistoryState,
): Promise<void> {
  const dir = getFileHistorySessionDir(sessionId);
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }

  const referenced = new Set<string>();
  for (const s of state.snapshots) {
    for (const b of Object.values(s.backups)) {
      if (b.backupFileName) referenced.add(b.backupFileName);
    }
  }
  if (state.baselineBackups) {
    for (const b of Object.values(state.baselineBackups)) {
      if (b.backupFileName) referenced.add(b.backupFileName);
    }
  }

  await Promise.all(
    entries.map(async (file) => {
      if (!referenced.has(file)) {
        await fs.promises.unlink(path.join(dir, file)).catch(() => {});
      }
    }),
  );
}

/** Delete all disk backup blobs for a deleted session. */
export function deleteSessionFileHistory(sessionId: string): void {
  const dir = getFileHistorySessionDir(sessionId);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}
