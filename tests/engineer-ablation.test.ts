import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createEmptyConfig } from '../src/core/config.js';
import type { LlmRunner } from '../src/core/agent.js';
import type { ResolvedModelBinding } from '../src/core/orchestrator/configGate.js';
import { digest, workspace } from './fixtures/engineer-reader.js';

const binding: ResolvedModelBinding = {
  alias: 'fixture', modelRef: { key: 'fixture::model', modelId: 'model', providerId: 'fixture', providerName: 'Fixture' },
  provider: { id: 'fixture', name: 'Fixture', kind: 'custom', baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'fixture-key', selectedModels: ['model'] },
};

test('controller runs cumulative A1–A4 through the real guard and excludes disabled provider calls and tools', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const fixtures = [
    ['A1', ['setup', 'solve', 'hand-in'], ['solve', 'solve']],
    ['A2', ['setup', 'read', 'rules', 'solve', 'hand-in'], ['read', 'rules', 'solve', 'solve']],
    ['A3', ['setup', 'read', 'rules', 'safe-draft', 'improve', 'hand-in'], ['read', 'rules', 'safe-draft', 'safe-draft', 'improve']],
    ['A4', ['setup', 'read', 'rules', 'safe-draft', 'improve', 'review', 'hand-in'],
      ['read', 'rules', 'safe-draft', 'safe-draft', 'improve', 'review', 'review', 'review', 'review']],
  ] as const;
  for (const [configuration, transitions, calls] of fixtures) {
    const directory = workspace(t);
    const outputRoot = path.join(directory, 'output');
    const runDir = path.join(directory, 'run');
    fs.mkdirSync(outputRoot);
    const observed: string[] = [];
    const bytes = 'Verified memo\n';
    const llmRunner: LlmRunner = async request => {
      const [prompt] = request.messages;
      const stage = prompt.content.startsWith('Complete the deliverables.') ? 'solve'
        : prompt.content.startsWith('Read the files.') ? 'read'
        : prompt.content.startsWith('Review the file map,') ? 'rules'
        : prompt.content.startsWith('Safe draft.') ? 'safe-draft'
        : prompt.content.startsWith('Improve.') ? 'improve'
        : prompt.content.startsWith('Fresh-eyes check.') ? 'review' : 'unexpected';
      observed.push(stage);
      assert.equal(request.modelId, 'model');
      const tools = request.tools.map(tool => tool.name);
      if (stage === 'solve') {
        assert.ok(tools.includes('engineer_write_output'));
        for (const hidden of ['engineer_draft', 'engineer_fact', 'engineer_rule', 'engineer_check'])
          assert.ok(!tools.includes(hidden));
      }
      const data = Buffer.from(bytes).toString('base64');
      const file = { path: '/Memo.txt', data };
      const call = stage === 'solve' ? ['engineer_write_output', file] as const
        : stage === 'safe-draft' ? ['engineer_draft', { ...file, action: 'write', completion: 'complete' }] as const
        : stage === 'review' ? ['engineer_review_output', { path: '/Memo.txt' }] as const : undefined;
      const send = call && !request.messages.some(message => message.role === 'tool');
      return { text: stage === 'review' ? '{"findings":[]}' : 'Ready', thinking: '',
        usage: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, isEstimated: false },
        stopReason: send ? 'tool_use' : 'end_turn', toolCalls: send ? [{
          id: 'tool', name: call[0], arguments: call[1], rawArguments: JSON.stringify(call[1]),
        }] : [] };
    };
    const result = await startEngineerRun({ outputRoot, runDir, task: 'Required output: /Memo.txt',
      profile: { kind: 'lab', defaultBinding: 'fixture' }, configuration, targetMs: 100_000 },
    { config: createEmptyConfig(), bindings: [binding], llmRunner, now: () => 0 });
    assert.deepEqual(result.transitions.map(step => step.from), transitions, configuration);
    assert.deepEqual(observed, calls, configuration);
    assert.equal(result.configuration, configuration);
    assert.equal(result.schedule.deadline, 100_000);
    assert.equal(result.manifest?.status, 'passed');
    assert.equal(result.files[0].sha256, digest(bytes));
    assert.equal(fs.existsSync(path.join(runDir, 'evidence', 'draft', 'state.json')), configuration >= 'A3');
  }
});

test('A5 evaluates only admitted ambiguities, retains a passing baseline on a tie, and promotes checked bytes when missing', async t => {
  for (const scenario of ['tie', 'missing-output', 'ordinary', 'denied'] as const) {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const directory = workspace(t);
  const outputRoot = path.join(directory, 'output');
  fs.mkdirSync(outputRoot);
  const inputRoot = path.join(directory, 'input');
  fs.mkdirSync(inputRoot);
  const quote = 'Either layout may be used.\n';
  fs.writeFileSync(path.join(inputRoot, 'brief.txt'), quote);
  const baseline = 'Baseline memo\n';
  let factId = '';
  let alternativeCalls = 0;
  const llmRunner: LlmRunner = async request => {
    const prompt = request.messages[0].content;
    const tools = request.messages.filter(message => message.role === 'tool');
    let call: [string, Record<string, unknown>] | undefined;
    let answer = 'Ready';
    if (prompt.startsWith('Read the files.')) {
      const map = JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2));
      const fileId = map.files[0].id;
      if (!tools.length) call = ['engineer_read', { fileId }];
      else if (tools.length === 1) {
        const item = JSON.parse(tools[0].content).items[0];
        call = ['engineer_fact', { fileId, sha256: digest(quote), locator: item.locator, record: item.record, offset: item.offset, quote: item.text }];
      } else if (tools.length === 2) {
        factId = JSON.parse(tools[1].content).id;
        call = ['engineer_rule', { id: 'layout', requirement: 'Consider both layouts', classification: 'nice-to-have',
          factIds: [factId], reason: 'Source permits both', checkMethod: 'read-through',
          ...(scenario === 'ordinary' ? {} : { alternatives: { interpretations: ['Choose layout A', 'Choose layout B'],
            reason: 'No selection criterion in source', factIds: [factId] } }) }];
      }
    } else if (prompt.startsWith('Safe draft.') && !tools.length && scenario !== 'missing-output') call = ['engineer_draft', { action: 'write', completion: 'complete',
      path: '/Memo.txt', data: Buffer.from(baseline).toString('base64') }];
    else if (prompt.startsWith('Fresh-eyes check.')) {
      if (!tools.length && scenario !== 'missing-output') call = ['engineer_review_output', { path: '/Memo.txt' }];
      else answer = '{"findings":[]}';
    } else if (prompt.startsWith('Try alternatives.')) {
      assert.equal(request.modelId, 'model');
      if (scenario === 'missing-output') assert.equal(fs.existsSync(path.join(outputRoot, 'Memo.txt')), false);
      else assert.equal(fs.readFileSync(path.join(outputRoot, 'Memo.txt'), 'utf8'), baseline);
      if (!tools.length) {
        alternativeCalls++;
        call = ['engineer_write_output', { path: '/Memo.txt', data: Buffer.from('Alternative ' + alternativeCalls + '\n').toString('base64') }];
      }
    }
    return { text: answer, thinking: '', usage: { inputTokens: 15, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, isEstimated: false },
      stopReason: call ? 'tool_use' : 'end_turn', toolCalls: call ? [{ id: 'tool', name: call[0],
        arguments: call[1], rawArguments: JSON.stringify(call[1]) }] : [] };
  };
  const runDir = path.join(directory, 'run');
  const result = await startEngineerRun({ root: inputRoot, outputRoot, runDir, task: 'Required output: /Memo.txt',
    profile: { kind: 'lab', defaultBinding: 'fixture' }, configuration: 'A5', targetMs: 100_000,
    limits: scenario === 'denied' ? { calls: 13 } : undefined },
    { config: createEmptyConfig(), bindings: [binding], llmRunner, now: () => 0 });
  const expectsAlternatives = scenario === 'tie' || scenario === 'missing-output';
  assert.equal(alternativeCalls, expectsAlternatives ? 2 : 0, scenario);
  assert.equal(result.manifest?.status, 'passed');
  assert.equal(result.files[0].sha256, digest(scenario === 'missing-output' ? 'Alternative 1\n' : baseline), scenario);
  assert.equal(result.alternatives?.selected, expectsAlternatives ? scenario === 'missing-output' ? 'candidate-1' : 'baseline' : undefined);
  assert.equal(result.alternatives?.candidates.length, expectsAlternatives ? 2 : undefined);
  assert.equal(result.spend.attempts.filter(item => item.stage === 'alternatives').length, expectsAlternatives ? 4 : 0);
  }
});
