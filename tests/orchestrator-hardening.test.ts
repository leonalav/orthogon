import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { LlmRunner } from '../src/core/agent.js';
import {
  createEmptyConfig,
  type OrthogonalisConfig,
  setOrchestratorModelBindings,
  setPlanModelBindings,
  upsertProviderConfig,
} from '../src/core/config.js';
import type { StreamChatResult } from '../src/core/llm.js';
import { classifyVerifierTier } from '../src/core/orchestrator/autoclassify.js';
import { buildFinalRunReport, runAgentEngine } from '../src/core/orchestrator/engine.js';
import {
  validateOrchestratorPlanPayload,
  validatePlanReviewerOutput,
} from '../src/core/orchestrator/schema.js';
import { createRunDirectory, generateWorkspaceTreeDigest } from '../src/core/orchestrator/stateStore.js';
import {
  captureCheckpoint,
  computePhaseDiff,
  inspectWorkspaceVcs,
} from '../src/core/orchestrator/workspaceGuard.js';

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

function usage(inTok = 100, outTok = 40, cacheRead = 0): StreamChatResult['usage'] {
  return {
    inputTokens: inTok,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
    outputTokens: outTok,
    reasoningTokens: 0,
    isEstimated: false,
  };
}

test('Test 1: workspaceGuard excludes *.egg-info/*.dist-info and computes productionChangedLines in snapshot & git modes', async (t) => {
  const checkFiles = async (ws: string, useGit: boolean) => {
    if (useGit) {
      execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'ignore' });
      fs.writeFileSync(path.join(ws, 'README.md'), '# init\n', 'utf8');
      execFileSync('git', ['add', '-A'], { cwd: ws, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
    }

    const runDir = createRunDirectory(ws, useGit ? 'run_git_egg' : 'run_snap_egg');
    const vcs = await inspectWorkspaceVcs(ws, runDir, {
      forceSnapshotFallback: !useGit,
    });
    const baseRef = await captureCheckpoint(ws, runDir, vcs.vcsMode, 'P0_base');

    fs.mkdirSync(path.join(ws, 'chronosq.egg-info'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'chronosq.egg-info', 'PKG-INFO'), 'Name: chronosq\n', 'utf8');
    fs.mkdirSync(path.join(ws, 'chronosq.dist-info'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'chronosq.dist-info', 'METADATA'), 'Name: chronosq\n', 'utf8');
    fs.mkdirSync(path.join(ws, 'chronosq'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'chronosq', 'app.py'),
      'a = 1\nb = 2\nc = 3\nd = 4\ne = 5',
      'utf8',
    );
    fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'tests', 'test_app.py'),
      Array.from({ length: 20 }, (_, i) => `def test_${i}(): pass`).join('\n'),
      'utf8',
    );

    const diff = await computePhaseDiff(ws, runDir, vcs.vcsMode, baseRef);
    assert.ok(
      !diff.changedFiles.some((f) => f.includes('egg-info') || f.includes('dist-info')),
      `Expected *.egg-info/*.dist-info excluded, got: ${diff.changedFiles.join(', ')}`,
    );
    assert.ok(!diff.diffText.includes('PKG-INFO'));
    assert.ok(!diff.diffText.includes('METADATA'));
    assert.equal(
      (diff as unknown as { productionChangedLines?: number }).productionChangedLines,
      5,
      'Expected productionChangedLines to count only chronosq/app.py (5 lines)',
    );

    const digest = generateWorkspaceTreeDigest(ws, runDir);
    assert.ok(!digest.digest.includes('egg-info'), 'Tree digest must omit *.egg-info');
    assert.ok(!digest.digest.includes('dist-info'), 'Tree digest must omit *.dist-info');
  };

  const snapWs = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-hard-snap-'));
  t.after(() => fs.rmSync(snapWs, { recursive: true, force: true }));
  await checkFiles(snapWs, false);

  const gitWs = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-hard-git-'));
  t.after(() => fs.rmSync(gitWs, { recursive: true, force: true }));
  await checkFiles(gitWs, true);
});

test('Test 2: autoclassify ignores test/doc bloat and uses 400-line production threshold', () => {
  const mediumWithTests = classifyVerifierTier({
    mode: 'orchestrator',
    verifierModelConfigured: true,
    sizingTier: 'medium',
    isPhaseZero: false,
    isIntegrationPass: false,
    retryCount: 0,
    changedFiles: ['chronosq/cli.py', 'tests/test_cli.py', 'README.md'],
    changedLines: 650,
    productionChangedLines: 150,
    diffText: '+ def main(): pass',
    lockedContractPaths: [],
    deterministicPassed: true,
  } as Parameters<typeof classifyVerifierTier>[0]);
  assert.equal(mediumWithTests.tier, 'medium');

  const highProd = classifyVerifierTier({
    mode: 'orchestrator',
    verifierModelConfigured: true,
    sizingTier: 'medium',
    isPhaseZero: false,
    isIntegrationPass: false,
    retryCount: 0,
    changedFiles: ['src/app.ts'],
    changedLines: 401,
    productionChangedLines: 401,
    diffText: '+ const x = 1;',
    lockedContractPaths: [],
    deterministicPassed: true,
  } as Parameters<typeof classifyVerifierTier>[0]);
  assert.equal(highProd.tier, 'high');
  assert.ok(highProd.reasons.includes('diff_size_threshold_exceeded'));
});

test('Test 3: schema rejects locked/downstream-owned overlap & bad depends_on, and allows 0+ reviewer failure modes', () => {
  const overlappingPlan = {
    sizing_tier: 'large',
    execution_strategy: 'per_phase',
    rationale: 'Lock overlap test',
    locked_contract_paths: ['chronosq/scheduler.py'],
    phases: [
      {
        phase_id: 'P0',
        kind: 'mutation',
        title: 'Contracts',
        is_phase_zero: true,
        depends_on: [],
        owned_paths: ['chronosq/scheduler.py'],
        spec_summary: 'Stub',
        acceptance_criteria: ['Exists'],
        deterministic_checks: [],
      },
      {
        phase_id: 'P1',
        kind: 'mutation',
        title: 'Impl',
        is_phase_zero: false,
        depends_on: ['P0'],
        owned_paths: ['chronosq/scheduler.py'],
        spec_summary: 'Implement',
        acceptance_criteria: ['Works'],
        deterministic_checks: [],
      },
    ],
    integration_checks: [],
    open_assumptions: [],
  };

  const rejected = validateOrchestratorPlanPayload(overlappingPlan);
  assert.equal(rejected.ok, false, 'Must reject plan where locked_contract_paths overlaps non-P0 owned_paths');

  const allowed = (
    validateOrchestratorPlanPayload as unknown as (
      raw: unknown,
      opts?: { allowUnlockedPaths?: Iterable<string> },
    ) => ReturnType<typeof validateOrchestratorPlanPayload>
  )(overlappingPlan, { allowUnlockedPaths: ['chronosq/scheduler.py'] });
  assert.equal(allowed.ok, true, 'Must allow overlap when explicitly unlocked');

  const badDepPlan = {
    ...overlappingPlan,
    locked_contract_paths: [],
    phases: [
      {
        phase_id: 'P1',
        kind: 'mutation',
        title: 'Bad dep',
        is_phase_zero: false,
        depends_on: ['P99'],
        owned_paths: ['a.py'],
        spec_summary: 'x',
        acceptance_criteria: ['x'],
        deterministic_checks: [],
      },
    ],
  };
  assert.equal(validateOrchestratorPlanPayload(badDepPlan).ok, false);

  const selfDepPlan = {
    ...badDepPlan,
    phases: [{ ...badDepPlan.phases[0], depends_on: ['P1'] }],
  };
  assert.equal(validateOrchestratorPlanPayload(selfDepPlan).ok, false);

  const zeroModesReview = validatePlanReviewerOutput({
    verdict: 'APPROVE',
    grounding_check: { ungrounded_references: [] },
    stress_test_failure_modes: [],
    required_revisions: [],
  });
  assert.equal(zeroModesReview.ok, true, 'Must allow 0 stress_test_failure_modes when approving');
});

test('Test 4: E2E handleEscalation syncs integration_verification.commands so Stage 4 runs replanned checks', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-hard-sync-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo\n', 'utf8');

  const cfg = makeConfiguredConfig();
  let orchCalls = 0;

  const mockLlm: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      return {
        text: JSON.stringify({
          query_answered: 'ok',
          relevant_files: [{ path: 'README.md', role: 'doc', key_symbols: [], snippets: [] }],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'res-haiku') {
      return {
        text: JSON.stringify({
          topic: 'none',
          verified_dependencies: [],
          compatibility_constraints: [],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'orch-opus') {
      orchCalls++;
      const isEsc = params.messages.some(
        (m) => m.role === 'user' && m.content.includes('Escalation Triggered'),
      );
      return {
        text: JSON.stringify({
          sizing_tier: 'large',
          execution_strategy: 'per_phase',
          rationale: isEsc ? 'Replaced failing integration command' : 'Initial plan',
          locked_contract_paths: [],
          phases: [
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Implement app',
              is_phase_zero: false,
              depends_on: [],
              owned_paths: ['app.js'],
              spec_summary: 'Create app.js',
              acceptance_criteria: ['app.js exists'],
              deterministic_checks: ['node -e "process.exit(0)"'],
            },
          ],
          integration_checks: isEsc
            ? ['node -e "process.exit(0)"']
            : ['node -e "process.exit(1)"'],
          open_assumptions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20),
      };
    }
    if (params.modelId === 'review-opus') {
      return {
        text: JSON.stringify({
          verdict: 'APPROVE',
          grounding_check: { ungrounded_references: [] },
          stress_test_failure_modes: [],
          required_revisions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      if (orchCalls === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'esc_p1',
              name: 'escalate_blocker',
              arguments: {
                reason: 'Integration check command is invalid',
                affected_contracts: [],
                suggested_change: 'Update integration_checks',
              },
              rawArguments: '{}',
            },
          ],
          stopReason: 'tool_use',
          usage: usage(30, 15),
        };
      }
      fs.writeFileSync(path.join(ws, 'app.js'), 'export const x = 1;\n', 'utf8');
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'po_p1',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'app.js:1' },
              commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
              notes_for_verifier: 'done',
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(30, 15),
      };
    }
    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          criteria_audit: [{ criterion: 'ok', status: 'met', evidence: 'ok' }],
          defects: [],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 15),
      };
    }
    throw new Error(`Unexpected model ${params.modelId}`);
  };

  const state = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Test integration check replan sync',
    config: cfg,
    workspaceCwd: ws,
    autoApprove: true,
    llmRunner: mockLlm,
    forceSnapshotFallback: true,
  });

  assert.equal(state.fsm_state, 'COMPLETED');
  assert.equal(state.integration_verification.status, 'passed');
  assert.deepEqual(state.integration_verification.commands, ['node -e "process.exit(0)"']);
});

test('Test 5: E2E Stage 3 recomputes diff AFTER runDeterministicChecks, and Stage 4 escalate_blocker recovers', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-hard-s3s4-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo\n', 'utf8');

  const cfg = makeConfiguredConfig();
  let verifierPhaseDiff = '';
  let orchCalls = 0;

  const mockLlm: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      return {
        text: JSON.stringify({
          query_answered: 'ok',
          relevant_files: [{ path: 'README.md', role: 'doc', key_symbols: [], snippets: [] }],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'res-haiku') {
      return {
        text: JSON.stringify({
          topic: 'none',
          verified_dependencies: [],
          compatibility_constraints: [],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'orch-opus') {
      orchCalls++;
      const isEsc = params.messages.some(
        (m) => m.role === 'user' && m.content.includes('Escalation Triggered'),
      );
      return {
        text: JSON.stringify({
          sizing_tier: 'large',
          execution_strategy: 'per_phase',
          rationale: isEsc ? 'Fixed stale integration check' : 'Initial plan',
          locked_contract_paths: [],
          phases: [
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Write module',
              is_phase_zero: false,
              depends_on: [],
              owned_paths: ['app.js', 'generated.txt'],
              spec_summary: 'Write app.js',
              acceptance_criteria: ['app.js exists'],
              deterministic_checks: [
                'node -e "require(\'node:fs\').writeFileSync(\'generated.txt\', \'post_check_marker\\n\')"',
              ],
            },
          ],
          integration_checks: isEsc
            ? ['node -e "process.exit(0)"']
            : ['node -e "process.exit(1)"'],
          open_assumptions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20),
      };
    }
    if (params.modelId === 'review-opus') {
      return {
        text: JSON.stringify({
          verdict: 'APPROVE',
          grounding_check: { ungrounded_references: [] },
          stress_test_failure_modes: [],
          required_revisions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      const userText = params.messages.map((m) => (m.role === 'user' ? m.content : '')).join('\n');
      if (userText.includes('Verification Failed')) {
        // Stage 4 integration repair: call escalate_blocker instead of impossible fix
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'esc_int',
              name: 'escalate_blocker',
              arguments: {
                reason: 'Stage 4 integration check command itself is stale',
                affected_contracts: [],
                suggested_change: 'Replace failing integration command',
              },
              rawArguments: '{}',
            },
          ],
          stopReason: 'tool_use',
          usage: usage(30, 15),
        };
      }
      fs.writeFileSync(path.join(ws, 'app.js'), 'export const x = 1;\n', 'utf8');
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'po_1',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'app.js:1' },
              commands_run: [],
              notes_for_verifier: 'done',
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(30, 15),
      };
    }
    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      const userPayload = params.messages[1].role === 'user' ? params.messages[1].content : '';
      if (userPayload.includes('verification_scope == "PHASE"')) {
        verifierPhaseDiff = userPayload;
      }
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          criteria_audit: [{ criterion: 'ok', status: 'met', evidence: 'ok' }],
          defects: [],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 15),
      };
    }
    throw new Error(`Unexpected model ${params.modelId}`);
  };

  const state = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Verify post-check diff and Stage 4 escalation',
    config: cfg,
    workspaceCwd: ws,
    autoApprove: true,
    llmRunner: mockLlm,
    forceSnapshotFallback: true,
  });

  assert.ok(
    verifierPhaseDiff.includes('post_check_marker'),
    'Verifier must see diff computed AFTER runDeterministicChecks',
  );
  assert.equal(orchCalls, 2, 'Stage 4 escalate_blocker must escalate to Orchestrator');
  assert.equal(state.fsm_state, 'COMPLETED');
  assert.equal(state.integration_verification.status, 'passed');
});

test('Test 6: Warning-only LOCAL_FAIL promotes to PASS and P0 auto-lock excludes downstream-owned paths', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-hard-warn-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo\n', 'utf8');

  const cfg = makeConfiguredConfig();

  const mockLlm: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      return {
        text: JSON.stringify({
          query_answered: 'ok',
          relevant_files: [{ path: 'README.md', role: 'doc', key_symbols: [], snippets: [] }],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'res-haiku') {
      return {
        text: JSON.stringify({
          topic: 'none',
          verified_dependencies: [],
          compatibility_constraints: [],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'orch-opus') {
      return {
        text: JSON.stringify({
          sizing_tier: 'medium',
          execution_strategy: 'per_phase',
          rationale: 'P0 + P1 with shared stub',
          locked_contract_paths: [],
          phases: [
            {
              phase_id: 'P0',
              kind: 'mutation',
              title: 'Scaffold',
              is_phase_zero: true,
              depends_on: [],
              owned_paths: ['a.py', 'b.py'],
              spec_summary: 'Create a.py contract and b.py stub',
              acceptance_criteria: ['Both exist'],
              deterministic_checks: [],
            },
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Implement b.py',
              is_phase_zero: false,
              depends_on: ['P0'],
              owned_paths: ['b.py'],
              spec_summary: 'Implement b.py',
              acceptance_criteria: ['b.py implemented'],
              deterministic_checks: [],
            },
          ],
          integration_checks: [],
          open_assumptions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20),
      };
    }
    if (params.modelId === 'review-opus') {
      return {
        text: JSON.stringify({
          verdict: 'APPROVE',
          grounding_check: { ungrounded_references: [] },
          stress_test_failure_modes: [],
          required_revisions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      const firstUser = params.messages.find((m) => m.role === 'user');
      if (firstUser && firstUser.role === 'user' && firstUser.content.includes('(P0:')) {
        fs.writeFileSync(path.join(ws, 'a.py'), 'CONST = 1\n', 'utf8');
        fs.writeFileSync(path.join(ws, 'b.py'), 'def fn(): raise NotImplementedError\n', 'utf8');
      } else {
        fs.writeFileSync(path.join(ws, 'b.py'), 'def fn(): return 1\n', 'utf8');
      }
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'po_w',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'ok' },
              commands_run: [],
              notes_for_verifier: 'ok',
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(30, 15),
      };
    }
    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      return {
        text: JSON.stringify({
          verdict: 'LOCAL_FAIL',
          criteria_audit: [{ criterion: 'ok', status: 'met', evidence: 'ok' }],
          defects: [
            {
              id: 'W1',
              severity: 'warning',
              category: 'bug',
              location: 'b.py:1',
              description: 'Minor docstring suggestion',
              required_fix: 'Optional docstring',
            },
          ],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 15),
      };
    }
    throw new Error(`Unexpected model ${params.modelId}`);
  };

  const state = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Test warning promotion and safe P0 auto-lock',
    config: cfg,
    workspaceCwd: ws,
    autoApprove: true,
    llmRunner: mockLlm,
    forceSnapshotFallback: true,
  });

  assert.equal(state.fsm_state, 'COMPLETED');
  assert.equal(state.phases[0].local_retry_count, 0, 'Warning-only LOCAL_FAIL must promote to PASS');
  assert.equal(state.phases[1].local_retry_count, 0);
  assert.ok(state.workspace.locked_contract_paths.includes('a.py'));
  assert.ok(
    !state.workspace.locked_contract_paths.includes('b.py'),
    'P0 auto-lock must not lock paths owned by downstream phases',
  );
});

test('Test 7: Empty/stdlib discovery skipping, escalation defect context, LLM-call circuit breaker, and cached token report', async (t) => {
  // 7a: Empty workspace + stdlib-only goal skips Explorer & Researcher, counts LLM calls, and formats cached tokens
  const emptyWs = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-hard-empty-'));
  t.after(() => fs.rmSync(emptyWs, { recursive: true, force: true }));

  const cfg = makeConfiguredConfig();
  let expCalls = 0;
  let resCalls = 0;

  const greenfieldRunner: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      expCalls++;
      throw new Error('Explorer should not run on empty workspace');
    }
    if (params.modelId === 'res-haiku') {
      resCalls++;
      throw new Error('Researcher should not run on stdlib-only goal');
    }
    if (params.modelId === 'orch-opus') {
      return {
        text: JSON.stringify({
          sizing_tier: 'small',
          execution_strategy: 'per_plan',
          rationale: 'Small stdlib package',
          locked_contract_paths: [],
          phases: [
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Build chronosq',
              is_phase_zero: false,
              depends_on: [],
              owned_paths: ['chronosq.py'],
              spec_summary: 'Implement chronosq',
              acceptance_criteria: ['works'],
              deterministic_checks: [],
            },
          ],
          integration_checks: [],
          open_assumptions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20, 500),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      fs.writeFileSync(path.join(emptyWs, 'chronosq.py'), 'def ok(): return True\n', 'utf8');
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'po_e',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'chronosq.py' },
              commands_run: [],
              notes_for_verifier: 'done',
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(50, 20, 1200),
      };
    }
    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          criteria_audit: [{ criterion: 'works', status: 'met', evidence: 'chronosq.py' }],
          defects: [],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 10),
      };
    }
    throw new Error(`Unexpected model ${params.modelId}`);
  };

  const okState = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Build chronosq using only the Python standard library',
    config: cfg,
    workspaceCwd: emptyWs,
    autoApprove: true,
    llmRunner: greenfieldRunner,
    forceSnapshotFallback: true,
  });

  assert.equal(expCalls, 0);
  assert.equal(resCalls, 0);
  assert.equal(okState.fsm_state, 'COMPLETED');
  const sumCalls = Object.values(okState.telemetry.by_role).reduce((acc, r) => acc + r.calls, 0);
  assert.equal(
    okState.circuit_breaker.current_steps,
    sumCalls,
    'current_steps must equal total LLM calls across roles',
  );
  const report = buildFinalRunReport(okState, ['chronosq.py']);
  assert.ok(report.includes('cached'), `Final report must display cached tokens, got:\n${report}`);

  // 7b: Retry-exhaustion escalation passes failing Verifier defects to Orchestrator, and maxTotalSteps trips on LLM calls
  const escWs = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-hard-escdef-'));
  t.after(() => fs.rmSync(escWs, { recursive: true, force: true }));
  fs.writeFileSync(path.join(escWs, 'app.js'), 'export const v = 0;\n', 'utf8');

  let escUserPrompt = '';
  let coderIdx = 0;

  const escRunner: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      return {
        text: JSON.stringify({
          query_answered: 'ok',
          relevant_files: [{ path: 'app.js', role: 'app', key_symbols: [], snippets: [] }],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'res-haiku') {
      return {
        text: JSON.stringify({
          topic: 'none',
          verified_dependencies: [],
          compatibility_constraints: [],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'orch-opus') {
      const lastUser = params.messages[params.messages.length - 1];
      if (lastUser?.role === 'user' && lastUser.content.includes('Escalation Triggered')) {
        escUserPrompt = lastUser.content;
      }
      return {
        text: JSON.stringify({
          sizing_tier: 'medium',
          execution_strategy: 'per_phase',
          rationale: 'Test escalation defects',
          locked_contract_paths: [],
          phases: [
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Update app',
              is_phase_zero: false,
              depends_on: [],
              owned_paths: ['app.js'],
              spec_summary: 'Update app.js',
              acceptance_criteria: ['v === 1'],
              deterministic_checks: [],
            },
          ],
          integration_checks: [],
          open_assumptions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 10),
      };
    }
    if (params.modelId === 'review-opus') {
      return {
        text: JSON.stringify({
          verdict: 'APPROVE',
          grounding_check: { ungrounded_references: [] },
          stress_test_failure_modes: [],
          required_revisions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(20, 10),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      coderIdx++;
      fs.writeFileSync(path.join(escWs, 'app.js'), `export const v = ${coderIdx + 10};\n`, 'utf8');
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: `po_${coderIdx}`,
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'app.js' },
              commands_run: [],
              notes_for_verifier: 'attempt',
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(30, 10),
      };
    }
    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      return {
        text: JSON.stringify({
          verdict: 'LOCAL_FAIL',
          criteria_audit: [{ criterion: 'v === 1', status: 'partial', evidence: 'app.js:1' }],
          defects: [
            {
              id: 'D1',
              severity: 'blocking',
              category: 'bug',
              location: 'app.js:1',
              description: `UNIQUE_DEFECT_MARKER_${coderIdx}`,
              required_fix: 'Set v = 1',
            },
          ],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 10),
      };
    }
    throw new Error(`Unexpected model ${params.modelId}`);
  };

  const trippedState = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Test escalation defect forwarding and maxTotalSteps',
    config: cfg,
    workspaceCwd: escWs,
    autoApprove: true,
    maxTotalSteps: 13,
    llmRunner: escRunner,
    forceSnapshotFallback: true,
  });

  assert.ok(
    escUserPrompt.includes('UNIQUE_DEFECT_MARKER_4') && escUserPrompt.includes('app.js:1'),
    `Expected escalation prompt to include verifier defect & location, got:\n${escUserPrompt}`,
  );
  assert.equal(trippedState.circuit_breaker.tripped, true);
  assert.equal(trippedState.fsm_state, 'BLOCKED_NEEDS_USER');
});
