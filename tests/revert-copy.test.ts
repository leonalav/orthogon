import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  reconstructHistoryMessages,
  runAgentTurn,
  type LlmRunner,
} from '../src/core/agent.js';
import {
  buildOsc52Sequence,
  collectRecentAssistantReplies,
  copyTextToClipboard,
  extractCodeBlocks,
  parseCopyArgs,
  sanitizeLangExtension,
} from '../src/core/clipboard.js';
import { filterSlashCommands, getSlashCommands } from '../src/core/commands.js';
import {
  createDefaultPermissionConfig,
  createEmptyConfig,
  loadConfig,
  saveConfig,
  setCopyFullResponse,
  type ConfiguredProvider,
} from '../src/core/config.js';
import {
  createEmptyFileHistoryState,
  createTurnMutationTracker,
  fileHistoryCheckWorkspace,
  fileHistoryGetDiffStats,
  fileHistoryGetTurnDeltaStats,
  fileHistoryMakeTurnSnapshot,
  fileHistoryRewind,
  getFileHistorySessionDir,
  pruneUnreferencedBackups,
  truncateFileHistoryAfterRevert,
} from '../src/core/fileHistory.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import {
  createNewSession,
  deleteSession,
  isRevertibleUserEntry,
  listSessions,
  saveSession,
} from '../src/core/sessions.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import type { WorkspaceInfo } from '../src/core/workspace.js';

function makeTempEnv(t: test.TestContext): { root: string; ws: string; cfgPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-revert-'));
  const ws = path.join(root, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  const cfgDir = path.join(root, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgPath = path.join(cfgDir, 'config.json');

  const prevCfg = process.env.ORTHOGON_CONFIG_PATH;
  const prevHome = process.env.ORTHOGON_HOME;
  process.env.ORTHOGON_CONFIG_PATH = cfgPath;
  process.env.ORTHOGON_HOME = cfgDir;

  t.after(() => {
    if (prevCfg === undefined) delete process.env.ORTHOGON_CONFIG_PATH;
    else process.env.ORTHOGON_CONFIG_PATH = prevCfg;
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, ws, cfgPath };
}

test('fileHistory: multi-edit in one turn preserves pre-turn backup, tracks new files, and rewinds disk', async (t) => {
  const { ws } = makeTempEnv(t);
  const fileA = path.join(ws, 'a.ts');
  const fileCreated = path.join(ws, 'nested', 'created.ts');
  fs.writeFileSync(fileA, 'line 1\nline 2\n', 'utf8');

  const sessionId = 'sess_fh_1';
  let state = createEmptyFileHistoryState();

  // Turn 1 starts
  state = await fileHistoryMakeTurnSnapshot({
    sessionId,
    state,
    userEntryId: 'u1',
    workspaceCwd: ws,
  });

  const track = createTurnMutationTracker({
    sessionId,
    workspaceCwd: ws,
    getState: () => state,
    setState: (next) => {
      state = next;
    },
  });

  // First edit on a.ts -> snapshots 'line 1\nline 2\n'
  await track(fileA);
  fs.writeFileSync(fileA, 'line 1\nline 2 edited\n', 'utf8');

  // Second edit on a.ts in same turn -> must NOT overwrite u1 pre-turn backup
  await track(fileA);
  fs.writeFileSync(fileA, 'line 1\nline 2 edited twice\nline 3\n', 'utf8');

  // Create new file in Turn 1 -> records backupFileName: null
  await track(fileCreated);
  fs.mkdirSync(path.dirname(fileCreated), { recursive: true });
  fs.writeFileSync(fileCreated, 'export const created = 1;\nexport const two = 2;\n', 'utf8');

  // Turn 2 starts: snapshots current state before u2
  state = await fileHistoryMakeTurnSnapshot({
    sessionId,
    state,
    userEntryId: 'u2',
    workspaceCwd: ws,
  });

  // Re-running snapshot with unchanged mtimeMs+size reuses the exact same backup object
  const beforeNoop = state.snapshots[1].backups['a.ts'];
  state = await fileHistoryMakeTurnSnapshot({
    sessionId,
    state,
    userEntryId: 'u2b',
    workspaceCwd: ws,
  });
  const afterNoop = state.snapshots[2].backups['a.ts'];
  assert.equal(afterNoop.backupFileName, beforeNoop.backupFileName);

  // Edit created.ts in Turn 2
  await track(fileCreated);
  fs.writeFileSync(fileCreated, 'export const created = 99;\n', 'utf8');

  // Cumulative diff from u1 to disk shows a.ts and nested/created.ts changed
  const diffFromU1 = await fileHistoryGetDiffStats({
    sessionId,
    state,
    userEntryId: 'u1',
    workspaceCwd: ws,
  });
  assert.equal(diffFromU1.filesChanged.length, 2);
  assert.ok(diffFromU1.insertions > 0);

  // Turn 1 delta (u1 -> u2) includes both files touched in Turn 1
  const u1Delta = await fileHistoryGetTurnDeltaStats({
    sessionId,
    state,
    userEntryId: 'u1',
    nextUserEntryId: 'u2',
    workspaceCwd: ws,
  });
  assert.equal(u1Delta.filesChanged.length, 2);

  // Rewind to u2 restores created.ts to end-of-Turn-1 state while keeping a.ts edits
  await fileHistoryRewind({
    sessionId,
    state,
    userEntryId: 'u2',
    workspaceCwd: ws,
    isSshWorkspace: false,
  });
  assert.equal(
    fs.readFileSync(fileCreated, 'utf8'),
    'export const created = 1;\nexport const two = 2;\n',
  );
  assert.equal(
    fs.readFileSync(fileA, 'utf8'),
    'line 1\nline 2 edited twice\nline 3\n',
  );

  // Rewind to u1 restores a.ts to original v0 and deletes created.ts
  await fileHistoryRewind({
    sessionId,
    state,
    userEntryId: 'u1',
    workspaceCwd: ws,
    isSshWorkspace: false,
  });
  assert.equal(fs.readFileSync(fileA, 'utf8'), 'line 1\nline 2\n');
  assert.equal(fs.existsSync(fileCreated), false);
});

test('fileHistory: truncateFileHistoryAfterRevert preserves baselines on conversation-only and prunes blobs on code restore', async (t) => {
  const { ws } = makeTempEnv(t);
  const fileA = path.join(ws, 'keep.ts');
  const fileNew = path.join(ws, 'temp.ts');
  fs.writeFileSync(fileA, 'orig\n', 'utf8');

  const sessionId = 'sess_fh_gc';
  let state = createEmptyFileHistoryState();

  state = await fileHistoryMakeTurnSnapshot({
    sessionId,
    state,
    userEntryId: 'u1',
    workspaceCwd: ws,
  });
  const track = createTurnMutationTracker({
    sessionId,
    workspaceCwd: ws,
    getState: () => state,
    setState: (next) => {
      state = next;
    },
  });
  await track(fileA);
  fs.writeFileSync(fileA, 'modified\n', 'utf8');
  await track(fileNew);
  fs.writeFileSync(fileNew, 'new file\n', 'utf8');

  const backupDir = getFileHistorySessionDir(sessionId);
  assert.ok(fs.readdirSync(backupDir).length >= 1);

  // Conversation-only revert back to u1 (0 kept snapshots) must retain baselineBackups
  const convOnly = truncateFileHistoryAfterRevert(state, 'u1', false);
  assert.equal(convOnly.snapshots.length, 0);
  assert.ok(convOnly.trackedFiles.includes('temp.ts'));
  assert.equal(convOnly.baselineBackups?.['temp.ts']?.backupFileName, null);
  assert.ok(convOnly.baselineBackups?.['keep.ts']?.backupFileName);

  // Code + conversation revert prunes unreferenced blobs
  const bothState = truncateFileHistoryAfterRevert(state, 'u1', true);
  assert.equal(bothState.snapshots.length, 0);
  assert.equal(bothState.trackedFiles.length, 0);
  await pruneUnreferencedBackups(sessionId, bothState);
  assert.equal(fs.readdirSync(backupDir).length, 0);
});

test('fileHistory: workspace mismatch & SSH block code restore; large & binary files handled safely', async (t) => {
  const { root, ws } = makeTempEnv(t);
  const otherWs = path.join(root, 'other-project');
  fs.mkdirSync(otherWs, { recursive: true });

  const binFile = path.join(ws, 'img.bin');
  const bigFile = path.join(ws, 'big.txt');
  fs.writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03]));
  fs.writeFileSync(bigFile, 'x'.repeat(2048), 'utf8');

  const sessionId = 'sess_fh_guard';
  let state = createEmptyFileHistoryState();
  state = await fileHistoryMakeTurnSnapshot({
    sessionId,
    state,
    userEntryId: 'u1',
    workspaceCwd: ws,
    maxBackupBytes: 512,
  });

  const track = createTurnMutationTracker({
    sessionId,
    workspaceCwd: ws,
    getState: () => state,
    setState: (next) => {
      state = next;
    },
    maxBackupBytes: 512,
  });

  await track(binFile);
  fs.writeFileSync(binFile, Buffer.from([0x00, 0xff, 0xfe]));
  await track(bigFile);
  fs.writeFileSync(bigFile, 'y'.repeat(2048), 'utf8');

  // Large file marked skippedLarge and not restored over disk
  assert.equal(state.snapshots[0].backups['big.txt'].skippedLarge, true);

  // Diff stats skip binary UTF-8 diffing without crashing, while counting img.bin as changed
  const stats = await fileHistoryGetDiffStats({
    sessionId,
    state,
    userEntryId: 'u1',
    workspaceCwd: ws,
  });
  assert.ok(stats.filesChanged.includes('img.bin'));
  assert.ok(stats.skippedDiffFiles.includes('img.bin'));

  // Case difference on Windows passes, different dir and SSH fail
  if (process.platform === 'win32') {
    const flipped =
      ws[0] === ws[0].toUpperCase()
        ? ws[0].toLowerCase() + ws.slice(1)
        : ws[0].toUpperCase() + ws.slice(1);
    assert.equal(fileHistoryCheckWorkspace(state, 'u1', flipped, false).ok, true);
  }
  assert.equal(fileHistoryCheckWorkspace(state, 'u1', otherWs, false).ok, false);
  assert.equal(fileHistoryCheckWorkspace(state, 'u1', ws, true).ok, false);

  await assert.rejects(
    fileHistoryRewind({
      sessionId,
      state,
      userEntryId: 'u1',
      workspaceCwd: otherWs,
      isSshWorkspace: false,
    }),
    /Workspace changed/i,
  );
});

test('clipboard & /copy parser: extracts nested/tilde blocks, sanitizes lang, skips synthetic errors', async (t) => {
  const { root } = makeTempEnv(t);
  const md = [
    'Here is a nested example:',
    '````markdown',
    '```ts',
    'const inner = 1;',
    '```',
    '````',
    '',
    '~~~python',
    'print("hi")',
    'print("bye")',
    '~~~',
    '',
    '```../../etc/passwd',
    'echo safe',
    '```',
  ].join('\n');

  const blocks = extractCodeBlocks(md);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].lang, 'markdown');
  assert.ok(blocks[0].code.includes('const inner = 1;'));
  assert.equal(blocks[1].lang, 'python');
  assert.equal(blocks[1].lineCount, 2);
  assert.equal(blocks[1].previewLine, 'print("hi")');

  assert.equal(sanitizeLangExtension('TypeScript'), '.TypeScript');
  assert.equal(sanitizeLangExtension('plaintext'), '.txt');
  assert.equal(sanitizeLangExtension('../../etc/passwd'), '.etcpasswd');
  assert.equal(sanitizeLangExtension(undefined), '.txt');

  const replies = collectRecentAssistantReplies([
    { id: 'u1', role: 'user', text: 'one' },
    { id: 'a1', role: 'assistant', text: 'First valid reply' },
    { id: 'a2', role: 'assistant', text: '(empty response)' },
    { id: 'a3', role: 'assistant', text: '[Generation stopped by user]' },
    {
      id: 'a4',
      role: 'assistant',
      text: 'Error: network timeout',
      activity: { summary: 'Request failed', totalDuration: '1.0s', steps: [] },
    },
    { id: 'a5', role: 'assistant', text: 'Latest valid reply' },
  ]);
  assert.deepEqual(replies, ['Latest valid reply', 'First valid reply']);

  assert.deepEqual(parseCopyArgs('', 2), { ok: true, age: 0, forceFull: false });
  assert.deepEqual(parseCopyArgs('full', 2), { ok: true, age: 0, forceFull: true });
  assert.deepEqual(parseCopyArgs('2 full', 2), { ok: true, age: 1, forceFull: true });
  assert.equal(parseCopyArgs('0', 2).ok, false);
  assert.equal(parseCopyArgs('3', 2).ok, false);
  assert.equal(parseCopyArgs('invalid', 2).ok, false);

  const plainOsc = buildOsc52Sequence('hello', {});
  assert.equal(plainOsc, `\x1b]52;c;${Buffer.from('hello').toString('base64')}\x07`);
  const tmuxOsc = buildOsc52Sequence('hello', { TMUX: '/tmp/tmux-1/default,1,0' });
  assert.ok(tmuxOsc.startsWith('\x1bPtmux;\x1b\x1b]52;c;'));
  assert.ok(tmuxOsc.endsWith('\x07\x1b\\'));

  const outDir = path.join(root, 'copy-out');
  const res = await copyTextToClipboard('alpha\nbeta', 'response.md', {
    fallbackDir: outDir,
    skipNative: true,
    skipStdout: true,
  });
  assert.equal(res.charCount, 10);
  assert.equal(res.lineCount, 2);
  assert.equal(fs.readFileSync(res.fallbackPath!, 'utf8'), 'alpha\nbeta');
});

test('config, sessions, commands: copyFullResponse, revertible turn filter, cache & command lookup', async (t) => {
  const { ws } = makeTempEnv(t);
  let cfg = createEmptyConfig();
  assert.equal(cfg.copyFullResponse, undefined);
  cfg = setCopyFullResponse(cfg, true);
  saveConfig(cfg);
  const reloaded = loadConfig();
  assert.equal(reloaded.copyFullResponse, true);

  assert.equal(isRevertibleUserEntry({ id: '1', role: 'user', text: 'fix bug', turnKind: 'prompt' }), true);
  assert.equal(isRevertibleUserEntry({ id: '2', role: 'user', text: '/help', turnKind: 'command' }), false);
  assert.equal(isRevertibleUserEntry({ id: '3', role: 'user', text: 'legacy prompt' }), true);
  assert.equal(isRevertibleUserEntry({ id: '4', role: 'user', text: '/model' }), false);

  const sess = createNewSession({ workspacePath: ws });
  sess.entries.push({ id: 'u1', role: 'user', text: 'hello', turnKind: 'prompt' });
  sess.entries.push({ id: 'a1', role: 'assistant', text: 'world', activeContextTokens: 420 });
  const fhDir = getFileHistorySessionDir(sess.id);
  fs.mkdirSync(fhDir, { recursive: true });
  fs.writeFileSync(path.join(fhDir, 'blob@1'), 'x', 'utf8');

  saveSession(sess);
  const s1 = listSessions();
  assert.equal(s1.length, 1);
  assert.equal(s1[0].id, sess.id);

  sess.title = 'Renamed Chat';
  sess.entries.push({ id: 'u2', role: 'user', text: 'next', turnKind: 'prompt' });
  saveSession(sess);
  const s2 = listSessions();
  assert.equal(s2[0].title, 'Renamed Chat');
  assert.equal(s2[0].messageCount, 3);

  deleteSession(sess.id);
  assert.equal(listSessions().length, 0);
  assert.equal(fs.existsSync(fhDir), false);

  const cmds = getSlashCommands(ws);
  assert.equal(filterSlashCommands(cmds, 'rewind')[0].name, 'revert');
  assert.equal(filterSlashCommands(cmds, 'yank')[0].name, 'copy');
});

test('runAgentTurn wires onBeforeFileMutate before edit/write, skips failed edits, and reconstructHistoryMessages skips command entries', async (t) => {
  const { ws } = makeTempEnv(t);
  const existingPath = path.join(ws, 'app.ts');
  const createdPath = path.join(ws, 'added.ts');
  const missedPath = path.join(ws, 'untouched.ts');
  fs.writeFileSync(existingPath, 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(missedPath, 'export const stay = true;\n', 'utf8');

  // Ensure reconstructHistoryMessages omits command entries
  const historyMsgs = reconstructHistoryMessages([
    { id: 'u0', role: 'user', text: '/help', turnKind: 'command' },
    { id: 's0', role: 'system', text: 'Commands: ...' },
    { id: 'u1', role: 'user', text: 'Actual question', turnKind: 'prompt' },
    { id: 'a1', role: 'assistant', text: 'Actual answer' },
  ]);
  assert.equal(historyMsgs.length, 2);
  assert.equal(historyMsgs[0].content, 'Actual question');

  const sessionId = 'sess_agent_fh';
  let fhState = createEmptyFileHistoryState();
  fhState = await fileHistoryMakeTurnSnapshot({
    sessionId,
    state: fhState,
    userEntryId: 'u1',
    workspaceCwd: ws,
  });

  const provider: ConfiguredProvider = {
    id: 'mock',
    kind: 'openai',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    selectedModels: ['mock-model'],
  };
  const workspace: WorkspaceInfo = {
    cwd: ws,
    displayPath: ws,
    dirName: path.basename(ws),
    gitBranch: '',
    gitDirty: false,
    isGitRepo: false,
    fileCount: 2,
  };

  let step = 0;
  const mockLlm: LlmRunner = async () => {
    step++;
    if (step === 1) {
      return {
        text: '',
        thinking: '',
        stopReason: 'tool_use',
        toolCalls: [
          { id: 'r1', name: 'read', arguments: { path: 'app.ts' }, rawArguments: '{"path":"app.ts"}' },
          { id: 'r2', name: 'read', arguments: { path: 'untouched.ts' }, rawArguments: '{"path":"untouched.ts"}' },
        ],
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
      };
    }
    if (step === 2) {
      return {
        text: '',
        thinking: '',
        stopReason: 'tool_use',
        toolCalls: [
          {
            id: 'e1',
            name: 'edit',
            arguments: { path: 'app.ts', old_string: 'v = 1', new_string: 'v = 2' },
            rawArguments: '{}',
          },
          {
            id: 'e2',
            name: 'edit',
            arguments: { path: 'untouched.ts', old_string: 'NO_SUCH_TEXT', new_string: 'x' },
            rawArguments: '{}',
          },
          {
            id: 'w1',
            name: 'write',
            arguments: { path: 'added.ts', content: 'export const added = 1;\n' },
            rawArguments: '{}',
          },
        ],
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
      };
    }
    return {
      text: 'Done updating files.',
      thinking: '',
      stopReason: 'stop',
      toolCalls: [],
      usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
    };
  };

  const trackMutation = createTurnMutationTracker({
    sessionId,
    workspaceCwd: ws,
    getState: () => fhState,
    setState: (next) => {
      fhState = next;
    },
  });

  const permConfig = createDefaultPermissionConfig();
  permConfig.tier = 'full-autonomy';

  const result = await runAgentTurn({
    provider,
    modelId: 'mock-model',
    effort: 'low',
    mode: 'CODE',
    workspace,
    sessionId,
    priorEntries: [],
    userPrompt: 'Update app.ts and add added.ts',
    readFiles: [],
    registry: createDefaultToolRegistry(),
    fileState: new FileStateCache(100),
    permissionConfig: permConfig,
    permissionSessionState: createPermissionSessionState(),
    signal: new AbortController().signal,
    llmRunner: mockLlm,
    onBeforeFileMutate: trackMutation,
    onRequestApproval: async () => ({ action: 'allow-once' }),
  });

  assert.equal(result.text, 'Done updating files.');
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'export const v = 2;\n');
  assert.equal(fs.existsSync(createdPath), true);
  assert.ok(fhState.trackedFiles.includes('app.ts'));
  assert.ok(fhState.trackedFiles.includes('added.ts'));
  // untouched.ts failed old_string match so it must NOT be spuriously tracked
  assert.equal(fhState.trackedFiles.includes('untouched.ts'), false);

  await fileHistoryRewind({
    sessionId,
    state: fhState,
    userEntryId: 'u1',
    workspaceCwd: ws,
    isSshWorkspace: false,
  });
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'export const v = 1;\n');
  assert.equal(fs.existsSync(createdPath), false);
});
