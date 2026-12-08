import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { GateEvidenceCache, type GateInvocation } from '../src/core/orchestrator/gateEvidence.js';
import type { DeterministicCommandOutput } from '../src/core/orchestrator/roleRunner.js';

type DirectGate = Extract<GateInvocation, { kind: 'exec' }>;
const signal = new AbortController().signal;
const nativeHeader = process.platform === 'win32' ? 'MZ' : process.platform === 'darwin' ? '\xcf\xfa\xed\xfe' : '\x7fELF';
const writeExecutable = (file: string, body: string) => fs.writeFileSync(file, nativeHeader + body, { encoding: 'latin1', mode: 0o755 });

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-gates-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const cwd = path.join(workspace, 'src');
  const harnessState = path.join(workspace, '.agent');
  const dependencies = path.join(workspace, 'node_modules');
  const frozen = path.join(root, 'external fixtures');
  const bin = path.join(root, 'test tools');
  for (const dir of [cwd, harnessState, dependencies, frozen, bin]) fs.mkdirSync(dir, { recursive: true });
  const source = path.join(cwd, 'source.txt');
  const data = path.join(frozen, 'data.txt');
  const executable = path.join(bin, process.platform === 'win32' ? 'runner.exe' : 'runner');
  fs.writeFileSync(source, 'source-a');
  fs.writeFileSync(data, 'test-only fixture');
  writeExecutable(executable, 'exe-a');
  const gate: DirectGate = {
    kind: 'exec', command: 'check example', executable, args: ['script', frozen], cwd,
    env: { TEST_GATE_OPTION: 'test-only env value', PATH: bin }, externalInputs: [frozen],
  };
  return { workspace, cwd, harnessState, dependencies, source, data, frozen, executable, gate };
}

type GateFixture = ReturnType<typeof fixture>;

function fakeProcess(effect?: (gate: GateInvocation) => Partial<DeterministicCommandOutput> | void) {
  let calls = 0;
  return async (gate: GateInvocation, runSignal: AbortSignal): Promise<DeterministicCommandOutput> => ({
    command: gate.command,
    exitCode: runSignal.aborted ? 130 : 0,
    passed: !runSignal.aborted,
    aborted: runSignal.aborted,
    stdout: `gate execution ${++calls}`,
    stderr: '',
    durationMs: 1,
    ...effect?.(gate),
  });
}

test('a trusted unchanged invocation reuses the harness output across resume without serializing its inputs', async (t) => {
  const { workspace, gate, harnessState } = fixture(t);
  const options = { excludeWorkspacePaths: ['.agent'] };
  const execute = fakeProcess((launch) => assert.deepEqual(launch, gate));
  const cache = new GateEvidenceCache(workspace, options);
  const first = await cache.run(gate, execute, signal);
  assert.equal(first.reused, false);
  assert.equal(first.output.stdout, 'gate execution 1');
  assert.deepEqual(await cache.run(gate, execute, signal), { output: first.output, reused: true, stable: true });

  const saved = JSON.stringify(cache.snapshot());
  for (const input of ['test-only env value', 'TEST_GATE_OPTION', 'test-only fixture', 'external fixtures', 'test tools']) {
    assert.ok(!saved.includes(input));
  }
  fs.writeFileSync(path.join(harnessState, 'continuation.json'), '{}');
  const resumed = new GateEvidenceCache(workspace, { ...options, trustedSnapshot: JSON.parse(saved) });
  const reorderedEnv = { PATH: gate.env!.PATH, TEST_GATE_OPTION: gate.env!.TEST_GATE_OPTION };
  assert.deepEqual(await resumed.run({ ...gate, env: reorderedEnv }, execute, signal), { output: first.output, reused: true, stable: true });
});

const identityChanges: ReadonlyArray<[string, (fixture: GateFixture) => DirectGate | void]> = [
  ['command text', ({ gate }) => ({ ...gate, command: 'check  example' })],
  ['argv', ({ gate }) => ({ ...gate, args: ['script', '--strict', ...gate.args.slice(1)] })],
  ['cwd', ({ gate, workspace }) => ({ ...gate, cwd: workspace })],
  ['effective env', ({ gate }) => ({ ...gate, env: { ...gate.env, TEST_GATE_OPTION: 'other value' } })],
  ['external input declaration', ({ gate }) => ({ ...gate, externalInputs: [] })],
  ['execution timeout', ({ gate }) => ({ ...gate, timeoutMs: 10 })],
  ['selected executable path', ({ gate, executable }) => {
    const other = path.join(path.dirname(executable), 'other-' + path.basename(executable));
    fs.copyFileSync(executable, other);
    return { ...gate, executable: other };
  }],
  ['executable contents at the same path', ({ executable }) => writeExecutable(executable, 'exe-b')],
  ['workspace file bytes', ({ source }) => {
    const stat = fs.statSync(source);
    fs.writeFileSync(source, 'source-b');
    fs.utimesSync(source, stat.atime, stat.mtime);
  }],
  ['normally ignored workspace content', ({ dependencies }) => {
    fs.writeFileSync(path.join(dependencies, 'package.js'), 'module.exports = true;');
  }],
  ['external file bytes', ({ data }) => { fs.writeFileSync(data, 'other fixture'); }],
  ['external directory entries', ({ frozen }) => { fs.writeFileSync(path.join(frozen, 'another-fixture.txt'), 'new'); }],
];
for (const [dimension, change] of identityChanges) {
  test(`a change to ${dimension} forces fresh execution`, async (t) => {
    const paths = fixture(t);
    const { workspace, gate } = paths;
    const cache = new GateEvidenceCache(workspace);
    const execute = fakeProcess();
    assert.equal((await cache.run(gate, execute, signal)).reused, false);
    assert.equal((await cache.run(gate, execute, signal)).reused, true);
    const result = await cache.run(change(paths) ?? gate, execute, signal);
    assert.equal(result.reused, false);
    assert.equal(result.output.stdout, 'gate execution 2');
  });
}

test('inherited environment, including an added variable, is measured and passed to the executor', async (t) => {
  const { workspace, gate } = fixture(t);
  const key = 'ORTHO_TEST_GATE_INHERITED';
  const original = process.env[key];
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  delete process.env[key];
  const cache = new GateEvidenceCache(workspace);
  const inheritedGate = { ...gate, env: undefined };
  const execute = fakeProcess((launch) => assert.equal(launch.env?.[key], process.env[key]));
  assert.equal((await cache.run(inheritedGate, execute, signal)).reused, false);
  process.env[key] = 'fake gate option';
  assert.equal((await cache.run(inheritedGate, execute, signal)).output.stdout, 'gate execution 2');
  assert.equal((await cache.run(inheritedGate, execute, signal)).reused, true);
});

test('opaque shell commands, incomplete declarations, and unresolved launchers always execute', async (t) => {
  const { workspace, gate } = fixture(t);
  const wrapper = path.join(workspace, process.platform === 'win32' ? 'check.cmd' : 'check.sh');
  fs.writeFileSync(wrapper, process.platform === 'win32' ? '@echo off' : '#!/bin/sh\nexit 0', { mode: 0o755 });
  const cases: GateInvocation[] = [
    { kind: 'shell', command: 'check "$TEST_GATE_OPTION" | other-check', cwd: workspace },
    { ...gate, externalInputs: undefined },
    { ...gate, executable: path.basename(gate.executable) },
    { ...gate, executable: wrapper },
    { ...gate, externalInputs: [path.join(workspace, 'missing-fixtures')] },
  ];
  for (const candidate of cases) {
    const cache = new GateEvidenceCache(workspace);
    const execute = fakeProcess();
    assert.equal((await cache.run(candidate, execute, signal)).reused, false, JSON.stringify(candidate));
    assert.deepEqual(await cache.run(candidate, execute, signal), {
      output: { command: candidate.command, exitCode: 0, passed: true, aborted: false,
        stdout: 'gate execution 2', stderr: '', durationMs: 1 },
      reused: false, stable: false,
    });
  }
});

test('a linked workspace directory that is not measured disables reuse', async (t) => {
  const { workspace, gate, frozen } = fixture(t);
  fs.symlinkSync(frozen, path.join(workspace, 'linked fixtures'), process.platform === 'win32' ? 'junction' : 'dir');
  const cache = new GateEvidenceCache(workspace);
  const execute = fakeProcess();
  await cache.run(gate, execute, signal);
  assert.equal((await cache.run(gate, execute, signal)).output.stdout, 'gate execution 2');
});

test('observed side effects clear previous evidence and do not prime a post-mutation hit', async (t) => {
  const { workspace, source, gate } = fixture(t);
  const cache = new GateEvidenceCache(workspace);
  const execute = fakeProcess((launch) => {
    if (launch.command === 'side effect') fs.writeFileSync(source, 'generated');
  });
  await cache.run(gate, execute, signal);
  const mutator = { ...gate, command: 'side effect' };
  assert.equal((await cache.run(mutator, execute, signal)).reused, false);
  assert.equal(cache.snapshot().entries.length, 0);
  const resumed = new GateEvidenceCache(workspace, { trustedSnapshot: cache.snapshot() });
  assert.equal((await resumed.run(mutator, execute, signal)).output.stdout, 'gate execution 3');
  assert.equal((await cache.run(gate, execute, signal)).output.stdout, 'gate execution 4');
});

test('explicit invalidation during execution prevents an incomplete side-effect report from being reused', async (t) => {
  const { workspace, gate } = fixture(t);
  const cache = new GateEvidenceCache(workspace);
  const execute = fakeProcess(() => cache.invalidate());
  await cache.run(gate, execute, signal);
  assert.equal((await cache.run(gate, execute, signal)).output.stdout, 'gate execution 2');
});

test('a fresh final gate bypasses even matching passing evidence and does not seed the phase cache', async (t) => {
  const { workspace, gate } = fixture(t);
  const cache = new GateEvidenceCache(workspace);
  const execute = fakeProcess();
  await cache.run(gate, execute, signal);
  const final = await cache.run(gate, execute, signal, { fresh: true });
  assert.equal(final.reused, false);
  assert.equal(final.output.stdout, 'gate execution 2');
  assert.equal((await cache.run(gate, execute, signal)).output.stdout, 'gate execution 3');
});

test('failures, aborts, and inconsistent process outputs cannot stand in for an executed pass', async (t) => {
  const { workspace, gate } = fixture(t);
  const cache = new GateEvidenceCache(workspace);
  let status: Partial<DeterministicCommandOutput> = { exitCode: 1, passed: false };
  const execute = fakeProcess(() => status);
  for (const outcome of [status, { exitCode: 1, passed: true }, { aborted: true, passed: true }]) {
    status = outcome;
    await cache.run(gate, execute, signal);
    assert.equal((await cache.run(gate, execute, signal)).reused, false);
  }
  status = {};
  assert.equal((await cache.run(gate, execute, signal)).reused, false);
  assert.equal((await cache.run(gate, execute, signal)).reused, true);
  const aborted = await cache.run(gate, execute, AbortSignal.abort());
  assert.equal(aborted.reused, false);
  assert.equal(aborted.output.aborted, true);
});

test('restored non-passing evidence is ignored even when its identity matches', async (t) => {
  const { workspace, gate } = fixture(t);
  const execute = fakeProcess();
  const cache = new GateEvidenceCache(workspace);
  await cache.run(gate, execute, signal);
  const snapshot = cache.snapshot();
  snapshot.entries[0].output.passed = false;
  const resumed = new GateEvidenceCache(workspace, { trustedSnapshot: snapshot });
  assert.equal((await resumed.run(gate, execute, signal)).output.stdout, 'gate execution 2');
  assert.equal((await cache.run(gate, execute, signal)).output.stdout, 'gate execution 1', 'snapshot is a copy');
});
