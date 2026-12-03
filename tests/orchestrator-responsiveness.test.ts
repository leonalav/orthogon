import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computePhaseDiff,
  inspectWorkspaceVcs,
} from '../src/core/orchestrator/workspaceGuard.js';
import { createRunDirectory } from '../src/core/orchestrator/stateStore.js';
import { captureWorkspaceTreeSnapshot } from '../src/core/workspaceSnapshot.js';
import {
  createEmptyFileHistoryState,
  fileHistoryMakeTurnSnapshot,
} from '../src/core/fileHistory.js';
import {
  createEmptyConfig,
  setOrchestratorModelBindings,
  upsertProviderConfig,
} from '../src/core/config.js';
import { runAgentEngine } from '../src/core/orchestrator/engine.js';
import { execFileSync } from 'node:child_process';

test('inspectWorkspaceVcs and computePhaseDiff exclude refs/venv/dist, skip large binary content, and keep event loop responsive', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-resp-wg-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  // Populate heavy ignored directories that previously caused 23k-file main-thread freeze
  const refsDir = path.join(ws, 'refs', 'vendor');
  const venvDir = path.join(ws, '.venv', 'lib');
  const distDir = path.join(ws, 'dist');
  const srcDir = path.join(ws, 'src');
  const assetsDir = path.join(ws, 'assets');
  fs.mkdirSync(refsDir, { recursive: true });
  fs.mkdirSync(venvDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  for (let i = 0; i < 250; i++) {
    fs.writeFileSync(path.join(refsDir, `ref_${i}.py`), `# ref file ${i}\n`, 'utf8');
    fs.writeFileSync(path.join(venvDir, `pkg_${i}.py`), `# venv file ${i}\n`, 'utf8');
  }
  for (let i = 0; i < 100; i++) {
    fs.writeFileSync(path.join(distDir, `out_${i}.js`), `// dist ${i}\n`, 'utf8');
  }
  fs.writeFileSync(path.join(srcDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'logo.png'), Buffer.alloc(512 * 1024, 0x7f));

  const runDir = createRunDirectory(ws, 'run_resp_test');

  let maxTickLagMs = 0;
  let lastTick = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    maxTickLagMs = Math.max(maxTickLagMs, now - lastTick);
    lastTick = now;
  }, 10);

  let vcs;
  try {
    vcs = await inspectWorkspaceVcs(ws, runDir, { forceSnapshotFallback: true });
  } finally {
    clearInterval(timer);
  }

  assert.equal(vcs.vcsMode, 'snapshot_fallback');
  assert.ok(maxTickLagMs < 150, `Expected non-blocking event loop (max lag ${maxTickLagMs}ms)`);

  // Verify snapshot manifest skipped refs/, .venv/, dist/ and omitted base64 content for binary logo.png
  const snapFile = path.join(runDir, 'snapshots', `${vcs.runBaseRef}.json`);
  const snapJson = JSON.parse(fs.readFileSync(snapFile, 'utf8')) as {
    files: Record<string, { sha256: string; contentBase64: string }>;
  };
  assert.ok(snapJson.files['src/app.ts'], 'src/app.ts should be in snapshot');
  assert.equal(snapJson.files['assets/logo.png']?.contentBase64, '', 'Binary artifact contentBase64 should be empty');
  assert.equal(
    Object.keys(snapJson.files).some((k) => k.startsWith('refs/') || k.startsWith('.venv/') || k.startsWith('dist/')),
    false,
    'refs/, .venv/, and dist/ must be excluded from snapshot manifest',
  );

  // Mutate both excluded dirs and real src/app.ts -> only src/app.ts should appear in diff
  fs.writeFileSync(path.join(refsDir, 'ref_0.py'), '# mutated\n', 'utf8');
  fs.writeFileSync(path.join(distDir, 'out_0.js'), '// mutated\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'app.ts'), 'export const v = 2;\n', 'utf8');

  const diff = await computePhaseDiff(ws, runDir, 'snapshot_fallback', vcs.runBaseRef);
  assert.deepEqual(diff.changedFiles, ['src/app.ts']);
  assert.ok(diff.diffText.includes('+export const v = 2;'));

  // Aborted AbortSignal returns quickly without throwing
  const ac = new AbortController();
  ac.abort();
  const startAbort = Date.now();
  const abortedVcs = await inspectWorkspaceVcs(ws, runDir, {
    forceSnapshotFallback: true,
    signal: ac.signal,
  });
  assert.ok(abortedVcs.runBaseRef.length > 0);
  assert.ok(Date.now() - startAbort < 1500);
});

test('captureWorkspaceTreeSnapshot and fileHistoryMakeTurnSnapshot respect AbortSignal and exclude refs/venv/dist', async (t) => {
  const prevHome = process.env.ORTHOGON_HOME;
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-resp-fh-home-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-resp-fh-ws-'));
  process.env.ORTHOGON_HOME = homeRoot;
  t.after(() => {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(homeRoot, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(ws, 'refs', 'aider'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.venv'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'refs', 'aider', 'big.py'), 'x'.repeat(2000), 'utf8');
  fs.writeFileSync(path.join(ws, '.venv', 'lib.py'), 'y'.repeat(2000), 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');

  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  const abortedHash = await captureWorkspaceTreeSnapshot(ws, ac.signal);
  assert.equal(abortedHash, null);
  assert.ok(Date.now() - t0 < 150, 'Aborted snapshot must return immediately');

  const fh = await fileHistoryMakeTurnSnapshot({
    sessionId: 'sess_resp_1',
    state: createEmptyFileHistoryState(),
    userEntryId: 'u1',
    workspaceCwd: ws,
    captureWorkspaceTree: true,
  });
  const treeHash = fh.snapshots[0]?.gitTreeHash;
  assert.ok(treeHash, 'Expected gitTreeHash to be captured');

  // Inspect the sidecar bare git store to verify refs/ and .venv/ were excluded
  const resolved = path.resolve(ws);
  const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const crypto = await import('node:crypto');
  const wsHash = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
  const sidecarGit = path.join(homeRoot, 'snapshots', wsHash);
  const lsTree = execFileSync('git', ['--git-dir', sidecarGit, 'ls-tree', '-r', '--name-only', treeHash!], {
    encoding: 'utf8',
  });
  assert.ok(lsTree.includes('src/index.ts'));
  assert.equal(lsTree.includes('refs/'), false);
  assert.equal(lsTree.includes('.venv/'), false);
});

test('runAgentEngine aborts cleanly during startup VCS inspection without invoking any LLM calls', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-resp-eng-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  let cfg = createEmptyConfig();
  cfg = upsertProviderConfig(cfg, {
    id: 'mock',
    kind: 'openai',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk',
    selectedModels: ['m'],
  });
  cfg = setOrchestratorModelBindings(cfg, {
    orchestrator: 'mock::m',
    plan_reviewer: 'mock::m',
    explorer: 'mock::m',
    researcher: 'mock::m',
    coder: 'mock::m',
    verifier_medium: 'mock::m',
    verifier_high: 'mock::m',
  });

  let llmCalls = 0;
  const ac = new AbortController();
  ac.abort();

  const res = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Test fast abort',
    config: cfg,
    workspaceCwd: ws,
    signal: ac.signal,
    llmRunner: async () => {
      llmCalls++;
      throw new Error('Should never reach LLM when aborted');
    },
  });

  assert.equal(res.fsm_state, 'ABORTED');
  assert.equal(llmCalls, 0);
});
