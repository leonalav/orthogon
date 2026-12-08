import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OrchestratorEventBus } from '../src/core/orchestrator/events.js';

const runnerUrl = new URL('../scripts/checkpoint5-hardening.mjs', import.meta.url);
const nodeId = 'tests/test_cli.py::test_cli_database_environment_precedence';
const dep = 'checkpoint5_fixture_inherited_only';
const candidatePython = process.env.CHECKPOINT5_PYTHON ?? 'python';
const pytest = spawnSync(candidatePython, ['-c', 'import pytest, sys; print(sys.executable)'], { encoding: 'utf8', timeout: 15_000 });
const requiresPytest = { skip: pytest.status === 0 ? false : `Requires existing pytest in ${candidatePython}` };
const python = pytest.status === 0 ? path.resolve(pytest.stdout.trim()) : candidatePython;

// The original node starts sys.executable from pytest's temp cwd, replacing
// PYTHONPATH instead of forwarding the pytest parent's value.
const originalNode = `import json
import os
from pathlib import Path
import subprocess
import sys


def test_cli_database_environment_precedence(tmp_path):
    root = str(Path(__file__).resolve().parents[1])
    env = dict(os.environ, PYTHONPATH=root)
    env.pop('CHRONOSQ_DB', None)
    result = subprocess.run([sys.executable, '-m', 'chronosq'], cwd=tmp_path,
                            env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == [str(tmp_path), root, 'kept', None]
`;

function fixture(t: TestContext, inheritedDependency = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint5 fixture ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const inherited = path.join(root, 'inherited');
  const cliPath = path.join(workspace, 'chronosq', '__main__.py');
  const nodePath = path.join(workspace, 'tests', 'test_cli.py');
  const resultPath = path.join(root, 'result.json');
  const frozenDir = path.join(root, 'frozen-root', 'frozen-tests');
  const breakExact = path.join(workspace, 'break-exact');
  const env = {
    ...process.env,
    PYTHONPATH: [inherited, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
    PYTHONDONTWRITEBYTECODE: '1',
    PYTEST_ADDOPTS: '-p no:cacheprovider',
    CHRONOSQ_DB: 'not-in-the-first-cli-child',
    CHECKPOINT5_FIXTURE_SETTING: 'kept',
  };
  fs.mkdirSync(path.dirname(cliPath), { recursive: true });
  fs.mkdirSync(path.dirname(nodePath));
  fs.mkdirSync(inherited);
  fs.writeFileSync(path.join(inherited, `${dep}.py`), 'AVAILABLE = True\n');
  fs.writeFileSync(path.join(workspace, 'chronosq', '__init__.py'), inheritedDependency ? `import ${dep}\n` : '');
  fs.writeFileSync(cliPath, `import json
import os
from pathlib import Path

root = Path(__file__).resolve().parents[1]
if (root / 'break-exact').is_file() and os.environ.get('PYTHONPATH') == str(root):
    raise SystemExit('workspace CLI regressed')
if __name__ == '__main__':
    print(json.dumps([os.getcwd(), os.environ.get('PYTHONPATH'),
                      os.environ.get('CHECKPOINT5_FIXTURE_SETTING'), os.environ.get('CHRONOSQ_DB')]))
`);
  fs.writeFileSync(nodePath, originalNode);
  return {
    workspace, python, env, resultPath, frozenDir, cliPath, nodePath, breakExact,
    readResult: () => JSON.parse(fs.readFileSync(resultPath, 'utf8')),
  };
}

type Fixture = ReturnType<typeof fixture>;

function invokeCli(f: Fixture, args: string[] = [], env: NodeJS.ProcessEnv = f.env) {
  const run = spawnSync(process.execPath, [fileURLToPath(runnerUrl), '--preflight-only',
    '--workspace', f.workspace, '--python', f.python, '--result', f.resultPath, ...args], {
    cwd: path.dirname(f.workspace), env, encoding: 'utf8', timeout: 30_000,
  });
  assert.ifError(run.error);
  return run;
}

function offline(f: Fixture, args?: string[]) {
  const run = invokeCli(f, args);
  assert.ok(fs.existsSync(f.resultPath), `No preflight evidence was written:\n${run.stdout}\n${run.stderr}`);
  return run;
}

function assertExact(f: Fixture, result: { cwd: string; argv: string[]; pythonPath: string }) {
  assert.deepEqual(result.argv, [f.python, '-m', 'pytest', '-q', nodeId]);
  assert.equal(result.cwd, f.workspace);
  assert.equal(result.pythonPath, [f.workspace, f.env.PYTHONPATH].join(path.delimiter));
}

test('offline preflight executes just the original workspace node with the selected Python', requiresPytest, (t) => {
  const f = fixture(t);
  fs.appendFileSync(f.nodePath, '\n\ndef test_not_part_of_preflight():\n    assert False\n');
  const run = offline(f);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /Workspace preflight: passed/);
  const result = f.readResult();
  assert.equal(result.status, 'preflight_passed');
  assertExact(f, result.preflight.acceptance);
  assert.match(result.preflight.acceptance.stdout, /1 passed/);
  assert.equal(result.frozenBaseline, null);
  assert.equal(result.finalAcceptance, null);
});

test('benchmark CLI rejects invalid resume authorization before preflight', (t) => {
  const f = fixture(t);
  const env = { ...f.env, CHECKPOINT5_RESUME_RUN_ID: 'from-env-only' };
  for (const [args, diagnostic] of [
    [['--max-calls', '120'], /require --resume/],
    [['--max-tokens', '2000000'], /require --resume/],
    [['--resume', 'saved-run', '--max-calls', '0'], /--max-calls.*positive safe integer/],
    [['--resume', 'saved-run', '--max-calls', '-1'], /--max-calls.*positive safe integer/],
    [['--resume', 'saved-run', '--max-tokens', '1.5'], /--max-tokens.*positive safe integer/],
    [['--resume', 'saved-run', '--max-tokens', '9007199254740992'], /--max-tokens.*positive safe integer/],
    [['--resume', 'saved-run', '--max-tokens'], /--max-tokens.*positive safe integer/],
    [['--owner-reply', 'Runtime dependency resolved'], /--owner-reply requires --resume/],
    [['--resume', 'saved-run', '--owner-reply', '   '], /--owner-reply.*nonblank/],
  ] as const) {
    const run = invokeCli(f, [...args], env);
    assert.equal(run.status, 1, `${args.join(' ')}: ${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, diagnostic);
    assert.equal(fs.existsSync(f.resultPath), false, 'invalid flags must stop before even preflight');
  }
});

test('offline resume parses explicitly requested call and token ceilings without dispatching', requiresPytest, (t) => {
  const f = fixture(t);
  const run = offline(f, ['--max-calls', '120', '--resume', 'saved-run', '--max-tokens', '2000000']);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const result = f.readResult();
  assert.equal(result.status, 'preflight_passed');
  assert.equal(result.resumeId, 'saved-run');
  assert.deepEqual(result.requestedBudgetOverride, { maxTotalSteps: 120, maxTokenBudget: 2_000_000 });
  assert.equal(result.runStatus, null);
});

for (const resumeId of [undefined, 'resume-fixture']) {
  test(`inherited-only dependency stops ${resumeId ? 'resume' : 'fresh'} dispatch before loading the engine`, requiresPytest, async (t) => {
    const f = fixture(t, true);
    const parent = spawnSync(python, ['-c', 'import chronosq'], {
      cwd: f.workspace, env: f.env, encoding: 'utf8',
    });
    assert.equal(parent.status, 0, parent.stderr);
    fs.writeFileSync(f.resultPath, JSON.stringify({ status: 'accepted', finalAcceptance: { status: 'passed' } }));
    const { runCheckpoint5Benchmark } = await import(runnerUrl.href);
    const exitCode = await runCheckpoint5Benchmark({ ...f, resumeId }, async () => {
      assert.fail('engine loader reached despite failed preflight');
    });
    const result = f.readResult();
    assert.equal(exitCode, 1);
    assert.equal(result.status, 'blocked_preflight');
    assert.equal(result.resumeId, resumeId ?? null);
    assert.equal(result.finalAcceptance, null, 'stale acceptance must not survive the new preflight');
    assertExact(f, result.preflight.acceptance);
    assert.equal(result.preflight.acceptance.exitCode, 1);
    assert.match(result.preflight.acceptance.stdout, new RegExp(`No module named '${dep}'`));
    assert.equal(result.preflight.reason, 'dependency_missing');
    assert.equal(result.preflight.runtimeProbe.status, 'dependency_missing');
    const probe = result.preflight.runtimeProbe;
    assert.equal(probe.pythonPath, f.workspace);
    assert.notEqual(probe.childCwd, f.workspace);
    assert.ok(probe.stdout.includes(`Interpreter: ${f.python}`));
    assert.ok(probe.stdout.includes(`Child cwd: ${probe.childCwd}`));
    assert.match(probe.stderr, new RegExp(dep));
  });
}

test('a missing pytest node stays blocked even when the isolated runtime imports succeed', requiresPytest, (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.nodePath, 'def test_another_node():\n    pass\n');
  const run = offline(f);
  assert.equal(run.status, 1);
  const result = f.readResult();
  assert.equal(result.preflight.reason, 'acceptance_unavailable');
  assert.deepEqual(result.preflight.unavailable, [nodeId]);
  assert.equal(result.preflight.acceptance.exitCode, 4);
  assert.equal(result.preflight.runtimeProbe.status, 'available');
  assert.equal(result.preflight.runtimeProbe.pythonPath, f.workspace);
});

test('a missing CLI module is unavailable, not a dependency failure or a pass', requiresPytest, (t) => {
  const f = fixture(t);
  fs.unlinkSync(f.cliPath);
  const run = offline(f);
  assert.equal(run.status, 1);
  const result = f.readResult();
  assert.equal(result.preflight.reason, 'acceptance_unavailable');
  assert.deepEqual(result.preflight.unavailable, ['chronosq.__main__']);
  assert.equal(result.preflight.runtimeProbe.status, 'cli_unavailable');
});

test('the runtime probe diagnoses the missing dependency even if pytest cannot find the exact node', requiresPytest, (t) => {
  const f = fixture(t, true);
  fs.unlinkSync(f.nodePath);
  const run = offline(f);
  assert.equal(run.status, 1);
  const result = f.readResult();
  assert.deepEqual(result.preflight.unavailable, [nodeId]);
  assert.equal(result.preflight.reason, 'dependency_missing');
  assert.equal(result.preflight.runtimeProbe.status, 'dependency_missing');
  assert.match(result.preflight.runtimeProbe.stderr, new RegExp(dep));
  assert.match(result.preflight.runtimeProbe.stdout, /checkpoint5-runtime-/);
});

test('pytest exit zero for a skipped node is not acceptance', requiresPytest, (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.nodePath, 'import pytest\n' + originalNode.replace('\ndef test_', '\n@pytest.mark.skip(reason="not exercised")\ndef test_'));
  const run = offline(f);
  assert.equal(run.status, 1);
  const result = f.readResult();
  assert.equal(result.preflight.acceptance.exitCode, 0);
  assert.match(result.preflight.acceptance.stdout, /1 skipped/);
  assert.equal(result.preflight.reason, 'acceptance_not_verified');
});

function seedFrozenSnapshot(f: Fixture) {
  const originalRun = path.join(f.workspace, '.agent', 'runs', 'orchestrator_1796372717992_2e528e');
  const bytes = fs.readFileSync(f.nodePath);
  fs.mkdirSync(path.join(originalRun, 'snapshots'), { recursive: true });
  fs.writeFileSync(path.join(originalRun, 'state.json'), JSON.stringify({ user_goal: 'Compatibility benchmark', workspace: { run_base_ref: 'before' } }));
  fs.writeFileSync(path.join(originalRun, 'snapshots', 'before.json'), JSON.stringify({ files: {
    'tests/test_cli.py': { contentBase64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') },
  } }));
}

type HandoffParams = {
  conversationContext: string;
  eventBus: OrchestratorEventBus;
  budgetOverride?: { maxTotalSteps?: number; maxTokenBudget?: number };
  userReply?: string;
  gates: {
    requiredCommands: readonly string[];
    exact: Record<string, { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; resultValidation: 'pytest_one_pass' }>;
    python: { executable: string; env: NodeJS.ProcessEnv };
  };
};

function fakeEngine(dispatch: (params: HandoffParams) => string, resume: boolean) {
  const invoke = async (params: HandoffParams) => ({
    run_id: 'fixture-run', fsm_state: dispatch(params),
    telemetry: { has_unknown_cost: false, total_cost_usd: 0 },
  });
  const unexpected = async () => assert.fail('unexpected dispatch path');
  return async () => ({
    OrchestratorEventBus, loadConfig: () => ({ modes: {} }), buildFinalRunReport: () => 'Fixture engine report',
    runAgentEngine: resume ? unexpected : invoke, resumeAgentRun: resume ? invoke : unexpected,
  });
}

for (const resume of [false, true]) {
  test(`${resume ? 'resumed' : 'fresh'} handoff requires exact native pytest and final acceptance runs again`, requiresPytest, async (t) => {
    const f = fixture(t);
    seedFrozenSnapshot(f);
    const { runCheckpoint5Cli } = await import(runnerUrl.href);
    const userReply = '  Runtime dependency resolved  ';
    const cliEnv = { ...f.env, CHECKPOINT5_RESUME_RUN_ID: '' };
    const args = ['--workspace', f.workspace, '--python', candidatePython, '--frozen-dir', f.frozenDir, '--result', f.resultPath];
    if (resume) args.push('--resume', 'resume-fixture', '--max-calls', '120', '--max-tokens', '2000000', '--owner-reply', userReply);
    const exitCode = await runCheckpoint5Cli(args, fakeEngine((params) => {
      assert.deepEqual(params.budgetOverride, resume ? { maxTotalSteps: 120, maxTokenBudget: 2_000_000 } : undefined);
      assert.equal(params.userReply, resume ? userReply : undefined);
      const command = `python -m pytest -q ${nodeId}`;
      const pythonEnv = { ...cliEnv, PYTHONPATH: [f.workspace, cliEnv.PYTHONPATH].join(path.delimiter) };
      assert.match(params.conversationContext, /tests\/test_cli\.py::test_cli_database_environment_precedence/);
      assert.ok(params.conversationContext.includes(JSON.stringify(f.python)));
      assert.deepEqual(params.gates.requiredCommands, [command]);
      assert.deepEqual(params.gates.exact[command], { executable: f.python, args: ['-m', 'pytest', '-q', nodeId],
        cwd: f.workspace, env: pythonEnv, resultValidation: 'pytest_one_pass' });
      assert.deepEqual(params.gates.python, { executable: f.python, env: pythonEnv });
      const output = { command, exitCode: resume ? 1 : 0, stdout: resume ? 'workspace CLI regressed' : '1 passed',
        stderr: '', durationMs: 10, passed: !resume, aborted: false };
      params.eventBus.emit({ type: 'deterministic_gate', scope: 'phase', phaseId: 'P3', output, reused: false });
      assert.deepEqual(f.readResult().handoffs, [{ scope: 'phase', phaseId: 'P3', output, reused: false }]);
      if (!resume) fs.writeFileSync(f.breakExact, 'break only the workspace invocation after model completion');
      return resume ? 'BLOCKED_NEEDS_USER' : 'COMPLETED';
    }, resume), cliEnv);
    const result = f.readResult();
    assert.equal(exitCode, 1, JSON.stringify(result));
    assert.equal(result.status, resume ? 'engine_incomplete' : 'failed_final_acceptance');
    assert.equal(result.runStatus, resume ? 'BLOCKED_NEEDS_USER' : 'COMPLETED');
    assert.equal(result.preflight.status, 'passed');
    assertExact(f, result.finalAcceptance.acceptance);
    assert.equal(result.finalAcceptance.status, resume ? 'passed' : 'blocked');
    if (!resume) assert.match(result.finalAcceptance.acceptance.stdout, /workspace CLI regressed/);
    assert.equal(result.frozenBaseline.exitCode, 0);
    assert.equal(result.frozenFinal.exitCode, 0);
  });
}
