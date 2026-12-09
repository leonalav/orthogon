import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createEmptyConfig } from '../src/core/config.js';
import type { LlmRunner } from '../src/core/agent.js';
import type { ResolvedModelBinding } from '../src/core/orchestrator/configGate.js';
import { digest, workspace } from './fixtures/engineer-reader.js';

const binding: ResolvedModelBinding = {
  alias: 'fixture',
  modelRef: { key: 'fixture::model', modelId: 'model', providerId: 'fixture', providerName: 'Fixture' },
  provider: { id: 'fixture', name: 'Fixture', kind: 'custom',
    baseUrl: 'https://fixture.invalid/v1', apiKey: 'do-not-persist', selectedModels: ['model'] },
};
const reported = { inputTokens: 20, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 0,
  reasoningTokens: 3, isEstimated: false };
const deliverable = 'Verified engineering deliverable\n';

function reply(text: string, calls: [string, Record<string, unknown>][] = []) {
  return { text, thinking: '', usage: reported, stopReason: calls.length ? 'tool_use' as const : 'end_turn' as const,
    toolCalls: calls.map(([name, args], i) => ({ id: String(i), name, arguments: args, rawArguments: JSON.stringify(args) })) };
}

test('schedule fits the evaluator limit and honors the exact independently calculated cutoffs', async () => {
  const { engineerSchedule } = await import('../src/core/engineer/controller.js');
  assert.deepEqual(engineerSchedule({ agentTimeoutSec: null, targetMs: 9_000_000 }), {
    read: 1_350_000, rules: 2_250_000, 'safe-draft': 4_050_000, improve: 5_400_000,
    reserve: 8_100_000, deadline: 9_000_000,
  });
  assert.deepEqual(engineerSchedule({ agentTimeoutSec: 10 }), {
    read: 1500, rules: 2500, 'safe-draft': 4500, improve: 6000, reserve: 9000, deadline: 10000,
  });
  assert.equal(engineerSchedule({ agentTimeoutSec: 30000, targetMs: 30_000_000 }).deadline, 21_600_000);
  assert.equal(engineerSchedule({ agentTimeoutSec: 0 }).deadline, 0);
});

test('controller resumes across a committed output, rejects competing resume, and records each stage once', async t => {
  const { startEngineerRun, resumeEngineerRun, readEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  const runDir = path.join(directory, 'run');
  fs.mkdirSync(outputRoot);
  const environment = { config: createEmptyConfig(), bindings: [binding], now: () => 1000 };
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let draftTurns = 0;
  const llmRunner: LlmRunner = async request => {
    const prefix = request.messages[0].content;
    if (/^(Read the files|Review the file map|Improve)\./.test(prefix) || prefix.startsWith('Review the file map,')) {
      return reply('Ready');
    }
    if (prefix.startsWith('Safe draft.')) {
      draftTurns++;
      if (draftTurns === 1) return reply('', [['engineer_draft', { action: 'write', path: '/Memo.txt',
        completion: 'complete', data: Buffer.from(deliverable).toString('base64') }]]);
      assert.equal(fs.readFileSync(path.join(outputRoot, 'Memo.txt'), 'utf8'), deliverable);
      entered();
      await hold;
      return reply('Ready');
    }
    if (prefix.startsWith('Fresh-eyes check.')) {
      return request.messages.some(message => message.role === 'tool')
        ? reply('{"findings":[]}')
        : reply('', [['engineer_review_output', { path: '/Memo.txt' }]]);
    }
    throw new Error('Unexpected model invocation: ' + prefix.split('\n')[0]);
  };
  const first = startEngineerRun({ runDir, outputRoot, task: 'Required output: /Memo.txt',
    profile: { kind: 'lab', defaultBinding: binding.alias } }, { ...environment, llmRunner });
  await Promise.race([started, first.then(() => assert.fail('run ended before its committed write'))]);
  assert.equal(readEngineerRun(runDir).stage, 'safe-draft');
  const persisted = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    'import {readEngineerRun} from "./src/core/engineer/controller.ts"; console.log(JSON.stringify(readEngineerRun(process.argv[1])))', runDir],
  { encoding: 'utf8' });
  assert.equal(JSON.parse(persisted).stage, 'safe-draft');
  assert.equal(JSON.parse(persisted).files[0].sha256, digest(deliverable));
  assert.equal(persisted.includes('do-not-persist'), false);
  await assert.rejects(resumeEngineerRun(runDir, { ...environment, llmRunner }), /already active/);
  release();
  const result = await first;
  assert.deepEqual(result.transitions.map(({ from, to, reason }) => [from, to, reason]), [
    ['setup', 'read', 'file-map-ready'], ['read', 'rules', 'read-finished'],
    ['rules', 'safe-draft', 'rules-reviewed'], ['safe-draft', 'improve', 'verified-draft'],
    ['improve', 'review', 'improvement-finished'], ['review', 'hand-in', 'two-blocker-free'],
    ['hand-in', 'done', 'guard-passed'],
  ]);
  assert.equal(result.files[0].sha256, digest(deliverable));
  assert.equal(result.spend.attempts.length, 9);
  assert.equal(result.spend.tokens, 270);
  const reopened = await resumeEngineerRun(runDir, { ...environment, llmRunner: async () => assert.fail('terminal model call') });
  assert.deepEqual(reopened.transitions, result.transitions);
  assert.equal(reopened.spend.tokens, 270);
});

test('provider denial in fresh-eyes terminates the run with the exact shared spend', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(outputRoot);
  let calls = 0;
  const result = await startEngineerRun({ runDir: path.join(directory, 'run'), outputRoot,
    task: 'Required output: /Memo.txt', limits: { calls: 4, usd: 1 },
    prices: { fixture: { inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: 0.2, source: 'Synthetic rates' } },
    profile: { kind: 'lab', defaultBinding: 'fixture' } }, {
    config: createEmptyConfig(), bindings: [binding], llmRunner: async request => {
      calls++;
      return request.messages[0].content.startsWith('Safe draft.') && calls === 3
        ? reply('', [['engineer_draft', { action: 'write', path: '/Memo.txt', completion: 'complete',
          data: Buffer.from(deliverable).toString('base64') }]]) : reply('Ready');
    },
  });
  assert.equal(calls, 4);
  assert.equal(result.spend.tokens, 120);
  assert.ok(Math.abs(result.spend.usd - 0.000364) < 1e-10);
  assert.equal(result.stop, 'budget-exhausted');
  assert.equal(result.manifest?.outputs[0].sha256, digest(deliverable));
});

test('land exactly at read cutoff and prohibit late tools from mutating the next stage', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(outputRoot);
  let now = 0;
  let readCalls = 0;
  const result = await startEngineerRun({ runDir: path.join(directory, 'run'), outputRoot,
    task: 'Required output: /Memo.txt', agentTimeoutSec: 10, profile: { kind: 'lab', defaultBinding: 'fixture' } }, {
    config: createEmptyConfig(), bindings: [binding], now: () => now, llmRunner: async request => {
      if (request.messages[0].content.startsWith('Read the files.')) {
        readCalls++;
        now = 1500;
        return reply('', [['engineer_governing', { fileId: 'invalid', reason: 'Must never execute' }]]);
      }
      return reply('Ready');
    },
  });
  assert.equal(readCalls, 1);
  assert.deepEqual(result.transitions[1], { from: 'read', to: 'rules', elapsedMs: 1500, reason: 'deadline' });
  assert.equal(result.manifest?.status, 'failed');
  assert.ok(result.manifest?.failures.includes('/Memo.txt'));
});

test('Contest pins the declaration and endpoint before sending, with Argon stage thinking on the wire', async t => {
  const { startEngineerRun, resumeEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  const submissionYaml = path.join(directory, 'submission.yaml');
  fs.mkdirSync(outputRoot);
  fs.writeFileSync(submissionYaml, 'model_api: google-cloud/gemini-4-argon\n');
  const approved = { ...binding, modelRef: { ...binding.modelRef, modelId: 'gemini-4-argon' } };
  const runDir = path.join(directory, 'run');
  const options = { runDir, outputRoot, task: 'Required output: /Memo.txt', profile: {
    kind: 'contest' as const, binding: 'fixture', submissionYaml, approvedEndpoint: binding.provider.baseUrl,
  } };
  const requests: Record<string, unknown>[] = [];
  const mock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://fixture.invalid/v1/chat/completions');
    const request = JSON.parse(init.body as string);
    requests.push(request);
    if (requests.length === 1) writeFailure = true;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 2 } }), { headers: { 'Content-Type': 'application/json' } });
  });
  await assert.rejects(startEngineerRun(options, { config: createEmptyConfig(), bindings: [binding] }), /declared model/);
  await assert.rejects(startEngineerRun(options, { config: createEmptyConfig(),
    bindings: [{ ...approved, provider: { ...approved.provider, baseUrl: 'https://unapproved.invalid/v1' } }] }), /approved inference/);
  assert.equal(mock.mock.callCount(), 0);
  let writeFailure = false;
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (writeFailure && String(to) === path.join(runDir, 'controller.json')) {
      writeFailure = false;
      throw new Error('Fixture state publication failure');
    }
    return rename(from, to);
  });
  await assert.rejects(startEngineerRun(options, { config: createEmptyConfig(), bindings: [approved] }), /publication failure/);
  fault.mock.restore();
  await assert.rejects(resumeEngineerRun(runDir, { config: createEmptyConfig(), bindings: [binding] }), /recorded route/);
  assert.equal(mock.mock.callCount(), 1);
  const result = await resumeEngineerRun(runDir, { config: createEmptyConfig(), bindings: [approved] });
  assert.equal(result.spend.attempts[0].status, 'reserved');
  assert.equal(result.transitions.filter(item => item.from === 'read').length, 1);
  assert.equal(requests.every(item => item.model === 'gemini-4-argon'), true);
  assert.deepEqual(requests.slice(0, 3).map(item => item.reasoning_effort), ['high', 'high', 'medium']);
  assert.deepEqual(requests[0].tools, requests[1].tools);
  assert.deepEqual(requests[0].messages, requests[1].messages);
});

test('a failed stage transition publication replays the outcome without a second provider charge', async t => {
  const { startEngineerRun, resumeEngineerRun, readEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  const runDir = path.join(directory, 'run');
  fs.mkdirSync(outputRoot);
  let readCalls = 0;
  const llmRunner: LlmRunner = async request => {
    if (request.messages[0].content.startsWith('Read the files.')) readCalls++;
    return reply('Ready');
  };
  const environment = { config: createEmptyConfig(), bindings: [binding], llmRunner };
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to) === path.join(runDir, 'controller.json') &&
        JSON.parse(fs.readFileSync(from, 'utf8')).stage === 'rules') throw new Error('Transition rename fault');
    return rename(from, to);
  });
  await assert.rejects(startEngineerRun({ runDir, outputRoot, task: 'Required output: /Memo.txt',
    profile: { kind: 'lab', defaultBinding: binding.alias } }, environment), /Transition rename fault/);
  assert.equal(readEngineerRun(runDir).stage, 'read');
  assert.equal(readEngineerRun(runDir).spend.tokens, 30);
  fault.mock.restore();
  const resumed = await resumeEngineerRun(runDir, environment);
  assert.equal(readCalls, 1);
  assert.equal(resumed.spend.attempts.filter(item => item.stage === 'read').length, 1);
  assert.equal(resumed.transitions.filter(item => item.to === 'rules').length, 1);
});

test('provider failure retains its reservation and drives a partial run to deterministic Hand-in', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(outputRoot);
  const result = await startEngineerRun({ runDir: path.join(directory, 'run'), outputRoot,
    task: 'Required output: /Memo.txt', profile: { kind: 'lab', defaultBinding: binding.alias } }, {
    config: createEmptyConfig(), bindings: [binding],
    llmRunner: async () => { throw new Error('Synthetic provider error'); },
  });
  assert.equal(result.stop, 'stage-failed');
  assert.equal(result.spend.attempts.length, 1);
  assert.equal(result.spend.attempts[0].status, 'unreported');
  assert.ok(result.spend.tokens > 0);
  assert.equal(result.manifest?.status, 'failed');
  assert.ok(result.manifest?.failures.includes('/Memo.txt'));
});

test('Lab explicit stage selection and cancellation preserve a completed file without another provider call', async t => {
  const { startEngineerRun, resumeEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  const runDir = path.join(directory, 'run');
  fs.mkdirSync(outputRoot);
  const alternate = { ...binding, alias: 'draft', modelRef: { ...binding.modelRef, modelId: 'draft-model' } };
  const abort = new AbortController();
  const calls: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const result = await startEngineerRun({ runDir, outputRoot, task: 'Required output: /Memo.txt\nRequired output: /Remaining.txt',
    profile: { kind: 'lab', defaultBinding: binding.alias, stageBindings: { 'safe-draft': alternate.alias } } }, {
    config: createEmptyConfig(), bindings: [binding, alternate], signal: abort.signal,
    llmRunner: async request => {
      calls.push(request.modelId);
      if (!request.messages[0].content.startsWith('Safe draft.')) return reply('Ready');
      if (calls.length === 3) return reply('', [['engineer_draft', { action: 'write', path: '/Memo.txt',
        completion: 'complete', data: Buffer.from(deliverable).toString('base64') }]]);
      abort.abort();
      await pending;
      return reply('', [['engineer_draft', { action: 'write', path: '/Remaining.txt',
        completion: 'complete', data: Buffer.from('Late file').toString('base64') }]]);
    },
  });
  assert.equal(result.stop, 'cancelled');
  assert.deepEqual(calls, ['model', 'model', 'draft-model', 'draft-model']);
  assert.deepEqual(result.files, [{ path: 'Memo.txt', sha256: digest(deliverable) }]);
  assert.ok(result.manifest?.failures.includes('/Remaining.txt'));
  finish();
  const reopened = await resumeEngineerRun(runDir, { config: createEmptyConfig(), bindings: [binding, alternate],
    llmRunner: async () => assert.fail('Cancelled run resumed provider activity') });
  assert.deepEqual(reopened.files, result.files);
  assert.equal(fs.existsSync(path.join(outputRoot, 'Remaining.txt')), false);
  assert.deepEqual(reopened.spend, result.spend);
});

test('Claude marks the stable system and newest message on actual Contest requests', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  const submissionYaml = path.join(directory, 'submission.yaml');
  fs.mkdirSync(outputRoot);
  fs.writeFileSync(submissionYaml, "model_api: 'google-cloud/claude-opus-5-5'\n");
  const claude = { ...binding, modelRef: { ...binding.modelRef, modelId: 'claude-opus-5-5' } };
  const requests: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const request = JSON.parse(init.body as string);
    requests.push(request);
    const first = requests.length === 1;
    return new Response(JSON.stringify({ choices: [{ message: first ? { tool_calls: [
      { id: 'one', type: 'function', function: { name: 'web_search', arguments: '{"query":"forbidden"}' } },
      { id: 'two', type: 'function', function: { name: 'undeclared_mcp', arguments: '{}' } },
      { id: 'three', type: 'function', function: { name: 'engineer_map', arguments: '{}' } },
    ] } : { content: 'Ready' }, finish_reason: first ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 13, cache_write_tokens: 7 }, completion_tokens: 2 },
    }), { headers: { 'Content-Type': 'application/json' } });
  });
  const result = await startEngineerRun({ runDir: path.join(directory, 'run'), outputRoot,
    task: 'Required output: /Memo.txt', limits: { calls: 2 }, profile: {
      kind: 'contest', binding: 'fixture', submissionYaml, approvedEndpoint: binding.provider.baseUrl,
    } }, { config: createEmptyConfig(), bindings: [claude] });
  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(requests[0].messages[0]), JSON.stringify(requests[1].messages[0]));
  assert.equal(JSON.stringify(requests[0].tools), JSON.stringify(requests[1].tools));
  assert.deepEqual(requests[0].messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(requests[0].messages.at(-1).content[0].cache_control, { type: 'ephemeral' });
  const toolResults = requests[1].messages.filter((message: any) => message.role === 'tool');
  assert.match(JSON.stringify(toolResults[0]), /unknown tool|not available/i);
  assert.match(JSON.stringify(toolResults[1]), /unknown tool|not available/i);
  assert.match(JSON.stringify(toolResults[2]), /items/);
  assert.equal(result.spend.attempts[1].usage?.cacheReadTokens, 13);
  assert.equal(result.spend.attempts[1].usage?.cacheWriteTokens, 7);
});

test('unchecked and failed must-pass rules both bypass Improve with distinct reasons', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  fs.mkdirSync(input);
  const source = 'Minimum 20 mm.\n';
  fs.writeFileSync(path.join(input, 'requirements.txt'), source);
  const fileId = digest('requirements.txt').slice(0, 24);
  for (const condition of ['unchecked', 'failed'] as const) {
    const outputRoot = path.join(directory, 'output-' + condition);
    fs.mkdirSync(outputRoot);
    const runDir = path.join(directory, 'run-' + condition);
    const memo = 'Depth: 19 mm\n';
    let factId: string;
    const result = await startEngineerRun({ runDir, outputRoot, root: input, task: 'Required output: /Memo.txt',
      profile: { kind: 'lab', defaultBinding: 'fixture' } }, { config: createEmptyConfig(), bindings: [binding],
      llmRunner: async ({ messages }) => {
        const prefix = messages[0].content;
        const results = messages.filter(message => message.role === 'tool');
        if (prefix.startsWith('Read the files.')) {
          if (results.length === 0) return reply('', [
            ['engineer_governing', { fileId, reason: 'Project brief' }], ['engineer_read', { fileId }],
            ['engineer_fact', { fileId, sha256: digest(source), record: 0, offset: 0,
              locator: { line: 1, startColumn: 1, endColumn: 15 }, quote: 'Minimum 20 mm.', quantity: { value: '20', unit: 'mm' } }],
          ]);
          if (results.length === 3) {
            factId = JSON.parse(results[2].content).id;
            assert.equal(JSON.parse(results[2].content).status, 'verified');
            return reply('', [['engineer_rule', { id: 'depth', requirement: 'Minimum depth is 20 mm.',
              factIds: [factId], classification: 'must-pass', checkMethod: 'recalculate', reason: 'Project brief' }]]);
          }
        }
        if (prefix.startsWith('Safe draft.')) {
          if (!results.length) return reply('', [['engineer_draft', { action: 'write', path: '/Memo.txt',
            completion: 'complete', data: Buffer.from(memo).toString('base64') }]]);
          if (condition === 'failed' && results.length === 1) return reply('', [['engineer_check', { check: {
            id: 'minimum', ruleId: 'depth', kind: 'calculation', operation: 'identity', relation: 'at-least',
            operands: [{ kind: 'file', path: '/Memo.txt', locator: { line: 1 }, unit: 'mm' }],
            target: { kind: 'fact', factId }, tolerance: { value: '0', unit: 'mm' },
          } }]]);
        }
        if (prefix.startsWith('Fresh-eyes check.')) return results.length ? reply('{"findings":[]}')
          : reply('', [['engineer_read', { fileId }], ['engineer_review_output', { path: '/Memo.txt' }]]);
        return reply('Ready');
      },
    });
    const decision = result.transitions.find(item => item.from === 'safe-draft');
    assert.deepEqual([decision?.to, decision?.reason], ['review', condition + '-must-pass']);
    assert.equal(result.spend.attempts.some(item => item.stage === 'improve'), false);
    assert.equal(result.manifest?.rules[0]?.status, condition);
    assert.match(result.manifest?.rules[0]?.revision ?? '', /^[a-f0-9]{64}$/);
    assert.ok(result.manifest?.failures.includes('depth'));
    assert.equal(result.manifest?.outputs[0].sha256, digest(memo));
  }
});

test('unsupported Fix leaves the finding open in the Hand-in manifest and preserves the verified file', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(outputRoot);
  const sourceText = 'Include a clear explanation.\n';
  const memo = 'Depth: 20 mm\n';
  const source = { fileId: digest('source.txt').slice(0, 24), sha256: digest(sourceText), record: 0, offset: 0,
    locator: { line: 1, startColumn: 1, endColumn: sourceText.length }, quote: sourceText.trimEnd() };
  const output = { fileId: 'Memo.txt', sha256: digest(memo), record: 0, offset: 0,
    locator: { line: 1, startColumn: 1, endColumn: memo.length }, quote: memo.trimEnd() };
  const result = await startEngineerRun({ runDir: path.join(directory, 'run'), outputRoot, task: 'Required output: /Memo.txt',
    profile: { kind: 'lab', defaultBinding: binding.alias }, additionalFiles: [{ relativePath: 'source.txt', bytes: Buffer.from(sourceText) }],
  }, { config: createEmptyConfig(), bindings: [binding], llmRunner: async ({ messages }) => {
    const prefix = messages[0].content;
    const hasResults = messages.some(message => message.role === 'tool');
    if (prefix.startsWith('Read the files.') && !hasResults) return reply('', [
      ['engineer_governing', { fileId: source.fileId, reason: 'Project brief' }], ['engineer_read', { fileId: source.fileId }],
    ]);
    if (prefix.startsWith('Safe draft.') && !hasResults) return reply('', [['engineer_draft', { action: 'write',
      path: '/Memo.txt', completion: 'complete', data: Buffer.from(memo).toString('base64') }]]);
    if (prefix.startsWith('Fresh-eyes check.')) {
      if (!hasResults) return reply('', [['engineer_read', { fileId: source.fileId }], ['engineer_review_output', { path: '/Memo.txt' }]]);
      return reply(JSON.stringify({ findings: [{ category: 'other', severity: 'Should fix',
        omittedRequirement: 'Explanatory quality', explanation: 'The explanation lacks context.', sources: [source], outputs: [output] }] }));
    }
    if (prefix.startsWith('Fix.') && !hasResults) return reply('', [['engineer_fix_write', {
      path: '/Memo.txt', text: 'Candidate explanation.\n',
    }]]);
    return reply('Ready');
  } });
  assert.deepEqual(result.transitions.slice(-3).map(({ from, to, reason }) => [from, to, reason]), [
    ['review', 'fix', 'review-findings'], ['fix', 'hand-in', 'findings-open'], ['hand-in', 'done', 'guard-passed'],
  ]);
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.manifest?.review?.openFindings.map(item => item.id), [result.findings[0].id]);
  assert.equal(fs.readFileSync(path.join(outputRoot, 'Memo.txt'), 'utf8'), memo);
  assert.equal(result.manifest?.outputs[0].sha256, digest(memo));
});

test('Lab profile enables vision for GLM models and uses 8192 vision output cap', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const { PNG } = await import('pngjs');
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(input);
  fs.mkdirSync(outputRoot);
  const raster = new PNG({ width: 32, height: 32 });
  fs.writeFileSync(path.join(input, 'Sheet.png'), PNG.sync.write(raster));
  const glmBinding: ResolvedModelBinding = {
    alias: 'glm',
    modelRef: { key: 'glm::z-ai/glm-5.3-flash', modelId: 'z-ai/glm-5.3-flash', providerId: 'glm', providerName: 'GLM' },
    provider: { id: 'glm', name: 'GLM', kind: 'custom',
      baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: 'do-not-persist', selectedModels: ['z-ai/glm-5.3-flash'] },
  };
  let cropId = '';
  let visionMaxTokens: number | undefined;
  let inspectCapability = '';
  const result = await startEngineerRun({
    runDir: path.join(directory, 'run'), outputRoot, root: input,
    task: 'Required output: /Memo.txt', configuration: 'A2',
    profile: { kind: 'lab', defaultBinding: 'glm' },
  }, {
    config: createEmptyConfig(), bindings: [glmBinding],
    llmRunner: async request => {
      const userAttachments = request.messages.at(-1)?.attachments;
      if (userAttachments?.length) {
        visionMaxTokens = request.maxOutputTokens;
        return {
          text: JSON.stringify({ observations: [{ text: '460 mm', value: '460', units: 'mm', box: [1, 1, 10, 10] }] }),
          thinking: '', stopReason: 'end_turn', toolCalls: [], usage: reported,
        };
      }
      const prefix = request.messages[0].content;
      const toolMsgs = request.messages.filter(m => m.role === 'tool');
      if (prefix.startsWith('Read the files.')) {
        if (toolMsgs.length === 0) {
          const map = JSON.parse(/(\{"version":1,.*\})/s.exec(prefix)![1]);
          return reply('', [['engineer_render', { fileId: map.files[0].id }]]);
        }
        if (toolMsgs.length === 1) {
          cropId = JSON.parse(toolMsgs[0].content).cropId;
          return reply('', [['engineer_inspect', { cropId, question: 'Read dimension' }]]);
        }
        if (toolMsgs.length === 2) {
          inspectCapability = JSON.parse(toolMsgs[1].content).capability;
        }
      }
      if (prefix.startsWith('Solve.') || prefix.startsWith('Complete the deliverables.')) {
        if (toolMsgs.length === 0) {
          return reply('', [['engineer_write_output', { path: '/Memo.txt', text: 'OK\n' }]]);
        }
      }
      return reply('Ready');
    },
  });
  assert.equal(inspectCapability, 'accepted');
  assert.equal(visionMaxTokens, 8192);
  assert.equal(result.manifest?.status, 'passed');
});

test('vision image attachment does not overestimate base64 bytes as tens of thousands of input tokens', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const { PNG } = await import('pngjs');
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(input);
  fs.mkdirSync(outputRoot);
  const raster = new PNG({ width: 768, height: 768 });
  let seed = 0x12345678;
  for (let i = 0; i < raster.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    raster.data[i] = seed & 0xff;
    raster.data[i + 1] = (seed >>> 8) & 0xff;
    raster.data[i + 2] = (seed >>> 16) & 0xff;
    raster.data[i + 3] = 255;
  }
  const pngBytes = PNG.sync.write(raster);
  assert.ok(pngBytes.length > 400_000, `expected >400KB PNG, got ${pngBytes.length}`);
  fs.writeFileSync(path.join(input, 'Noisy.png'), pngBytes);

  const glmBinding: ResolvedModelBinding = {
    alias: 'glm',
    modelRef: { key: 'glm::z-ai/glm-5.3-flash', modelId: 'z-ai/glm-5.3-flash', providerId: 'glm', providerName: 'GLM' },
    provider: { id: 'glm', name: 'GLM', kind: 'custom',
      baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: 'do-not-persist', selectedModels: ['z-ai/glm-5.3-flash'] },
  };
  let inspectCapability = '';
  const result = await startEngineerRun({
    runDir: path.join(directory, 'run'), outputRoot, root: input,
    task: 'Required output: /Memo.txt', configuration: 'A2',
    limits: { tokens: 50_000 },
    profile: { kind: 'lab', defaultBinding: 'glm' },
  }, {
    config: createEmptyConfig(), bindings: [glmBinding],
    llmRunner: async request => {
      const userAttachments = request.messages.at(-1)?.attachments;
      if (userAttachments?.length) {
        return {
          text: JSON.stringify({ observations: [{ text: '460 mm', value: '460', units: 'mm', box: [1, 1, 10, 10] }] }),
          thinking: '', stopReason: 'end_turn', toolCalls: [], usage: reported,
        };
      }
      const prefix = request.messages[0].content;
      const toolMsgs = request.messages.filter(m => m.role === 'tool');
      if (prefix.startsWith('Read the files.')) {
        if (toolMsgs.length === 0) {
          const map = JSON.parse(/(\{"version":1,.*\})/s.exec(prefix)![1]);
          return reply('', [['engineer_render', { fileId: map.files[0].id, box: [0, 0, 768, 768], scale: 1 }]]);
        }
        if (toolMsgs.length === 1) {
          const cropId = JSON.parse(toolMsgs[0].content).cropId;
          return reply('', [['engineer_inspect', { cropId, question: 'Read dimension' }]]);
        }
        if (toolMsgs.length === 2) {
          inspectCapability = JSON.parse(toolMsgs[1].content).capability;
        }
      }
      if (prefix.startsWith('Solve.') || prefix.startsWith('Complete the deliverables.')) {
        if (toolMsgs.length === 0) {
          return reply('', [['engineer_write_output', { path: '/Memo.txt', text: 'OK\n' }]]);
        }
      }
      return reply('Ready');
    },
  });
  assert.equal(inspectCapability, 'accepted');
  assert.ok(result.spend.attempts.every(item => item.input < 6000),
    `expected all attempts <6000 reserved input tokens, got ${JSON.stringify(result.spend.attempts.map(a => a.input))}`);
  assert.equal(result.manifest?.status, 'passed');
});

test('A4 skips review with zero calls when safe-draft produces no deliverables', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(outputRoot);
  let reviewCalls = 0;
  const result = await startEngineerRun({
    runDir: path.join(directory, 'run'), outputRoot,
    task: 'Required output: /Memo.txt', configuration: 'A4',
    profile: { kind: 'lab', defaultBinding: binding.alias },
  }, {
    config: createEmptyConfig(), bindings: [binding],
    llmRunner: async ({ messages }) => {
      if (messages[0].content.startsWith('Fresh-eyes check.')) {
        reviewCalls++;
      }
      return reply('Ready');
    },
  });
  assert.equal(reviewCalls, 0);
  const reviewTransition = result.transitions.find(item => item.from === 'review');
  assert.deepEqual([reviewTransition?.to, reviewTransition?.reason], ['hand-in', 'no-deliverables']);
  assert.equal(result.manifest?.status, 'failed');
});

test('gpt-6.1-terra A1 uses solveEffort xhigh on solve and visionEffort low on vision inspect', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const { PNG } = await import('pngjs');
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(input);
  fs.mkdirSync(outputRoot);
  fs.writeFileSync(path.join(input, 'Sheet.png'), PNG.sync.write(new PNG({ width: 32, height: 32 })));

  const terraBinding: ResolvedModelBinding = {
    alias: 'terra',
    modelRef: { key: 'terra::gpt-6.1-terra', modelId: 'gpt-6.1-terra', providerId: 'terra', providerName: 'Terra' },
    provider: { id: 'terra', name: 'Terra', kind: 'custom',
      baseUrl: 'https://fixture.invalid/v1', apiKey: 'do-not-persist', selectedModels: ['gpt-6.1-terra'] },
  };
  const requests: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const req = JSON.parse(init.body as string);
    requests.push(req);
    const lastUser = req.messages.at(-1);
    const isVision = Array.isArray(lastUser?.content) && lastUser.content.some((p: any) => p.type === 'image_url');
    if (isVision) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ observations: [{ text: '460 mm', value: '460', units: 'mm', box: [1, 1, 10, 10] }] }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    const toolMsgs = req.messages.filter((m: any) => m.role === 'tool');
    if (toolMsgs.length === 0) {
      const map = JSON.parse(/(\{"version":1,.*\})/s.exec(req.messages[0].content)![1]);
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'engineer_render', arguments: JSON.stringify({ fileId: map.files[0].id }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (toolMsgs.length === 1) {
      const cropId = JSON.parse(toolMsgs[0].content).cropId;
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'i1', type: 'function', function: { name: 'engineer_inspect', arguments: JSON.stringify({ cropId, question: 'Read dim' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 25, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (toolMsgs.length === 2) {
      assert.equal(JSON.parse(toolMsgs[1].content).capability, 'accepted');
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'w1', type: 'function', function: { name: 'engineer_write_output', arguments: JSON.stringify({ path: '/Memo.txt', text: 'OK\n' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 30, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 35, completion_tokens: 2 },
    }), { headers: { 'Content-Type': 'application/json' } });
  });

  const result = await startEngineerRun({
    runDir: path.join(directory, 'run'), outputRoot, root: input,
    task: 'Required output: /Memo.txt', configuration: 'A1',
    solveEffort: 'xhigh', visionEffort: 'low',
    profile: { kind: 'lab', defaultBinding: 'terra' },
  } as any, { config: createEmptyConfig(), bindings: [terraBinding] });

  assert.equal(result.manifest?.status, 'passed');
  const visionReqs = requests.filter(r => Array.isArray(r.messages.at(-1)?.content));
  const solveReqs = requests.filter(r => !Array.isArray(r.messages.at(-1)?.content));
  assert.equal(visionReqs.length, 1);
  assert.equal(visionReqs[0].reasoning_effort, 'low');
  assert.ok(solveReqs.length >= 2);
  assert.ok(solveReqs.every(r => r.reasoning_effort === 'xhigh'));
});

test('HTTP 429 triggers vision retry with backoff and refunds 429 reservations from budget and calls limit', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const { PNG } = await import('pngjs');
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(input);
  fs.mkdirSync(outputRoot);
  fs.writeFileSync(path.join(input, 'Sheet.png'), PNG.sync.write(new PNG({ width: 32, height: 32 })));

  const terraBinding: ResolvedModelBinding = {
    alias: 'terra',
    modelRef: { key: 'terra::gpt-6.1-terra', modelId: 'gpt-6.1-terra', providerId: 'terra', providerName: 'Terra' },
    provider: { id: 'terra', name: 'Terra', kind: 'custom',
      baseUrl: 'https://fixture.invalid/v1', apiKey: 'do-not-persist', selectedModels: ['gpt-6.1-terra'] },
  };
  let visionCalls = 0;
  let solveStep = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const req = JSON.parse(init.body as string);
    const lastUser = req.messages.at(-1);
    const isVision = Array.isArray(lastUser?.content) && lastUser.content.some((p: any) => p.type === 'image_url');
    if (isVision) {
      visionCalls += 1;
      if (visionCalls <= 2) {
        return new Response(JSON.stringify({ error: { message: 'Upstream rate limit exceeded, please retry later' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
        });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ observations: [{ text: '460 mm', value: '460', units: 'mm', box: [1, 1, 10, 10] }] }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    solveStep += 1;
    const toolMsgs = req.messages.filter((m: any) => m.role === 'tool');
    if (toolMsgs.length === 0) {
      const map = JSON.parse(/(\{"version":1,.*\})/s.exec(req.messages[0].content)![1]);
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'engineer_render', arguments: JSON.stringify({ fileId: map.files[0].id }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (toolMsgs.length === 1) {
      const renderOut = JSON.parse(toolMsgs[0].content);
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'i1', type: 'function', function: { name: 'engineer_inspect', arguments: JSON.stringify({ cropId: renderOut.cropId, question: 'Read' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 25, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (toolMsgs.length === 2) {
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'w1', type: 'function', function: { name: 'engineer_write_output', arguments: JSON.stringify({ path: '/Memo.txt', text: 'Reviewed 460 mm.\n' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 30, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 35, completion_tokens: 2 },
    }), { headers: { 'Content-Type': 'application/json' } });
  });

  // limits.calls = 5 covers the 4 solve calls + 1 successful vision call;
  // only passes if the 2 HTTP 429 retries do not count against limits.calls or keep phantom token reservations.
  const result = await startEngineerRun({
    runDir: path.join(directory, 'run'), outputRoot, root: input,
    task: 'Required output: /Memo.txt', configuration: 'A1',
    solveEffort: 'xhigh', visionEffort: 'low',
    limits: { calls: 5, tokens: 20000 },
    profile: { kind: 'lab', defaultBinding: 'terra' },
  } as any, { config: createEmptyConfig(), bindings: [terraBinding] });

  assert.equal(visionCalls, 3);
  assert.equal(result.manifest?.status, 'passed');
  const refunded = result.spend.attempts.filter(a => a.status === 'unreported' && a.tokens === 0 && a.usd === 0);
  assert.equal(refunded.length, 2);
});

test('engineer_inspect with exhausted HTTP 429 notifies error telemetry and refunds all 429 reservations', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const { PNG } = await import('pngjs');
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(input);
  fs.mkdirSync(outputRoot);
  fs.writeFileSync(path.join(input, 'Sheet.png'), PNG.sync.write(new PNG({ width: 32, height: 32 })));

  const terraBinding: ResolvedModelBinding = {
    alias: 'terra',
    modelRef: { key: 'terra::gpt-6.1-terra', modelId: 'gpt-6.1-terra', providerId: 'terra', providerName: 'Terra' },
    provider: { id: 'terra', name: 'Terra', kind: 'custom',
      baseUrl: 'https://fixture.invalid/v1', apiKey: 'do-not-persist', selectedModels: ['gpt-6.1-terra'] },
  };
  let visionCalls = 0;
  const toolErrors: Array<{ tool: string; output: string }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const req = JSON.parse(init.body as string);
    const lastUser = req.messages.at(-1);
    const isVision = Array.isArray(lastUser?.content) && lastUser.content.some((p: any) => p.type === 'image_url');
    if (isVision) {
      visionCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'Upstream rate limit exceeded, please retry later' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
      });
    }
    const toolMsgs = req.messages.filter((m: any) => m.role === 'tool');
    if (toolMsgs.length === 0) {
      const map = JSON.parse(/(\{"version":1,.*\})/s.exec(req.messages[0].content)![1]);
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'engineer_render', arguments: JSON.stringify({ fileId: map.files[0].id }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (toolMsgs.length === 1) {
      const renderOut = JSON.parse(toolMsgs[0].content);
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'i1', type: 'function', function: { name: 'engineer_inspect', arguments: JSON.stringify({ cropId: renderOut.cropId, question: 'Read' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 25, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (toolMsgs.length === 2) {
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'w1', type: 'function', function: { name: 'engineer_write_output', arguments: JSON.stringify({ path: '/Memo.txt', text: 'Fallback.\n' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 30, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 35, completion_tokens: 2 },
    }), { headers: { 'Content-Type': 'application/json' } });
  });

  const result = await startEngineerRun({
    runDir: path.join(directory, 'run'), outputRoot, root: input,
    task: 'Required output: /Memo.txt', configuration: 'A1',
    solveEffort: 'xhigh', visionEffort: 'low',
    limits: { calls: 10, tokens: 20000 },
    profile: { kind: 'lab', defaultBinding: 'terra' },
  } as any, {
    config: createEmptyConfig(),
    bindings: [terraBinding],
    onToolError: (_stage, tool, output) => toolErrors.push({ tool, output }),
  });

  assert.equal(visionCalls, 5);
  assert.equal(result.manifest?.status, 'passed');
  const refunded = result.spend.attempts.filter(a => a.status === 'unreported' && a.tokens === 0 && a.usd === 0);
  assert.equal(refunded.length, 5);
  assert.ok(result.spend.tokens < 1000, `Expected refunded 429 tokens, got ${result.spend.tokens}`);
  assert.ok(toolErrors.some(e => e.tool === 'engineer_inspect' && /rejected/.test(e.output) && /rate limit/i.test(e.output)));
});

test('configured maxRetries (500) and maxRetryWaitMs (15000) apply to stage and vision calls and report via onModelError', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const { PNG } = await import('pngjs');
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(input);
  fs.mkdirSync(outputRoot);
  fs.writeFileSync(path.join(input, 'Sheet.png'), PNG.sync.write(new PNG({ width: 32, height: 32 })));

  const terraBinding: ResolvedModelBinding = {
    alias: 'terra',
    modelRef: { key: 'terra::gpt-6.1-terra', modelId: 'gpt-6.1-terra', providerId: 'terra', providerName: 'Terra' },
    provider: { id: 'terra', name: 'Terra', kind: 'custom',
      baseUrl: 'https://fixture.invalid/v1', apiKey: 'do-not-persist', selectedModels: ['gpt-6.1-terra'] },
  };
  let stageCalls = 0;
  let visionCalls = 0;
  const modelErrors: Array<any> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const req = JSON.parse(init.body as string);
    const lastUser = req.messages.at(-1);
    const isVision = Array.isArray(lastUser?.content) && lastUser.content.some((p: any) => p.type === 'image_url');
    if (isVision) {
      visionCalls += 1;
      if (visionCalls <= 6) {
        return new Response(JSON.stringify({ error: { message: 'Upstream rate limit exceeded' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
        });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ observations: [{ text: '460 mm', value: '460', units: 'mm', box: [1, 1, 10, 10] }] }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    stageCalls += 1;
    if (stageCalls <= 6) {
      return new Response(JSON.stringify({ error: { message: 'Upstream 503 overloaded' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
      });
    }
    const toolMsgs = req.messages.filter((m: any) => m.role === 'tool');
    if (toolMsgs.length === 0) {
      const map = JSON.parse(/(\{"version":1,.*\})/s.exec(req.messages[0].content)![1]);
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'engineer_render', arguments: JSON.stringify({ fileId: map.files[0].id }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (toolMsgs.length === 1) {
      const renderOut = JSON.parse(toolMsgs[0].content);
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'i1', type: 'function', function: { name: 'engineer_inspect', arguments: JSON.stringify({ cropId: renderOut.cropId, question: 'Read' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 25, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (toolMsgs.length === 2) {
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'w1', type: 'function', function: { name: 'engineer_write_output', arguments: JSON.stringify({ path: '/Memo.txt', text: 'Verified 460 mm.\n' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 30, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 35, completion_tokens: 2 },
    }), { headers: { 'Content-Type': 'application/json' } });
  });

  const result = await startEngineerRun({
    runDir: path.join(directory, 'run'), outputRoot, root: input,
    task: 'Required output: /Memo.txt', configuration: 'A1',
    solveEffort: 'xhigh', visionEffort: 'low',
    maxRetries: 500, retryBaseDelayMs: 1500, maxRetryWaitMs: 15_000,
    limits: { calls: 10, tokens: 30000 },
    profile: { kind: 'lab', defaultBinding: 'terra' },
  } as any, {
    config: createEmptyConfig(),
    bindings: [terraBinding],
    onModelError: (info: any) => modelErrors.push(info),
  });

  assert.equal(result.manifest?.status, 'passed');
  assert.ok(stageCalls >= 10, `Expected stage calls to retry 6 times + 4 turns, got ${stageCalls}`);
  assert.equal(visionCalls, 7);
  assert.equal(modelErrors.filter(e => e.kind === 'stage' && e.maxRetries === 500 && /503/.test(e.error)).length, 6);
  assert.equal(modelErrors.filter(e => e.kind === 'vision' && e.maxRetries === 500 && /rate limit/i.test(e.error)).length, 6);
  const refunded = result.spend.attempts.filter(a => a.status === 'unreported' && a.tokens === 0 && a.usd === 0);
  assert.equal(refunded.length, 12);
  assert.ok(result.spend.tokens < 1000, `Expected refunded 429/503 tokens, got ${result.spend.tokens}`);
});

test('retry backoff gap is strictly capped at maxRetryWaitMs (15000 ms) even with large Retry-After or high attempt count', async t => {
  const { streamChatCompletion } = await import('../src/core/llm.js');
  const terraProvider = {
    id: 'terra', name: 'Terra', kind: 'custom' as const,
    baseUrl: 'https://fixture.invalid/v1', apiKey: 'do-not-persist', selectedModels: ['gpt-6.1-terra'],
  };

  let mode: 'retryAfter' | 'baseDelay' = 'retryAfter';
  t.mock.method(globalThis, 'fetch', async () => {
    if (mode === 'retryAfter') {
      return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '120' },
      });
    }
    return new Response(JSON.stringify({ error: { message: 'Service unavailable' } }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  const waits1: number[] = [];
  const c1 = new AbortController();
  await assert.rejects(streamChatCompletion({
    provider: terraProvider,
    modelId: 'gpt-6.1-terra',
    messages: [{ role: 'user', content: 'hi' }],
    maxRetries: 500,
    retryBaseDelayMs: 1500,
    maxRetryWaitMs: 15_000,
    signal: c1.signal,
    onRetry: info => { waits1.push(info.waitMs); c1.abort(); },
  }));
  assert.deepEqual(waits1, [15_000]);

  mode = 'baseDelay';
  const waits2: number[] = [];
  const c2 = new AbortController();
  await assert.rejects(streamChatCompletion({
    provider: terraProvider,
    modelId: 'gpt-6.1-terra',
    messages: [{ role: 'user', content: 'hi' }],
    maxRetries: 500,
    retryBaseDelayMs: 20_000,
    maxRetryWaitMs: 15_000,
    signal: c2.signal,
    onRetry: info => { waits2.push(info.waitMs); c2.abort(); },
  }));
  assert.deepEqual(waits2, [15_000]);
});
