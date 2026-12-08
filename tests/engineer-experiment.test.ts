import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { workspace } from './fixtures/engineer-reader.js';

test('paired analysis preserves missingness, scores partial output, and pairs only within matched conditions', async () => {
  const { analyzeExperiment } = await import('../scripts/engineer/experiment-report.js');
  const point = (configuration: string, task: string, replicate: number, outcome: object) =>
    ({ configuration, task, replicate, condition: 'model-a', evidence: 'results.json#' + replicate, ...outcome });
  const expected = [
    ...[1, 2, 3].flatMap(replicate => ['A0', 'A1'].map(configuration => point(configuration, 'memo', replicate, {}))),
    point('A1', 'memo', 1, { condition: 'model-b' }),
  ];
  const measured = { kind: 'graded', score: 0.5, hardRules: 'passed', seconds: 10, tokens: 100,
    cost: { usd: 0.01, source: 'fixture tariff' }, failures: [] };
  const observed = [
    point('A0', 'memo', 1, measured),
    point('A1', 'memo', 1, { ...measured, score: 0.7, seconds: 14, tokens: 130, cost: { usd: 0.03, source: 'fixture tariff' } }),
    point('A0', 'memo', 2, { ...measured, kind: 'harness-failure', score: 0.2, hardRules: 'failed',
      failures: [{ category: 'wrong output format or path', evidence: 'trace.json#item-2' }] }),
    point('A1', 'memo', 2, { kind: 'evaluator-fault' }),
    point('A0', 'memo', 3, { kind: 'ungraded' }),
    point('A1', 'memo', 3, { ...measured, score: 0.3, hardRules: 'unknown', tokens: null, cost: null }),
    point('A1', 'memo', 1, { ...measured, condition: 'model-b' }),
  ];
  const report = analyzeExperiment(expected, [...observed].reverse());
  const { A0, A1 } = report.configurations['model-a'];
  assert.equal(A0.officialScore, 0.7 / 3);
  assert.equal(A0.allMustPass, 0.5);
  assert.equal(A1.officialScore, 1 / 3);
  assert.deepEqual(A1.coverage, { planned: 3, graded: 2, hardRules: 1, seconds: 2, tokens: 1, cost: 1 });
  const paired = report.comparisons.find(item => item.condition === 'model-a')!;
  assert.equal(paired.pairs.length, 3);
  assert.deepEqual(paired.pairs.map(pair => [pair.seconds, pair.tokens, pair.costUsd]), [[4, 30, 0.019999999999999997], [null, null, null], [null, null, null]]);
  assert.ok(Math.abs(paired.pairs[0].score! - 0.2) < 1e-12);
  assert.equal(paired.pairs[1].score, null);
  assert.equal(report.failures['wrong output format or path'][0].evidence, 'trace.json#item-2');
  assert.equal(report.compute.some(item => item.point.condition === 'model-b'), true);
  assert.throws(() => analyzeExperiment(expected, [...observed, observed[0]]), /Duplicate/);
});

test('runner reuses durable raw evaluator results after publication fails and reuses completed trials on resume', async t => {
  const { runExperiment, readTrial, experimentTrials } = await import('../scripts/engineer/experiment.js');
  const root = workspace(t);
  const conditions = [{ id: 'matched', model: 'fixture/model', judge: 'fixture-judge', container: 'fixture-image',
    timeMs: 120_000, budget: { calls: 10 }, seed: 'unsupported' as const,
    entries: { A0: { path: 'native-entry', sha256: '0'.repeat(64) }, A1: { path: 'engineer-entry', sha256: '1'.repeat(64) } } }];
  const plan = { version: 1 as const, dataset: 'fixture-revision', split: 'fixture', tasks: ['memo'], conditions,
    configurations: ['A0', 'A1'] as const, replicates: [1, 2, 3] as const, attempts: 2, concurrency: 2 };
  const trials = experimentTrials(plan);
  const called: string[] = [];
  const execute = async (trial: typeof trials[number], out: string) => {
    called.push(trial.id);
    if (trial.configuration === 'A0') await new Promise(resolve => setTimeout(resolve, 15));
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(path.join(out, 'trial'));
    fs.writeFileSync(path.join(out, 'trial', 'result.json'), '{}');
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ model: trial.model, judge_model: trial.judge,
      tasks: [{ id: trial.task, score: 0.4, kind: 'harness', measured: true, seconds: 17, trial: 'trial',
        tokens: { input: 80, output: 20 } }] }));
  };
  let interrupted = false;
  const publish = (file: string, data: string) => {
    if (file.endsWith('observation.json') && !interrupted) {
      interrupted = true;
      throw new Error('simulated publication interruption');
    }
    fs.writeFileSync(file, data);
  };
  await assert.rejects(runExperiment(plan, root, execute, publish), /simulated publication interruption/);
  await runExperiment(plan, root, execute);
  assert.equal(called.length, 6);
  assert.equal(new Set(called).size, 6);
  assert.ok(called.some(id => id.includes('A0')));
  const observation = readTrial(root, trials[0])!;
  assert.equal(observation.kind, 'harness-failure');
  assert.equal(observation.score, 0.4);
  assert.equal(observation.hardRules, 'unknown');
  assert.equal(observation.tokens, null);
  assert.ok(fs.existsSync(observation.evidence.split('#')[0]));
  await runExperiment(plan, root, async () => assert.fail('replayed completed trial'));
  const planFile = path.join(root, 'plan.json');
  const cli = path.join(process.cwd(), 'scripts', 'engineer', 'experiment.ts');
  execFileSync(process.execPath, ['--import', 'tsx', cli, 'report', planFile, root]);
  const report = JSON.parse(fs.readFileSync(path.join(root, 'report.json'), 'utf8'));
  assert.equal(report.configurations.matched.A0.officialScore, (0.4 + 0.4 + 0.4) / 3);
  assert.equal(report.comparisons[0].pairs.length, 3);
  assert.equal(report.compute.length, 6);
  const plot = fs.readFileSync(path.join(root, 'score-versus-compute.svg'), 'utf8');
  assert.equal((plot.match(/<circle /g) ?? []).length, 6);
  assert.ok(plot.includes('results.json#/tasks/0'));
});

test('trial retries follow evaluator categories and the published observation is bound to the raw result', async t => {
  const { experimentTrials, readTrial, runExperiment } = await import('../scripts/engineer/experiment.js');
  const root = workspace(t);
  const plan = { version: 1 as const, dataset: 'fixture-revision', split: 'fixture', tasks: ['memo'],
    configurations: ['A0'] as const, replicates: [1, 2, 3], attempts: 3, concurrency: 3,
    conditions: [{ id: 'matched', model: 'fixture/model', judge: 'fixture-judge', container: 'fixture-image', timeMs: 100_000,
      budget: {}, seed: 'unsupported' as const, entries: { A0: { path: 'native-entry', sha256: '0'.repeat(64) } } }] };
  const trials = experimentTrials(plan);
  const seen: number[][] = [[], [], []];
  await runExperiment(plan, root, async (trial, out) => {
    const attempt = Number(path.basename(out).split('-')[1]);
    seen[trial.replicate - 1].push(attempt);
    fs.mkdirSync(out, { recursive: true });
    const kind = [['not started', 'no reward', 'harness'], ['grader failed'], ['image']][trial.replicate - 1][attempt - 1];
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ model: trial.model, judge_model: trial.judge,
      tasks: [{ id: trial.task, kind, measured: kind === 'harness', score: kind === 'harness' ? 0.4 : 0 }] }));
  });
  assert.deepEqual(seen, [[1, 2, 3], [1], [1]]);
  assert.equal(readTrial(root, trials[1])?.kind, 'evaluator-fault');
  const result = readTrial(root, trials[0])!;
  assert.equal(result.score, 0.4);
  fs.appendFileSync(result.evidence.split('#')[0], ' ');
  assert.throws(() => readTrial(root, trials[0]), /evidence changed/);
});
