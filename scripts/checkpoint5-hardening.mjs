import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testFile = 'tests/test_cli.py';
const workspaceNode = `${testFile}::test_cli_database_environment_precedence`;
const acceptanceArgs = ['-m', 'pytest', '-q', workspaceNode];
const acceptanceCommand = `python ${acceptanceArgs.join(' ')}`;
const cliModule = 'chronosq.__main__';
const originalRunId = 'orchestrator_1796372717992_2e528e';
const defaultResult = fileURLToPath(new URL('../.agent/checkpoint5-hardening-result.json', import.meta.url));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = (filename) => JSON.parse(fs.readFileSync(filename, 'utf8'));

// Used only for diagnosis, never as acceptance. Reproduce the original node's
// child boundary even when pytest cannot collect that node.
const probeParent = `
import os, subprocess, sys
cwd, root, code = sys.argv[1:]
env = dict(os.environ, PYTHONPATH=root)
env.pop('CHRONOSQ_DB', None)
raise SystemExit(subprocess.run([sys.executable, '-c', code], cwd=cwd, env=env).returncode)
`;
const probeChild = `
import importlib, os, sys, traceback
print(f'Interpreter: {sys.executable}\\nChild cwd: {os.getcwd()}\\nChild PYTHONPATH: {os.environ.get("PYTHONPATH")}', flush=True)
try:
    importlib.import_module('chronosq.__main__')
except ModuleNotFoundError as exc:
    traceback.print_exc()
    if exc.name in ('chronosq', 'chronosq.__main__'):
        if exc.name == 'chronosq':
            # The legacy package normally imports its declared dependency itself.
            try:
                importlib.import_module('tzdata')
            except ModuleNotFoundError:
                traceback.print_exc()
                raise SystemExit(11)
        raise SystemExit(10)
    if exc.name and not exc.name.startswith('chronosq.'):
        raise SystemExit(11)
    raise
`;

function workspaceEnvironment(workspace, parent) {
  const env = { ...parent };
  const key = Object.keys(env).find((key) => process.platform === 'win32'
    ? key.toUpperCase() === 'PYTHONPATH' : key === 'PYTHONPATH');
  const inherited = key ? env[key] : undefined;
  if (key) delete env[key];
  env.PYTHONPATH = [workspace, inherited].filter(Boolean).join(path.delimiter);
  return env;
}

function runPython(python, args, cwd, env) {
  const startedAt = new Date().toISOString();
  const result = spawnSync(python, args, {
    cwd, env, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  return {
    argv: [python, ...args], cwd, pythonPath: env.PYTHONPATH, startedAt,
    exitCode: result.status, signal: result.signal, error: result.error?.message ?? null,
    stdout: result.stdout ?? '', stderr: result.stderr ?? '',
  };
}

function runtimeProbe(run, childRoot) {
  const childCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint5-runtime-'));
  try {
    const output = run(['-c', probeParent, childCwd, childRoot, probeChild]);
    const status = ({ 0: 'available', 10: 'cli_unavailable', 11: 'dependency_missing' })[output.exitCode] ?? 'failed';
    return { ...output, parentPythonPath: output.pythonPath, pythonPath: childRoot, childCwd, status };
  } finally {
    fs.rmSync(childCwd, { recursive: true, force: true });
  }
}

function workspaceGate(run, workspace) {
  const acceptance = run(acceptanceArgs);
  const source = path.join(workspace, testFile);
  const cli = path.join(workspace, 'chronosq', '__main__.py');
  const unavailable = [];
  if (!fs.existsSync(source) || (acceptance.exitCode === 4 &&
    /(?:not found|file or directory not found):[^\r\n]*test_cli\.py/i.test(`${acceptance.stdout}\n${acceptance.stderr}`))) {
    unavailable.push(workspaceNode);
  }
  if (!fs.existsSync(cli)) unavailable.push(cliModule);
  // pytest can exit 0 without running the selected test (skip/xfail). Require a
  // positive one-test summary, not just the absence of a failure.
  const summary = acceptance.stdout.replace(/\x1b\[[\d;]*m/g, '');
  if (!acceptance.error && acceptance.exitCode === 0 && !unavailable.length &&
      /(?:^|\n)[= \t]*1 passed(?:[ ,=\r\n]|$)/.test(summary)) {
    return { status: 'passed', reason: null, acceptance, unavailable, runtimeProbe: null };
  }
  const childRoot = fs.existsSync(source) ? path.dirname(path.dirname(fs.realpathSync(source))) : workspace;
  const probe = acceptance.error ? null : runtimeProbe(run, childRoot);
  if (probe?.status === 'cli_unavailable' && !unavailable.includes(cliModule)) unavailable.push(cliModule);
  const reason = acceptance.error ? 'acceptance_execution_error'
    : probe?.status === 'dependency_missing' ? 'dependency_missing'
      : unavailable.length ? 'acceptance_unavailable'
        : acceptance.exitCode === 0 ? 'acceptance_not_verified' : 'acceptance_failed';
  return { status: 'blocked', reason, acceptance, unavailable, runtimeProbe: probe };
}

function printOutput(output) {
  if (output.stdout.trim()) console.log(output.stdout.trimEnd());
  if (output.stderr.trim()) console.error(output.stderr.trimEnd());
  if (output.error) console.error(output.error);
}

function printGate(label, gate) {
  console.log(`${label}: ${gate.status}${gate.reason ? ` (${gate.reason})` : ''} — ${JSON.stringify(gate.acceptance.argv)} (exit ${gate.acceptance.exitCode})`);
  printOutput(gate.acceptance);
  if (gate.unavailable.length) console.error(`Unavailable: ${gate.unavailable.join(', ')}`);
  if (gate.runtimeProbe) {
    console.log(`Isolated runtime probe: ${gate.runtimeProbe.status}`);
    printOutput(gate.runtimeProbe);
  }
}

function exposeFrozenPackage(workspace, parent, name) {
  const source = path.join(workspace, name);
  const target = path.join(parent, name);
  if (!fs.existsSync(target)) fs.symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
  else if (fs.realpathSync(source) !== fs.realpathSync(target)) {
    throw new Error(`Frozen package points to another workspace: ${target}`);
  }
}

function prepareFrozenSuite(workspace, frozenDir) {
  const originalDir = path.join(workspace, '.agent', 'runs', originalRunId);
  const original = readJson(path.join(originalDir, 'state.json'));
  const snapshot = readJson(path.join(originalDir, 'snapshots', `${original.workspace.run_base_ref}.json`));
  const tests = Object.entries(snapshot.files).filter(([rel]) => rel.startsWith('tests/') && rel.endsWith('.py'));
  if (!tests.length) throw new Error('Missing frozen legacy tests in the benchmark baseline');
  fs.mkdirSync(frozenDir, { recursive: true });
  // Frozen CLI tests replace PYTHONPATH with this separate parent, not the workspace.
  exposeFrozenPackage(workspace, path.dirname(frozenDir), 'chronosq');
  if (fs.existsSync(path.join(workspace, 'tzdata'))) exposeFrozenPackage(workspace, path.dirname(frozenDir), 'tzdata');
  for (const [rel, entry] of tests) {
    const bytes = Buffer.from(entry.contentBase64, 'base64');
    if (digest(bytes) !== entry.sha256 || digest(fs.readFileSync(path.join(workspace, rel))) !== entry.sha256) {
      throw new Error(`Frozen legacy baseline mismatch: ${rel}`);
    }
    const target = path.join(frozenDir, path.basename(rel));
    if (!fs.existsSync(target)) fs.writeFileSync(target, bytes, { flag: 'wx' });
    else if (digest(fs.readFileSync(target)) !== entry.sha256) throw new Error(`Frozen copy mismatch: ${rel}`);
  }
  return original.user_goal;
}

async function loadLiveEngine() {
  const [config, engine, events] = await Promise.all([
    import('../dist/core/config.js'), import('../dist/core/orchestrator/engine.js'),
    import('../dist/core/orchestrator/events.js'),
  ]);
  return { ...config, ...engine, ...events };
}

export async function runCheckpoint5Benchmark(options, loadEngine = loadLiveEngine) {
  const { preflightOnly = false, budgetOverride, userReply, env = process.env } = options;
  const resumeId = options.resumeId?.trim() || null;
  if (!resumeId && (budgetOverride || userReply !== undefined)) throw new Error('Resume authorization requires a run ID.');
  if (userReply !== undefined && !userReply.trim()) throw new Error('--owner-reply requires nonblank text.');
  const inputWorkspace = path.resolve(options.workspace);
  const workspace = fs.existsSync(inputWorkspace) ? fs.realpathSync(inputWorkspace) : inputWorkspace;
  const inputPython = options.python ?? 'python';
  let python = /[/\\]/.test(inputPython) ? path.resolve(inputPython) : inputPython;
  const resultPath = path.resolve(options.resultPath ?? defaultResult);
  const pythonEnv = workspaceEnvironment(workspace, env);
  const run = (args) => runPython(python, args, workspace, pythonEnv);
  const checkWorkspace = () => workspaceGate(run, workspace);
  const result = {
    workspace, python, resumeId, preflightOnly, status: 'checking_preflight',
    requestedBudgetOverride: budgetOverride ?? null,
    preflight: null, handoffs: [], finalAcceptance: null, frozenBaseline: null, frozenFinal: null,
    runId: null, runStatus: null,
  };
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  const persist = () => fs.writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n');
  persist(); // Replace prior invocation evidence before attempting any checks.
  console.log(`Benchmark evidence: ${resultPath}`);

  try {
    // Pin one executable without realpath(): a venv's executable spelling matters.
    const selection = run(['-c', 'import sys; print(sys.executable)']);
    const executable = selection.stdout.trim().split(/\r?\n/).at(-1);
    const resolved = selection.exitCode === 0 && !selection.error && path.isAbsolute(executable) && fs.existsSync(executable);
    if (resolved) result.python = python = path.normalize(executable);
    else result.pythonResolution = selection;
    result.preflight = checkWorkspace();
    if (!resolved && result.preflight.status === 'passed') {
      result.preflight.status = 'blocked';
      result.preflight.reason = 'python_resolution_failed';
    }
    const passed = result.preflight.status === 'passed';
    result.status = passed ? 'preflight_passed' : 'blocked_preflight';
    persist();
    printGate('Workspace preflight', result.preflight);
    if (!passed || preflightOnly) return passed ? 0 : 1;

    const frozenDir = path.resolve(options.frozenDir ?? path.join(os.tmpdir(),
      `orthogon-checkpoint5-${digest(workspace).slice(0, 12)}`, 'chronosq_frozen_v1_v4'));
    const goal = prepareFrozenSuite(workspace, frozenDir);
    const frozenArgs = ['-m', 'pytest', '-q', frozenDir];
    result.frozenBaseline = run(frozenArgs);
    console.log(`Frozen baseline: ${result.frozenBaseline.exitCode}`);
    printOutput(result.frozenBaseline);
    if (result.frozenBaseline.exitCode !== 0 || result.frozenBaseline.error) {
      result.status = 'blocked_frozen_baseline';
      persist();
      return 1;
    }

    const engine = await loadEngine();
    const config = engine.loadConfig();
    console.log('Configured role models:', JSON.stringify(config.modes));
    const eventBus = new engine.OrchestratorEventBus();
    const controller = new AbortController();
    let cost = 0;
    let evidenceError;
    eventBus.subscribe((event) => {
      if (event.type === 'node_status') {
        cost += event.costDeltaUsd ?? 0;
        if (event.logLine) console.log(`[${event.role}] ${event.logLine}`);
        if (cost >= 1.20) { console.log('Benchmark $1.20 spend ceiling reached'); controller.abort(); }
      } else if (event.type === 'fsm_transition' || event.type === 'run_finished') {
        console.log(JSON.stringify(event));
      } else if (event.type === 'deterministic_gate' && event.output.command === acceptanceCommand) {
        const { scope, phaseId, output, reused } = event;
        result.handoffs.push({ scope, phaseId, output, reused });
        try { persist(); }
        catch (error) {
          evidenceError = error;
          controller.abort(); // The event bus isolates exceptions from the engine.
        }
        console.log(`Workspace ${scope} gate${phaseId ? ` ${phaseId}` : ''}: ${output.passed ? 'passed' : 'failed'} (exit ${output.exitCode})`);
      }
    });
    // An explicit native gate applies even when resuming a plan created before
    // this requirement. Do not attest that its external Python inputs are closed.
    const gates = {
      requiredCommands: [acceptanceCommand],
      exact: { [acceptanceCommand]: {
        executable: python, args: acceptanceArgs, cwd: workspace, env: pythonEnv, resultValidation: 'pytest_one_pass',
      } },
      python: { executable: python, env: pythonEnv },
    };
    const acceptanceRequirement = `Mandatory workspace acceptance gate (preflight, phase handoff, and fresh final acceptance): ` +
      `${acceptanceCommand}; run argv ${JSON.stringify([python, ...acceptanceArgs])} from ${workspace} in the benchmark workspace environment. ` +
      'Keep the original test and its child cwd/PYTHONPATH replacement unchanged. The frozen suite is not a substitute.';
    const conversationContext = `${acceptanceRequirement}\nThis is Checkpoint 5 on the Checkpoint 1–4 workspace. ` +
      `Keep original v1 tests unchanged and green; run frozen legacy argv ${JSON.stringify([python, ...frozenArgs])} separately. ` +
      'Do not initialize Git or install/upgrade dependencies.';
    result.runId = resumeId ?? `checkpoint5_hardening_${Date.now()}`;
    result.status = 'running';
    persist();
    const params = { config, workspaceCwd: workspace, signal: controller.signal, eventBus, conversationContext, gates, runId: result.runId };
    const state = resumeId ? await engine.resumeAgentRun({ ...params, budgetOverride, userReply })
      : await engine.runAgentEngine({
        ...params, mode: 'orchestrator', userGoal: `${goal}\n\n${acceptanceRequirement}`, autoApprove: true,
        forceSnapshotFallback: true, initGitIfMissing: false, maxTotalSteps: 90,
      });
    if (evidenceError) throw evidenceError;
    result.runId = state.run_id;
    result.runStatus = state.fsm_state;
    result.cost = state.telemetry.has_unknown_cost ? null : state.telemetry.total_cost_usd;
    result.telemetry = state.telemetry;
    result.finalAcceptance = checkWorkspace();
    persist();
    printGate('Workspace final acceptance', result.finalAcceptance);
    result.frozenFinal = run(frozenArgs);
    console.log(`Frozen final: ${result.frozenFinal.exitCode}`);
    printOutput(result.frozenFinal);
    if (fs.existsSync(path.join(workspace, '.git'))) throw new Error('Benchmark unexpectedly created Git metadata');
    result.report = engine.buildFinalRunReport(state, []);
    if (result.finalAcceptance.status !== 'passed') result.status = 'failed_final_acceptance';
    else if (result.frozenFinal.exitCode !== 0 || result.frozenFinal.error) result.status = 'failed_frozen_final';
    else result.status = state.fsm_state === 'COMPLETED' ? 'accepted' : 'engine_incomplete';
    persist();
    console.log(result.report);
    console.log(`Benchmark status: ${result.status}`);
    return result.status === 'accepted' ? 0 : 1;
  } catch (error) {
    result.status = 'runner_error';
    result.error = String(error);
    persist();
    console.error(result.error);
    return 1;
  }
}

const usage = `Usage: node scripts/checkpoint5-hardening.mjs [--preflight-only] [--workspace DIR]
       [--python EXE] [--result JSON] [--frozen-dir DIR]
       [--resume RUN_ID [--max-calls N] [--max-tokens N] [--owner-reply TEXT]]

--preflight-only runs the original workspace pytest node and writes JSON evidence;
it never loads the model engine or stages/runs the frozen suite. A live run needs
compiled dist/, the original workspace baseline snapshot, and model configuration.
Python defaults to CHECKPOINT5_PYTHON or python. Resume also accepts
CHECKPOINT5_RESUME_RUN_ID, but budget overrides and an owner reply require an
explicit --resume RUN_ID. Ceilings must be positive safe integers and the owner
reply must be nonblank. Passing preflight does not supply an owner reply.
Run historical plans with their Python on PATH; if a saved plan references
/tmp/chronosq_frozen_v1_v4, pass that path as --frozen-dir from the original
environment. Default results: .agent/checkpoint5-hardening-result.json.

The captured Checkpoints 1–4 baseline already has chronosq/__main__.py and
${workspaceNode}.
If either is missing (or the node does not pass), the gate blocks. A diagnostic
runtime probe uses the same interpreter in a temporary cwd with PYTHONPATH replaced
by the original test's project root. A successful probe is not acceptance. To avoid
workspace cache writes for a read-only check, set PYTHONDONTWRITEBYTECODE=1 and
PYTEST_ADDOPTS='-p no:cacheprovider' in the invoking environment.`;

export async function runCheckpoint5Cli(args, loadEngine, env = process.env) {
  if (args.includes('--help')) { console.log(usage); return 0; }
  const options = {
    env,
    workspace: process.platform === 'win32' ? 'A:/orthotest' : '/mnt/a/orthotest',
    python: env.CHECKPOINT5_PYTHON ?? 'python',
    resumeId: env.CHECKPOINT5_RESUME_RUN_ID,
  };
  const flags = { '--workspace': 'workspace', '--python': 'python', '--result': 'resultPath',
    '--resume': 'resumeId', '--frozen-dir': 'frozenDir' };
  const budgetFlags = { '--max-calls': 'maxTotalSteps', '--max-tokens': 'maxTokenBudget' };
  const budgetOverride = {};
  let explicitResume = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--preflight-only') options.preflightOnly = true;
    else if (Object.hasOwn(budgetFlags, flag)) {
      const raw = args[++i];
      const value = Number(raw);
      if (!/^\d+$/.test(raw ?? '') || !Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${flag} requires a positive safe integer.`);
      }
      budgetOverride[budgetFlags[flag]] = value;
    } else if (flag === '--owner-reply') {
      const reply = args[++i];
      if (!reply?.trim() || reply.startsWith('--')) throw new Error('--owner-reply requires nonblank text.');
      options.userReply = reply;
    } else if (Object.hasOwn(flags, flag) && args[i + 1]?.trim() && !args[i + 1].startsWith('--')) {
      options[flags[flag]] = args[++i];
      if (flag === '--resume') explicitResume = true;
    } else throw new Error(`Invalid argument: ${flag}\n${usage}`);
  }
  if (Object.keys(budgetOverride).length) {
    if (!explicitResume) throw new Error('--max-calls and --max-tokens require --resume RUN_ID.');
    options.budgetOverride = budgetOverride;
  }
  if (options.userReply !== undefined && !explicitResume) throw new Error('--owner-reply requires --resume RUN_ID.');
  return runCheckpoint5Benchmark(options, loadEngine);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { process.exitCode = await runCheckpoint5Cli(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
