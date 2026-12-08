import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withRunLease } from '../../src/core/orchestrator/runLease.js';
import { writeFileAtomicSync } from '../../src/core/orchestrator/stateStore.js';
import { engineerConfigurations } from '../../src/core/engineer/controller.js';
import { analyzeExperiment, computePlot, type Observation } from './experiment-report.js';

type Configuration = keyof typeof engineerConfigurations;
type Entry = { path: string; sha256: string };
type Condition = { id: string; model: string; judge: string; container: string; timeMs: number;
  budget: Record<string, number>; seed: 'unsupported'; entries: Partial<Record<Configuration, Entry>> };
export type Plan = {
  version: 1; dataset: string; split: string; tasks: readonly string[]; configurations: readonly Configuration[];
  conditions: readonly Condition[]; replicates: readonly number[]; attempts: number; concurrency: number;
  evaluator?: { kitRevision: string; manifestSha256: string };
};
type Trial = { task: string; configuration: Configuration; condition: string; replicate: number; id: string;
  model: string; judge: string; entry: Entry };
const idPattern = /^[a-z0-9][a-z0-9_-]*$/i;
const phaseOneSplit = '0830255633e2aad4b5ae81d29a22f54ed2f81d1f281d9ec85cedc2dba0bbad96';
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item);
}

export function experimentTrials(plan: Plan): Trial[] {
  if (plan.version !== 1 || !plan.dataset || !plan.split || !positive(plan.attempts) || !positive(plan.concurrency) ||
      plan.replicates.join(',') !== '1,2,3' || !plan.configurations.length || !plan.tasks.length || !plan.conditions.length ||
      new Set(plan.tasks).size !== plan.tasks.length || new Set(plan.configurations).size !== plan.configurations.length ||
      new Set(plan.conditions.map(item => item.id)).size !== plan.conditions.length ||
      plan.tasks.some(task => !idPattern.test(task)) ||
      plan.configurations.some(configuration => !Object.hasOwn(engineerConfigurations, configuration))) {
    throw new Error('Invalid experiment plan.');
  }
  const trials: Trial[] = [];
  for (const condition of plan.conditions) {
    if (!idPattern.test(condition.id) || !condition.model || !condition.judge || !condition.container ||
        !positive(condition.timeMs) || condition.seed !== 'unsupported' ||
        Object.entries(condition.budget).some(([name, value]) =>
          !['calls', 'tokens', 'usd'].includes(name) || !Number.isFinite(value) || value < 0 ||
          (name !== 'usd' && !Number.isSafeInteger(value)))) throw new Error('Invalid matched condition.');
    for (const task of plan.tasks) for (const replicate of plan.replicates) {
      // Rotate stage ordering across repeats while preserving the declared task and condition order.
      const shift = (replicate - 1) % plan.configurations.length;
      for (const configuration of [...plan.configurations.slice(shift), ...plan.configurations.slice(0, shift)]) {
        const entry = condition.entries[configuration];
        if (!entry?.path || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('Missing entry fingerprint for ' + configuration);
        trials.push({ task, replicate, configuration, condition: condition.id, model: condition.model,
          judge: condition.judge, entry, id: [condition.id, task, replicate, configuration].join('/') });
      }
    }
  }
  return trials;
}

function trialRoot(root: string, trial: Trial) { return path.resolve(root, ...trial.id.split('/')); }

export function readTrial(root: string, trial: Trial): Observation | undefined {
  const file = path.join(trialRoot(root, trial), 'observation.json');
  if (!fs.existsSync(file)) return;
  const observation = read(file) as Observation;
  for (const key of ['task', 'replicate', 'configuration', 'condition'] as const) {
    if (observation[key] !== trial[key]) throw new Error('Mismatched observation: ' + file);
  }
  const raw = observation.evidence.split('#/tasks/0')[0];
  if (!observation.evidenceSha256 || digest(fs.readFileSync(raw)) !== observation.evidenceSha256)
    throw new Error('Published evaluator evidence changed: ' + raw);
  return observation;
}

const retryKinds = new Set(['evaluator', 'checks failed', 'no trial', 'not started', 'no reward']);
const evaluatorFaults = new Set([...retryKinds, 'grader failed', 'task error', 'image', 'harbor failed']);

function evaluatorResult(out: string, trial: Trial): { observation: Observation; retry: boolean } | undefined {
  const filename = path.join(out, 'results.json');
  if (!fs.existsSync(filename)) return;
  const bytes = fs.readFileSync(filename);
  const raw = JSON.parse(bytes.toString('utf8'));
  if (raw.model !== trial.model || raw.judge_model !== trial.judge ||
      raw.tasks?.length !== 1 || raw.tasks[0].id !== trial.task) throw new Error('Evaluator result does not match ' + trial.id);
  const [row] = raw.tasks;
  const kind = row.kind === 'harness' || row.kind === 'not started' ? 'harness-failure'
    : evaluatorFaults.has(row.kind) ? 'evaluator-fault'
      : row.measured ? 'graded' : 'ungraded';
  const score = row.measured ? row.score : null;
  if (row.measured && (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1))
    throw new Error('Invalid normalized evaluator score: ' + filename);
  const trace = row.trial ? path.resolve(out, row.trial, 'result.json') : undefined;
  const gradedBy = row.graded_by ? path.resolve(out, row.graded_by, 'result.json') : undefined;
  for (const target of [trace, gradedBy]) {
    if (target && (path.isAbsolute(path.relative(out, target)) || path.relative(out, target).startsWith('..')))
      throw new Error('Evaluator locator escapes the attempt.');
  }
  const observation: Observation = { configuration: trial.configuration, task: trial.task, replicate: trial.replicate, condition: trial.condition,
    kind, score, hardRules: 'unknown', seconds: Number.isFinite(row.seconds) && row.seconds >= 0 ? row.seconds : null,
    // The kit omits zero counters and does not distinguish estimates or all cache counters.
    tokens: null, cost: null, failures: [], evidence: filename + '#/tasks/0', evidenceSha256: digest(bytes), trace, gradedBy };
  return { observation, retry: !row.measured && retryKinds.has(row.kind) };
}

export async function runExperiment(plan: Plan, root: string, execute: (trial: Trial, out: string) => Promise<void>,
  publish = writeFileAtomicSync) {
  const trials = experimentTrials(plan);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  await withRunLease(root, async () => {
    const planFile = path.join(root, 'plan.json');
    if (fs.existsSync(planFile) && fs.readFileSync(planFile, 'utf8') !== json(plan))
      throw new Error('The saved plan differs from the supplied plan.');
    if (!fs.existsSync(planFile)) publish(planFile, json(plan));
    const executeTrial = async (trial: Trial) => {
      if (readTrial(root, trial)) return;
      const folder = trialRoot(root, trial);
      fs.mkdirSync(folder, { recursive: true });
      let outcome: Observation | undefined;
      for (let attempt = 1; attempt <= plan.attempts; attempt++) {
        const out = path.join(folder, 'attempt-' + attempt);
        const invocation = path.join(folder, 'attempt-' + attempt + '.json');
        let evaluated = evaluatorResult(out, trial);
        if (!evaluated && !fs.existsSync(invocation)) {
          publish(invocation, json({ trial, out }));
          await execute(trial, out);
          evaluated = evaluatorResult(out, trial);
        }
        if (evaluated) {
          outcome = evaluated.observation;
          if (!evaluated.retry) break;
        }
      }
      if (!outcome) {
        const evidence = path.join(folder, 'attempt-' + plan.attempts + '.json');
        outcome = { configuration: trial.configuration, task: trial.task, replicate: trial.replicate, condition: trial.condition,
          kind: 'evaluator-fault', evidence, evidenceSha256: digest(fs.readFileSync(evidence)) };
      }
      publish(path.join(folder, 'observation.json'), json(outcome));
    };
    for (let index = 0; index < trials.length; index += plan.concurrency) {
      const results = await Promise.allSettled(trials.slice(index, index + plan.concurrency).map(executeTrial));
      const error = results.find(result => result.status === 'rejected');
      if (error?.status === 'rejected') throw error.reason;
    }
  });
}

export function entryFingerprint(root: string) {
  const rows: string[] = [];
  const visit = (directory: string) => {
    for (const item of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const name = directory + item.name;
      if (/(^|\/)(?:\.git|\.env(?:\..*)?|refs|artifacts|node_modules|grader|graders)(\/|$)/i.test(name))
        throw new Error('Excluded entry path: ' + name);
      if (item.isDirectory()) visit(name + '/');
      else if (item.isFile()) rows.push(name + '\0' + digest(fs.readFileSync(path.join(root, name))));
      else throw new Error('Non-regular entry path: ' + name);
    }
  };
  visit('');
  return digest(rows.sort().join('\n'));
}

export function evaluatorArgs(trial: Trial, out: string, tasksDir: string, envFile?: string) {
  return ['run', 'python', 'eval/run.py', path.resolve(trial.entry.path), '--no-export',
    '--tasks', trial.task, '--tasks-dir', tasksDir, '--out', out, '--attempts', '1', '--trials', '1',
    ...(envFile ? ['--env-file', envFile] : [])];
}

async function main(args: string[]) {
  const [verb, file, root, kit, tasksDir, splitFile, envFile] = args;
  if (verb === 'matrix' && !file) { process.stdout.write(json(engineerConfigurations)); return; }
  if (verb === 'fingerprint' && file && !root) { process.stdout.write(entryFingerprint(file) + '\n'); return; }
  if (!file || !root) throw new Error('Usage: experiment.ts matrix | fingerprint <entry> | report <plan> <runs> | run <plan> <runs> <kit> <tasks-dir> <split.json> [env-file]');
  const plan: Plan = read(file);
  const trials = experimentTrials(plan);
  if (verb === 'report') {
    if (fs.readFileSync(path.join(root, 'plan.json'), 'utf8') !== json(plan)) throw new Error('Report plan differs from the run plan.');
    const report = analyzeExperiment(trials, trials.flatMap(trial => readTrial(root, trial) ?? []));
    writeFileAtomicSync(path.resolve(root, 'report.json'), json(report));
    writeFileAtomicSync(path.resolve(root, 'score-versus-compute.svg'), computePlot(report));
    return;
  }
  if (verb !== 'run' || !kit || !tasksDir || !splitFile) throw new Error('Supply the pinned evaluator, task directory and split file.');
  const kitGit = (...args: string[]) => execFileSync('git', ['-C', kit, ...args], { encoding: 'utf8' }).trim();
  if (!plan.evaluator || kitGit('rev-parse', 'HEAD') !== plan.evaluator.kitRevision ||
      kitGit('status', '--porcelain', '--', 'eval', 'kit', 'uv.lock', 'pyproject.toml') ||
      digest(fs.readFileSync(path.join(kit, 'eval', 'dev_set.yaml'))) !== plan.evaluator.manifestSha256)
    throw new Error('The kit checkout differs from the evaluator declared in the plan.');
  const splitBytes = fs.readFileSync(splitFile);
  const split = JSON.parse(splitBytes.toString('utf8'));
  const normalSplitHash = digest(splitBytes.toString('utf8').replace(/\r\n/g, '\n'));
  if (digest(splitBytes) !== plan.split ||
      (digest(splitBytes) !== phaseOneSplit && normalSplitHash !== phaseOneSplit) || split.revision !== plan.dataset ||
      plan.tasks.some(task => !split.development.includes(task) || split.holdout.includes(task)))
    throw new Error('Development plan must match the pinned split and contain only development tasks.');
  // Run the kit's dataset check in the evaluator process. Only the selected development
  // task folders are opened. Neither the evaluator nor the corpus is part of an entry.
  const verifyTasks = [
    'import pathlib, sys, yaml',
    'from eval.run import has_link, tree_sha256',
    'manifest = yaml.safe_load(pathlib.Path("eval/dev_set.yaml").read_text(encoding="utf-8"))',
    'if manifest["tasks_revision"] != sys.argv[2]: sys.exit("Unexpected dataset revision")',
    'hashes = {task["id"]: task["sha256"] for task in manifest["tasks"]}',
    'for name in sys.argv[3:]:',
    '    folder = pathlib.Path(sys.argv[1]) / name',
    '    if not folder.is_dir() or folder.is_symlink() or has_link(folder) or tree_sha256(folder) != hashes.get(name):',
    '        sys.exit("Task folder differs from the pinned dataset: " + name)',
  ].join('\n');
  execFileSync('uv', ['run', 'python', '-c', verifyTasks, path.resolve(tasksDir), plan.dataset, ...plan.tasks],
    { cwd: path.resolve(kit), stdio: 'inherit' });
  for (const condition of plan.conditions) {
    let sharedSettings: string | undefined;
    for (const configuration of plan.configurations) {
      const entry = condition.entries[configuration]!;
      if (entryFingerprint(entry.path) !== entry.sha256) throw new Error('Entry fingerprint differs: ' + entry.path);
      const declaration = fs.readFileSync(path.join(entry.path, 'submission.yaml'), 'utf8');
      const model = declaration.match(/^model_api:\s*['"]?([^'"\s#]+)/m)?.[1];
      if (model !== condition.model) throw new Error('Entry model differs: ' + entry.path);
      if (configuration === 'A0') continue;
      const { configuration: recorded, ...settings } = read(path.join(entry.path, 'experiment-settings.json'));
      const fingerprint = canonical(settings);
      if (recorded !== configuration || settings.targetMs !== condition.timeMs ||
          canonical(settings.limits ?? {}) !== canonical(condition.budget) ||
          !declaration.includes('experiment-settings.json') ||
          (sharedSettings !== undefined && sharedSettings !== fingerprint)) throw new Error('Entry settings differ: ' + entry.path);
      sharedSettings = fingerprint;
    }
  }
  const invocationFile = path.resolve(root, 'evaluator.json');
  const invocation = json({ kit: fs.realpathSync(kit), tasksDir: fs.realpathSync(tasksDir),
    envFile: envFile ? fs.realpathSync(envFile) : null });
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(invocationFile, invocation, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (fs.readFileSync(invocationFile, 'utf8') !== invocation) throw new Error('Evaluator paths differ from the recorded run.');
  }
  await runExperiment(plan, root, (trial, out) => new Promise<void>((resolve, reject) => {
    const argv = evaluatorArgs(trial, out, path.resolve(tasksDir), envFile && path.resolve(envFile));
    const log = fs.openSync(out + '.log', 'wx', 0o600);
    try {
      const child = spawn('uv', argv, { cwd: path.resolve(kit), stdio: ['ignore', log, log] });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        try {
          writeFileAtomicSync(out + '.exit.json', json({ code, signal, argv: envFile ? argv.slice(0, -2) : argv }));
          resolve();
        } catch (error) { reject(error); }
      });
    } finally { fs.closeSync(log); }
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error((error as Error).message); process.exitCode = 1; });
}
