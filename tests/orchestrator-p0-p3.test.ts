import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeRepoPath, isExcludedDiffArtifact, inspectWorkspaceVcs } from '../src/core/orchestrator/workspaceGuard.js';
import { createRunDirectory } from '../src/core/orchestrator/stateStore.js';
import { validateOrchestratorDecision } from '../src/core/orchestrator/schema.js';
import { validateOrchestratorPlanPayload } from '../src/core/orchestrator/schema.js';
import { loadRunState, saveRunState } from '../src/core/orchestrator/stateStore.js';
import { createEmptyConfig, setOrchestratorModelBindings, setPlanModelBindings, upsertProviderConfig, type OrthogonalisConfig } from '../src/core/config.js';
import { runAgentEngine, resumeAgentRun, buildFinalRunReport } from '../src/core/orchestrator/engine.js';
import type { LlmRunner } from '../src/core/agent.js';
import { needsDependencyResearch, planningComplexity } from '../src/core/orchestrator/autoclassify.js';
import { collectWorkspaceEnv } from '../src/core/orchestrator/workspaceSnapshot.js';
import { compactRoleMessages, estimateLlmMessageListTokens } from '../src/core/compaction.js';
import { finalizeToolOutput } from '../src/core/tools/output.js';
import { captureBaselineHashes, freezeContractHashes, verifyBaselineHashes, containsUnimplementedStub } from '../src/core/orchestrator/workspaceGuard.js';
import { runStructuredJsonRole } from '../src/core/orchestrator/roleRunner.js';
import { resolveModelAlias } from '../src/core/orchestrator/configGate.js';
import { ToolRegistry } from '../src/core/tools/registry.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import { resolveToolPath } from '../src/core/tools/paths.js';
import { classifyVerifierTier } from '../src/core/orchestrator/autoclassify.js';
import { evaluateCircuitBreaker, hashErrorSignature } from '../src/core/orchestrator/circuitBreaker.js';
import { classifyOrchestratorFollowUp } from '../src/core/orchestrator/sessionSync.js';
import type { AgentRunState, PhaseAttemptRecord } from '../src/core/orchestrator/schema.js';

test('zero-diff attempts never qualify as trivial tested mutations', () => {
  const result = classifyVerifierTier({
    mode: 'orchestrator', verifierModelConfigured: true, sizingTier: 'small',
    isPhaseZero: false, isIntegrationPass: false, retryCount: 0,
    changedFiles: [], changedLines: 0, diffText: '', lockedContractPaths: [], deterministicPassed: true,
  });
  assert.notEqual(result.tier, 'skipped');
});

test('owner blocking requires a concrete question and missing inputs', () => {
  assert.equal(validateOrchestratorDecision({ nextAction: 'block_needs_user' }).ok, false);
  assert.equal(validateOrchestratorDecision({ nextAction: 'block_needs_user',
    userQuestion: 'Where is the API contract?', missingInputs: ['API contract'] }).ok, true);
});

test('Windows and WSL representations produce the same repository-relative lock key', () => {
  assert.equal(normalizeRepoPath('A:\\orthotest\\chronosq\\scheduler.py', 'A:\\orthotest'), 'chronosq/scheduler.py');
  assert.equal(normalizeRepoPath('/mnt/a/orthotest/chronosq/scheduler.py', 'A:\\orthotest'), 'chronosq/scheduler.py');
});

test('tool paths resolve Windows/WSL aliases inside the actual workspace', () => {
  const root = process.platform === 'win32' ? 'A:\\orthotest' : '/mnt/a/orthotest';
  assert.equal(resolveToolPath('/mnt/a/orthotest/chronosq/scheduler.py', root), path.resolve(root, 'chronosq/scheduler.py'));
  assert.equal(resolveToolPath('A:\\orthotest\\chronosq\\scheduler.py', root), path.resolve(root, 'chronosq/scheduler.py'));
});

test('all default build/cache artifacts are ignored, including nested Python bytecode', () => {
  for (const p of ['pkg/__pycache__/x.pyc', 'build/output.py', 'dist/app.js', '.pytest_cache/v/cache',
    'pkg/foo.egg-info/PKG-INFO', 'pkg/x.pyc', '.venv/lib/a.py', 'node_modules/x/index.js']) {
    assert.equal(isExcludedDiffArtifact(p), true, p);
  }
});

test('non-Git preflight creates SHA-256 provenance without initializing Git', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-provenance-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ws, 'tests'));
  fs.writeFileSync(path.join(ws, 'tests/test_old.py'), 'def test_old(): pass\n');
  const dir = createRunDirectory(ws, 'provenance_test');
  await inspectWorkspaceVcs(ws, dir, { forceSnapshotFallback: true });
  assert.equal(fs.existsSync(path.join(ws, '.git')), false);
  const hashes = JSON.parse(fs.readFileSync(path.join(dir, 'baseline_hashes.json'), 'utf8'));
  assert.match(hashes.files['tests/test_old.py'], /^[a-f0-9]{64}$/);
});

test('consecutive identical prerequisites trip even if the coder changes its diff', () => {
  const signature = hashErrorSignature('git status (exit 128)\nfatal: not a git repository');
  const prior = { attempt: 1, diff_sha256: 'old', error_signature_sha256: signature,
    verifier_verdict: 'CODER_ESCALATED' } as PhaseAttemptRecord;
  const result = evaluateCircuitBreaker({
    breaker: { max_total_steps: 120, current_steps: 3, max_replan_cycles: 3,
      current_replan_cycles: 0, tripped: false, trip_reason: null },
    attemptHistory: [prior], diffSha256: 'new', errorSignatureSha256: signature,
  });
  assert.equal(result.tripped, true);
  assert.equal(result.reason, 'repeated_failure_signature');
});

test('all ordinary replies to a blocked session resume its original goal', () => {
  const run = { run_id: 'blocked_original', fsm_state: 'BLOCKED_NEEDS_USER' } as AgentRunState;
  const input = 'Continue. Fix any problems blocking it';
  assert.deepEqual(classifyOrchestratorFollowUp({ input, latestRun: run }), {
    kind: 'resume_run', runId: run.run_id, userReply: input,
  });
  assert.equal(classifyOrchestratorFollowUp({ input: '/new Another goal', latestRun: run }).kind,
    'new_continuation_run');
});

function makeConfiguredConfig(): OrthogonalisConfig {
  let cfg = createEmptyConfig();
  cfg = upsertProviderConfig(cfg, {
    id: 'mock',
    kind: 'openai',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    selectedModels: [
      'orch-opus',
      'review-opus',
      'exp-flash',
      'res-haiku',
      'coder-sonnet',
      'ver-med',
      'ver-high',
    ],
  });
  cfg = setOrchestratorModelBindings(cfg, {
    orchestrator: 'mock::orch-opus',
    plan_reviewer: 'mock::review-opus',
    explorer: 'mock::exp-flash',
    researcher: 'mock::res-haiku',
    coder: 'mock::coder-sonnet',
    verifier_medium: 'mock::ver-med',
    verifier_high: 'mock::ver-high',
  });
  cfg = setPlanModelBindings(cfg, {
    planner: 'mock::orch-opus',
    executor: 'mock::coder-sonnet',
    explorer: 'mock::exp-flash',
    verifier: 'mock::ver-med',
  });
  return cfg;
}

const result = (text = '', toolCalls: any[] = []) => ({ text, toolCalls, thinking: '', stopReason: 'end_turn' as const,
  usage: { inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0, outputTokens: 4, reasoningTokens: 0, isEstimated: false } });
const phasePlan = (kind = 'mutation', checks: string[] = []) => ({
  sizing_tier: 'small', execution_strategy: 'per_phase', rationale: 'Regression test',
  locked_contract_paths: [], integration_checks: [], open_assumptions: [],
  phases: [{ phase_id: 'P1', title: 'Implement', kind, is_phase_zero: false, depends_on: [],
    owned_paths: ['app.py'], spec_summary: 'Implement app', acceptance_criteria: ['App works'], deterministic_checks: checks }],
});

test('typed owner stop halts attempt one and a reply resumes the same phase and goal', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-block-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  let coders = 0;
  let escalations = 0;
  const runner: LlmRunner = async (p) => {
    if (p.modelId === 'orch-opus') {
      const prompt = p.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      if (prompt.includes('Escalation Triggered')) {
        escalations++;
        return result('', [{ id: 'decision', name: 'submit_decision', arguments: {
          nextAction: 'block_needs_user', userQuestion: 'Which endpoint?', missingInputs: ['endpoint URL'],
        } }]);
      }
      assert.ok(prompt.includes('workspaceEnv'));
      return result(JSON.stringify(phasePlan()));
    }
    if (p.modelId === 'coder-sonnet') {
      coders++;
      if (coders === 1) return result('', [{ id: 'blocked', name: 'escalate_blocker', arguments: {
        reason: 'Missing endpoint', affected_contracts: [], suggested_change: 'Ask owner',
      } }]);
      assert.ok(p.messages.some((m) => m.content.includes('https://example.test')));
      fs.writeFileSync(path.join(ws, 'app.py'), 'endpoint = "https://example.test"\n');
      return result('', [{ id: 'handoff', name: 'pass_over', arguments: { implemented_criteria: {}, commands_run: [], notes_for_verifier: 'done' } }]);
    }
    assert.equal(p.modelId, 'ver-med');
    return result(JSON.stringify({ verdict: 'PASS', criteria_audit: [], defects: [], escalation_reason: null }));
  };
  const blocked = await runAgentEngine({ mode: 'orchestrator', userGoal: 'Implement the client',
    workspaceCwd: ws, config: makeConfiguredConfig(), autoApprove: true, llmRunner: runner });
  assert.equal(blocked.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.equal(blocked.phases[0].attempt_history.length, 1);
  assert.equal(coders, 1); assert.equal(escalations, 1);
  const done = await resumeAgentRun({ runId: blocked.run_id, userReply: 'Use https://example.test',
    workspaceCwd: ws, config: makeConfiguredConfig(), llmRunner: runner });
  assert.equal(done.fsm_state, 'COMPLETED');
  assert.equal(done.run_id, blocked.run_id);
  assert.equal(done.user_goal, 'Implement the client');
  assert.equal(done.ownerResolution, 'Use https://example.test');
  assert.equal(done.telemetry.health?.verifierMediumShare, 1);
  assert.ok(done.telemetry.health?.cacheHitRateByRole.coder > 0);
  assert.equal(done.telemetry.has_unknown_cost, true, 'unknown model pricing is never presented as zero spend');
  assert.match(buildFinalRunReport(done, []), /Cost:\*\* unknown/);
});

test('noisy shell output retains a failure buried between successful install logs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = ['exit code: 1', ...Array(200).fill('Installing collected packages: demo'),
    'FAILED tests/test_batch.py::test_atomic - AssertionError: partial commit',
    'Traceback (most recent call last):', '  File "test_batch.py", line 42',
    ...Array(200).fill('Successfully installed demo')].join('\n');
  const final = finalizeToolOutput({ toolName: 'shell', callId: 'noisy', sessionId: 'test',
    output, maxChars: 2500, maxLines: 80, mode: 'head-tail', spillRootDir: root });
  assert.match(final.content, /FAILED tests\/test_batch.py/);
  assert.match(final.content, /exit code: 1/);
});

for (const kind of ['mutation', 'read_only']) test(`${kind} phase applies the zero-diff rule before any verifier call`, async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-noop-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  let verifiers = 0;
  const runner: LlmRunner = async (p) => {
    if (p.modelId === 'orch-opus') return result(JSON.stringify(phasePlan(kind)));
    if (p.modelId === 'coder-sonnet') return result('', [{ id: 'handoff', name: 'pass_over', arguments: {
      implemented_criteria: {}, commands_run: [], notes_for_verifier: 'audit complete',
    } }]);
    verifiers++;
    return result(JSON.stringify({ verdict: 'PASS', criteria_audit: [], defects: [], escalation_reason: null }));
  };
  const state = await runAgentEngine({ mode: 'orchestrator', userGoal: 'Audit the app', workspaceCwd: ws,
    config: makeConfiguredConfig(), autoApprove: true, llmRunner: runner });
  assert.equal(state.fsm_state, kind === 'mutation' ? 'BLOCKED_NEEDS_USER' : 'COMPLETED');
  assert.equal(verifiers, kind === 'mutation' ? 0 : 1);
  if (kind === 'mutation') assert.match(state.phases[0].attempt_history[0].summary!, /NO_OP_PHASE/);
});

test('stdlib dependency and structural complexity matrix', () => {
  for (const g of ['Use zoneinfo and sqlite3', 'Continue. Fix any problems blocking it', 'import node:fs', 'import datetime']) {
    assert.equal(needsDependencyResearch(g), false, g);
  }
  assert.equal(needsDependencyResearch('Use FastAPI'), true);
  assert.equal(needsDependencyResearch('Implement task', ['sqlalchemy']), false);
  assert.equal(needsDependencyResearch('Verify the SQLAlchemy version', ['sqlalchemy']), true);
  assert.equal(planningComplexity('Add persistence', []).minimumTier, 'medium');
  assert.match(planningComplexity('Add a feature', [{ path: 'app.py', lines: 615 }]).refactoringHint!, /app.py/);
});

test('workspace facts detect greenfield by source/test count rather than README presence', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-env-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'README.md'), '# Empty project');
  const env = await collectWorkspaceEnv(ws);
  assert.equal(env.isGitRepo, false); assert.equal(env.gitRoot, null); assert.equal(env.isGreenfield, true);
});

test('role compaction preserves static prefix and tool pairing while reducing context at 75%', () => {
  const prefix = [{ role: 'system' as const, content: 'static system' }, { role: 'user' as const, content: 'original goal and plan' }];
  const msgs: any[] = [...prefix];
  for (let n = 0; n < 15; n++) msgs.push({ role: 'assistant', content: '', toolCalls: [{ id: `${n}`, name: 'read', arguments: {} }] },
    { role: 'tool', toolCallId: `${n}`, toolName: 'read', content: 'context '.repeat(3000) });
  const compacted = compactRoleMessages(msgs, 20_000);
  assert.deepEqual(compacted.slice(0, 2), prefix);
  assert.ok(estimateLlmMessageListTokens(compacted) < 15_000);
  for (let i = 0; i < compacted.length; i++) if (compacted[i].role === 'tool') {
    assert.ok(compacted.slice(0, i).some((m: any) => m.toolCalls?.some((c: any) => c.id === (compacted[i] as any).toolCallId)));
  }
});

test('newly frozen P0 contracts and every pre-existing test retain hash protection', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-frozen-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const writes = Array.from({ length: 3005 }, (_, n) => fs.promises.writeFile(path.join(ws, `source_${n}.txt`), 'data'));
  await Promise.all(writes);
  fs.mkdirSync(path.join(ws, 'tests'));
  fs.writeFileSync(path.join(ws, 'tests/test_legacy.py'), 'assert True\n');
  const dir = createRunDirectory(ws, 'frozen_regression');
  await captureBaselineHashes(ws, dir);
  fs.writeFileSync(path.join(ws, 'contract.py'), 'class InvalidInput(Exception):\n    pass\n');
  assert.equal(containsUnimplementedStub(ws, 'contract.py'), false, 'exception marker classes are complete contracts');
  freezeContractHashes(ws, dir, ['contract.py']);
  fs.writeFileSync(path.join(ws, 'contract.py'), 'class InvalidInput(Exception):\n    changed = True\n');
  fs.writeFileSync(path.join(ws, 'tests/test_legacy.py'), 'assert False\n');
  assert.deepEqual(verifyBaselineHashes(ws, dir, { protectLegacyTests: true, frozenPaths: ['contract.py'] }).sort(),
    ['contract.py', 'tests/test_legacy.py']);
  assert.deepEqual(verifyBaselineHashes(ws, dir, { protectLegacyTests: true,
    authorizedTestEdits: ['tests/test_legacy.py'], frozenPaths: ['contract.py'] }), ['contract.py']);
});

test('advisory-only architectural verdict cannot reject a valid handoff', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-advisory-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  let plans = 0;
  const runner: LlmRunner = async (p) => {
    if (p.modelId === 'orch-opus') { plans++; return result(JSON.stringify(phasePlan())); }
    if (p.modelId === 'coder-sonnet') {
      fs.writeFileSync(path.join(ws, 'app.py'), 'ready = True\n');
      return result('', [{ id: 'done', name: 'pass_over', arguments: { implemented_criteria: {}, commands_run: [], notes_for_verifier: '' } }]);
    }
    return result(JSON.stringify({ verdict: 'ARCHITECTURAL_FAIL', criteria_audit: [], escalation_reason: 'Packaging hygiene',
      defects: [{ id: 'A1', severity: 'advisory', category: 'wiring', location: 'app.py', description: 'Optional packaging polish', required_fix: 'Optional cleanup' }] }));
  };
  const state = await runAgentEngine({ mode: 'orchestrator', userGoal: 'Implement app', config: makeConfiguredConfig(),
    workspaceCwd: ws, autoApprove: true, llmRunner: runner });
  assert.equal(state.fsm_state, 'COMPLETED'); assert.equal(plans, 1);
});

test('external frozen suites use SHA-256 provenance without entering repository lock keys', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-external-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'workspace'); fs.mkdirSync(ws);
  const frozenTest = path.join(root, 'test_frozen.py'); fs.writeFileSync(frozenTest, 'assert True\n');
  const runner: LlmRunner = async (p) => {
    if (p.modelId === 'orch-opus') return result(JSON.stringify({ ...phasePlan(), locked_contract_paths: [frozenTest] }));
    if (p.modelId === 'coder-sonnet') {
      fs.writeFileSync(path.join(ws, 'app.py'), 'ready = True\n');
      return result('', [{ id: 'done', name: 'pass_over', arguments: { implemented_criteria: {}, commands_run: [], notes_for_verifier: '' } }]);
    }
    return result(JSON.stringify({ verdict: 'PASS', criteria_audit: [], defects: [], escalation_reason: null }));
  };
  const state = await runAgentEngine({ mode: 'orchestrator', userGoal: 'Implement app', config: makeConfiguredConfig(),
    workspaceCwd: ws, autoApprove: true, llmRunner: runner });
  assert.equal(state.fsm_state, 'COMPLETED');
  assert.deepEqual(state.workspace.locked_contract_paths, []);
  const dir = path.join(ws, '.agent', 'runs', state.run_id);
  fs.writeFileSync(frozenTest, 'assert False\n');
  assert.deepEqual(verifyBaselineHashes(ws, dir, { protectLegacyTests: false }), [frozenTest]);
});

test('researcher turn cap includes its final structured repair and sends wind-down notice', async () => {
  const config = makeConfiguredConfig();
  const resolved = resolveModelAlias(config, 'mock::res-haiku');
  assert.ok(resolved.ok); if (!resolved.ok) return;
  let calls = 0; let nudged = false;
  const registry = new ToolRegistry().register({ name: 'lookup', description: 'Look up docs',
    inputSchema: { type: 'object', properties: {} }, isReadOnly: () => true,
    execute: async () => ({ output: 'Dependency fact', activityTitle: 'Lookup complete' }) });
  const report = await runStructuredJsonRole({ role: 'researcher', binding: resolved.binding, config,
    effort: 'low', systemPrompt: 'Research dependencies', userPrompt: 'Inspect an external package', registry,
    workspaceCwd: process.cwd(), fileState: new FileStateCache(10), signal: new AbortController().signal,
    llmRunner: async (p) => {
      calls++; nudged ||= p.messages.some((m) => m.content.includes('turns remain'));
      if (!p.tools?.length) return result('{"done":true}');
      return result('', [{ id: `lookup_${calls}`, name: 'lookup', arguments: {} }]);
    }, validator: (raw) => ({ ok: true, value: raw }) });
  assert.equal(report.ok, true); assert.equal(calls, 3); assert.equal(nudged, true);
});

test('integration owner reply preserves verified phases and reaches the repair coder before verification', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-owner-int-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  let coders = 0; let verifiers = 0;
  const runner: LlmRunner = async (p) => {
    if (p.modelId === 'orch-opus') return result(JSON.stringify({ ...phasePlan(),
      integration_checks: ['node -e "process.exit(require(\'fs\').existsSync(\'owner.txt\')?0:1)"'] }));
    if (p.modelId === 'coder-sonnet') {
      coders++;
      if (coders === 1) fs.writeFileSync(path.join(ws, 'app.py'), 'ready = True\n');
      if (coders === 3) {
        assert.ok(p.messages.some((m) => m.content.includes('Owner supplied the credential')));
        assert.ok(p.messages.some((m) => m.content.includes('Original Goal')));
        fs.writeFileSync(path.join(ws, 'owner.txt'), 'credential available');
      }
      return result('', [{ id: `done_${coders}`, name: 'pass_over', arguments: { implemented_criteria: {}, commands_run: [], notes_for_verifier: '' } }]);
    }
    verifiers++;
    return result(JSON.stringify({ verdict: 'PASS', criteria_audit: [], defects: [], escalation_reason: null }));
  };
  const blocked = await runAgentEngine({ mode: 'orchestrator', userGoal: 'Implement app', config: makeConfiguredConfig(),
    workspaceCwd: ws, autoApprove: true, llmRunner: runner });
  assert.equal(blocked.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.equal(blocked.phases[0].status, 'verified');
  assert.equal(coders, 2); assert.equal(verifiers, 1);
  const completed = await resumeAgentRun({ runId: blocked.run_id, config: makeConfiguredConfig(),
    workspaceCwd: ws, userReply: 'Owner supplied the credential', llmRunner: runner });
  assert.equal(completed.fsm_state, 'COMPLETED');
  assert.equal(completed.phases[0].attempt_history.length, 1);
  assert.equal(coders, 3); assert.equal(verifiers, 2);
  assert.equal(completed.telemetry.health?.deterministicBounceCount, 3);
});

test('canonical plan validation catches Windows/WSL lock overlaps before coder dispatch', () => {
  const plan = { ...phasePlan(), locked_contract_paths: ['/mnt/a/orthotest/app.py'] };
  assert.equal(validateOrchestratorPlanPayload(plan, { workspaceRoot: 'A:\\orthotest' }).ok, false);
  assert.equal(validateOrchestratorPlanPayload(plan, { workspaceRoot: 'A:\\orthotest', allowUnlockedPaths: ['app.py'] }).ok, true);
});

test('capture timestamps in noisy-gate spill hints do not change failure identity', () => {
  const failure = (stamp: string) => `fatal: not a git repository\n[output truncated; full output saved to A:/run/tool-output/deterministic/gate_${stamp}_stderr.txt]`;
  assert.equal(hashErrorSignature(failure('1234567890')), hashErrorSignature(failure('2234567890')));
});

test('persisted approved contract unlocks survive continuation and refreeze after verification', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-unlock-resume-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  let revision = 1;
  const runner: LlmRunner = async (p) => {
    if (p.modelId === 'orch-opus') return result(JSON.stringify(phasePlan()));
    if (p.modelId === 'coder-sonnet') {
      fs.writeFileSync(path.join(ws, 'app.py'), `revision = ${revision}\n`);
      return result('', [{ id: `done_${revision}`, name: 'pass_over', arguments: { implemented_criteria: {}, commands_run: [], notes_for_verifier: '' } }]);
    }
    return result(JSON.stringify({ verdict: 'PASS', criteria_audit: [], defects: [], escalation_reason: null }));
  };
  const original = await runAgentEngine({ mode: 'orchestrator', userGoal: 'Implement app', config: makeConfiguredConfig(),
    workspaceCwd: ws, autoApprove: true, llmRunner: runner });
  const dir = path.join(ws, '.agent', 'runs', original.run_id);
  freezeContractHashes(ws, dir, ['app.py']);
  saveRunState(dir, { ...original, fsm_state: 'EXECUTING_PHASE',
    phases: original.phases.map((p) => ({ ...p, status: 'in_progress' })),
    workspace: { ...original.workspace, locked_contract_paths: ['app.py'], unlocked_contract_paths: ['app.py'] } });
  revision = 2;
  const completed = await resumeAgentRun({ runId: original.run_id, config: makeConfiguredConfig(), workspaceCwd: ws, llmRunner: runner });
  assert.equal(completed.fsm_state, 'COMPLETED');
  assert.deepEqual(loadRunState(dir)?.workspace.unlocked_contract_paths, []);
  assert.deepEqual(verifyBaselineHashes(ws, dir, { protectLegacyTests: false, frozenPaths: ['app.py'] }), []);
});
