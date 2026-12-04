import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { LlmRunner } from '../src/core/agent.js';
import {
  createEmptyConfig,
  type OrthogonalisConfig,
  setOrchestratorModelBindings,
  upsertProviderConfig,
} from '../src/core/config.js';
import type { StreamChatResult } from '../src/core/llm.js';
import {
  extractRetryBlockingDefects,
  filterEffectiveBlockingDefects,
  resumeAgentRun,
  runAgentEngine,
} from '../src/core/orchestrator/engine.js';
import {
  buildVerifierUserMessage,
  VERIFIER_SYSTEM_PROMPT,
} from '../src/core/orchestrator/prompts.js';
import {
  type AgentRunState,
  type PhaseState,
  type VerifierDefect,
  validateAgentRunState,
  validateVerifierOutput,
} from '../src/core/orchestrator/schema.js';
import { captureCheckpoint, inspectWorkspaceVcs } from '../src/core/orchestrator/workspaceGuard.js';
import { createRunDirectory, saveRunState, writeJsonArtifact } from '../src/core/orchestrator/stateStore.js';

function makeConfig(): OrthogonalisConfig {
  let cfg = createEmptyConfig();
  cfg = upsertProviderConfig(cfg, {
    id: 'mock',
    kind: 'openai',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    selectedModels: ['orch-opus', 'review-opus', 'exp-flash', 'coder-sonnet', 'ver-med', 'ver-high'],
  });
  cfg = setOrchestratorModelBindings(cfg, {
    orchestrator: 'mock::orch-opus',
    plan_reviewer: 'mock::review-opus',
    explorer: 'mock::exp-flash',
    researcher: null,
    coder: 'mock::coder-sonnet',
    verifier_medium: 'mock::ver-med',
    verifier_high: 'mock::ver-high',
  });
  return cfg;
}

function usage(inTok = 100, outTok = 40): StreamChatResult['usage'] {
  return {
    inputTokens: inTok,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: outTok,
    reasoningTokens: 0,
    isEstimated: false,
  };
}

function makeDummyState(ws: string): AgentRunState {
  return {
    schema_version: '1.0.0',
    run_id: 'run_ver_lock_1',
    mode: 'orchestrator',
    fsm_state: 'VERIFYING_PHASE',
    created_at: '2026-12-04T00:00:00Z',
    updated_at: '2026-12-04T00:00:00Z',
    user_goal: 'Implement standard ISO-8601 timestamp parsing for chronosq',
    auto_approve: true,
    sizing_tier: 'small',
    execution_strategy: 'per_plan',
    models: { orchestrator: 'mock::orch-opus' },
    workspace: {
      root_path: ws,
      vcs_mode: 'snapshot_fallback',
      run_base_ref: 'snap_1',
      preexisting_dirty_files: [],
      locked_contract_paths: [],
    },
    discovery: { explorer_artifacts: [], researcher_artifacts: [] },
    plan: {
      version: 1,
      plan_md_path: null,
      review_iterations: 0,
      max_review_iterations: 2,
      reviewer_status: 'skipped',
      user_approved: true,
    },
    phases: [],
    integration_verification: {
      required: false,
      status: 'skipped',
      commands: [],
      retries: 0,
      max_retries: 2,
    },
    circuit_breaker: {
      max_total_steps: 120,
      current_steps: 0,
      max_replan_cycles: 3,
      current_replan_cycles: 0,
      tripped: false,
      trip_reason: null,
    },
    telemetry: { by_role: {}, total_cost_usd: 0 },
    deviations: [],
  };
}

test('VERIFIER_SYSTEM_PROMPT includes No Unspecified RFC Pedantry and Retry Verification Lock rules', () => {
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('No Unspecified RFC Pedantry'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('verifier_medium'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('verifier_high'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('ordinal dates'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('severity: "advisory"'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('Retry Verification Lock'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('retry_basis'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('unresolved_prior'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('fix_regression'));
  assert.ok(VERIFIER_SYSTEM_PROMPT.includes('new_advisory'));
});

test('validateVerifierOutput and validateAgentRunState accept advisory/warning/blocking, retry_basis, blocking_defects, and attempt_ref', () => {
  const validAdvisory = validateVerifierOutput({
    verdict: 'PASS',
    criteria_audit: [{ criterion: 'ISO timestamps', status: 'met', evidence: 'parser.py:10' }],
    defects: [
      {
        id: 'D1',
        severity: 'advisory',
        retry_basis: 'new_advisory',
        category: 'bug',
        location: 'parser.py:12',
        description: 'Ordinal dates like 2026-060T12:00:00Z are not supported (unspecified)',
        required_fix: 'Optional enhancement only if requested',
      },
    ],
    escalation_reason: null,
  });
  assert.equal(validAdvisory.ok, true);

  const badSeverity = validateVerifierOutput({
    verdict: 'LOCAL_FAIL',
    criteria_audit: [],
    defects: [
      {
        id: 'D1',
        severity: 'nit',
        category: 'bug',
        location: 'a.ts:1',
        description: 'x',
        required_fix: 'y',
      },
    ],
    escalation_reason: null,
  });
  assert.equal(badSeverity.ok, false);

  const badBasis = validateVerifierOutput({
    verdict: 'LOCAL_FAIL',
    criteria_audit: [],
    defects: [
      {
        id: 'D1',
        severity: 'blocking',
        retry_basis: 'invented_basis',
        category: 'bug',
        location: 'a.ts:1',
        description: 'x',
        required_fix: 'y',
      },
    ],
    escalation_reason: null,
  });
  assert.equal(badBasis.ok, false);

  const state = makeDummyState('/tmp/ws');
  const defect: VerifierDefect = {
    id: 'D1',
    severity: 'blocking',
    category: 'bug',
    location: 'parser.py:5',
    description: 'Rejects Z suffix',
    required_fix: 'Accept UTC Z suffix',
  };
  state.phases.push({
    phase_id: 'P1',
    kind: 'mutation',
    index: 0,
    title: 'Core',
    is_phase_zero: false,
    status: 'in_progress',
    depends_on: [],
    owned_paths: ['parser.py'],
    spec_summary: 'Parse timestamps',
    acceptance_criteria: ['Accept Z suffix'],
    deterministic_checks: [],
    local_retry_count: 1,
    max_local_retries: 3,
    attempt_history: [
      {
        attempt: 1,
        timestamp: '2026-12-04T00:00:00Z',
        diff_sha256: 'abc',
        changed_files: ['parser.py'],
        changed_lines: 10,
        deterministic_passed: true,
        error_signature_sha256: 'sig1',
        verifier_tier: 'medium',
        verifier_verdict: 'LOCAL_FAIL',
        summary: '1 defect(s)',
        blocking_defects: [defect],
        attempt_ref: 'P1_attempt_1',
      },
    ],
  });
  const stateCheck = validateAgentRunState(state);
  assert.equal(stateCheck.ok, true, stateCheck.ok ? '' : stateCheck.errors.join('; '));
});

test('extractRetryBlockingDefects, filterEffectiveBlockingDefects, and buildVerifierUserMessage enforce retry lock semantics', () => {
  const d1: VerifierDefect = {
    id: 'D1',
    severity: 'blocking',
    category: 'bug',
    location: 'src/time.py:12',
    description: 'UTC Z suffix raises ValueError',
    required_fix: 'Normalize trailing Z to +00:00',
  };
  const dNewAdvBlocking: VerifierDefect = {
    id: 'D2',
    severity: 'blocking',
    retry_basis: 'new_advisory',
    category: 'bug',
    location: 'src/time.py:14',
    description: 'Ordinal dates not supported',
    required_fix: 'Support YYYY-DDD',
  };
  const dUnresolved: VerifierDefect = {
    ...d1,
    retry_basis: 'unresolved_prior',
  };

  assert.deepEqual(
    filterEffectiveBlockingDefects([d1, dNewAdvBlocking, dUnresolved], [d1]).map((d) => d.id),
    ['D1', 'D1'],
  );
  // Outside retry-locked pass, retry_basis: 'new_advisory' isn't stripped if severity is blocking
  assert.deepEqual(
    filterEffectiveBlockingDefects([dNewAdvBlocking], null).map((d) => d.id),
    ['D2'],
  );

  const phaseAttempt1: PhaseState = {
    phase_id: 'P1',
    kind: 'mutation',
    index: 0,
    title: 'Core',
    is_phase_zero: false,
    status: 'in_progress',
    depends_on: [],
    owned_paths: ['src/time.py'],
    spec_summary: 'Parse ISO dates',
    acceptance_criteria: ['Accept Z'],
    deterministic_checks: [],
    local_retry_count: 0,
    max_local_retries: 3,
    attempt_history: [
      {
        attempt: 1,
        timestamp: '2026-12-04T00:00:00Z',
        diff_sha256: 'pre-replan',
        changed_files: ['src/time.py'],
        changed_lines: 5,
        deterministic_passed: true,
        error_signature_sha256: 's',
        verifier_tier: 'medium',
        verifier_verdict: 'LOCAL_FAIL',
        blocking_defects: [d1],
        attempt_ref: 'P1_attempt_1',
      },
    ],
  };
  // After Orchestrator replan (local_retry_count === 0), prior pre-replan attempts do not lock attempt 1
  const postReplan = extractRetryBlockingDefects(phaseAttempt1);
  assert.equal(postReplan.priorDefects.length, 0);
  assert.equal(postReplan.attemptNumber, 2);

  // Active retry cycle locks onto prior blocking findings and attempt_ref
  const activeRetry = extractRetryBlockingDefects({ ...phaseAttempt1, local_retry_count: 1 });
  assert.equal(activeRetry.priorDefects.length, 1);
  assert.equal(activeRetry.priorAttemptRef, 'P1_attempt_1');

  const dummyState = makeDummyState('/tmp/ws');
  const msg1 = buildVerifierUserMessage({
    verificationScope: 'PHASE',
    state: dummyState,
    phase: phaseAttempt1,
    decisionsMarkdown: '',
    diffStat: 'src/time.py (+10/-0)',
    diffText: '+def parse(): pass',
    diffTruncated: false,
    excludedStatLines: [],
    deterministicOutputs: [],
    attemptNumber: 1,
    priorBlockingDefects: [],
  });
  assert.ok(!msg1.includes('RETRY VERIFICATION LOCK'));
  assert.ok(msg1.includes('verification_attempt == 1'));
  assert.ok(msg1.includes('severity: "advisory"'));

  const msg2 = buildVerifierUserMessage({
    verificationScope: 'PHASE',
    state: dummyState,
    phase: phaseAttempt1,
    decisionsMarkdown: '',
    diffStat: 'src/time.py (+12/-0)',
    diffText: '+full diff',
    diffTruncated: false,
    excludedStatLines: [],
    deterministicOutputs: [],
    attemptNumber: 2,
    priorBlockingDefects: [d1],
    fixDiffStat: 'src/time.py (+2/-0)',
    fixDiffText: '+s = s.replace("Z", "+00:00")',
    fixDiffTruncated: false,
  });
  assert.ok(msg2.includes('RETRY VERIFICATION LOCK (Attempt 2 — NO NEW GOALPOSTS)'));
  assert.ok(msg2.includes('UTC Z suffix raises ValueError'));
  assert.ok(msg2.includes('<untrusted_repo_data source="fix_diff">'));
});

test('retry filtering admits prior findings and explicit fix regressions, but rejects new IDs or unrelated files', () => {
  const prior: VerifierDefect = {
    id: 'D1', severity: 'blocking', category: 'bug', location: 'src/time.py:12',
    description: 'Rejects Z', required_fix: 'Accept Z',
  };
  const candidates: VerifierDefect[] = [
    { ...prior, location: 'src/time.py:18' }, // Fixes can shift line numbers.
    { ...prior, id: 'D2' }, // An unlabelled new complaint.
    { ...prior, id: 'D3', retry_basis: 'unresolved_prior' }, // A false prior ID.
    { ...prior, location: 'src/other.py:12', retry_basis: 'unresolved_prior' },
    { ...prior, id: 'R1', retry_basis: 'fix_regression' },
    { ...prior, id: 'W1', severity: 'warning', retry_basis: 'fix_regression' },
  ];
  assert.deepEqual(filterEffectiveBlockingDefects(candidates, [prior]).map((d) => d.id), ['D1', 'R1']);
  assert.equal(filterEffectiveBlockingDefects(candidates, null).length, 5);
});

for (const retryVerdict of ['tagged', 'untagged', 'architectural', 'empty', 'architectural-empty'] as const) {
  test(`E2E retry lock ignores ${retryVerdict} new findings in phase and integration verification`, async (t) => {
    const architectural = retryVerdict.startsWith('architectural');
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-retry-lock-'));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    const cfg = makeConfig();

    const verifierPrompts: string[] = [];
    let coderAttempts = 0;

    const mockLlm: LlmRunner = async (params) => {
      if (params.modelId === 'orch-opus') {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'plan_1',
              name: 'submit_plan',
              arguments: {
                sizing_tier: 'small',
                execution_strategy: 'per_plan',
                rationale: 'Single phase CLI scheduler module with integration smoke command.',
                locked_contract_paths: [],
                phases: [
                  {
                    phase_id: 'P1',
                    kind: 'mutation',
                    title: 'Implement scheduler timestamp parser',
                    is_phase_zero: false,
                    depends_on: [],
                    owned_paths: ['scheduler.js'],
                    spec_summary: 'Parse standard YYYY-MM-DDTHH:MM:SSZ timestamps',
                    acceptance_criteria: ['scheduler.js parses YYYY-MM-DDTHH:MM:SSZ cleanly'],
                    deterministic_checks: ['node -e "process.exit(0)"'],
                  },
                ],
                integration_checks: ['node -e "process.exit(0)"'],
                open_assumptions: [],
              },
              rawArguments: '{}',
            },
          ],
          stopReason: 'tool_use',
          usage: usage(120, 60),
        };
      }

      if (params.modelId === 'coder-sonnet') {
        coderAttempts++;
        if (coderAttempts === 1) {
          fs.writeFileSync(path.join(ws, 'scheduler.js'), 'export const parseIso = (s) => new Date(s); // missing guard\n', 'utf8');
        } else {
          fs.writeFileSync(path.join(ws, 'scheduler.js'), 'export const parseIso = (s) => { if (!s) throw new Error("bad"); return new Date(s); };\n', 'utf8');
        }
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: `po_${coderAttempts}`,
              name: 'pass_over',
              arguments: {
                implemented_criteria: { c1: 'scheduler.js' },
                commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
                notes_for_verifier: `Coder pass ${coderAttempts}`,
              },
              rawArguments: '{}',
            },
          ],
          stopReason: 'tool_use',
          usage: usage(100, 40),
        };
      }

      if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
        const userPrompt = params.messages[1].role === 'user' ? params.messages[1].content : '';
        verifierPrompts.push(userPrompt);

        if (verifierPrompts.length === 1) {
          // Phase attempt 1: real bug D1 (should NOT have retry lock)
          assert.ok(!userPrompt.includes('RETRY VERIFICATION LOCK'));
          return {
            text: JSON.stringify({
              verdict: 'LOCAL_FAIL',
              criteria_audit: [{ criterion: 'parseIso', status: 'partial', evidence: 'scheduler.js:1' }],
              defects: [
                {
                  id: 'D1',
                  severity: 'blocking',
                  category: 'bug',
                  location: 'scheduler.js:1',
                  description: 'parseIso does not guard empty string input',
                  required_fix: 'Throw Error on empty string input',
                },
              ],
              escalation_reason: null,
            }),
            thinking: '',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: usage(100, 50),
          };
        }

        if (verifierPrompts.length === 2) {
          // Phase attempt 2: MUST include RETRY VERIFICATION LOCK + D1 + fix_diff!
          assert.ok(userPrompt.includes('RETRY VERIFICATION LOCK (Attempt 2 — NO NEW GOALPOSTS)'));
          assert.ok(userPrompt.includes('parseIso does not guard empty string input'));
          assert.ok(userPrompt.includes('<untrusted_repo_data source="fix_diff">'));
          // A new complaint must not block, even when the verifier omits its retry basis.
          return {
            text: JSON.stringify({
              verdict: architectural ? 'ARCHITECTURAL_FAIL' : 'LOCAL_FAIL',
              criteria_audit: [{ criterion: 'parseIso', status: 'met', evidence: 'scheduler.js:1' }],
              defects: retryVerdict.endsWith('empty') ? [] : [
                {
                  id: 'D2',
                  severity: 'blocking',
                  ...(retryVerdict === 'tagged' ? { retry_basis: 'new_advisory' } : {}),
                  category: 'bug',
                  location: 'scheduler.js:1',
                  description: 'Rejects ISO-8601 ordinal date 2026-060T12:00:00Z (not in spec)',
                  required_fix: 'Add ordinal date parser',
                },
              ],
              escalation_reason: architectural ? 'Add ordinal date support' : null,
            }),
            thinking: '',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: usage(100, 45),
          };
        }

        if (verifierPrompts.length === 3) {
          // Integration pass 1: fail with blocking defect I1
          assert.ok(userPrompt.includes('verification_scope == "INTEGRATION"'));
          assert.ok(!userPrompt.includes('RETRY VERIFICATION LOCK'));
          return {
            text: JSON.stringify({
              verdict: 'LOCAL_FAIL',
              criteria_audit: [{ criterion: 'cli', status: 'partial', evidence: 'scheduler.js:1' }],
              defects: [
                {
                  id: 'I1',
                  severity: 'blocking',
                  category: 'wiring',
                  location: 'scheduler.js:1',
                  description: 'Missing CLI export wrapper',
                  required_fix: 'Export cli helper',
                },
              ],
              escalation_reason: null,
            }),
            thinking: '',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: usage(100, 40),
          };
        }

        // Integration retry pass 2: MUST have RETRY VERIFICATION LOCK with I1 and fix_diff
        assert.ok(userPrompt.includes('RETRY VERIFICATION LOCK (Attempt 2 — NO NEW GOALPOSTS)'));
        assert.ok(userPrompt.includes('Missing CLI export wrapper'));
        assert.ok(userPrompt.includes('<untrusted_repo_data source="fix_diff">'));
        return {
          text: JSON.stringify({
            verdict: architectural ? 'ARCHITECTURAL_FAIL' : 'LOCAL_FAIL',
            criteria_audit: [{ criterion: 'cli', status: 'met', evidence: 'scheduler.js:1' }],
            defects: retryVerdict.endsWith('empty') ? [] : [
              {
                id: 'I2',
                severity: 'blocking',
                ...(retryVerdict === 'tagged' ? { retry_basis: 'new_advisory' } : {}),
                category: 'bug',
                location: 'scheduler.js:1',
                description: 'ISO week dates not handled',
                required_fix: 'Advisory only',
              },
            ],
            escalation_reason: architectural ? 'Add ISO week date support' : null,
          }),
          thinking: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: usage(100, 40),
        };
      }

      throw new Error(`Unexpected modelId ${params.modelId}`);
    };

    const finalState = await runAgentEngine({
      mode: 'orchestrator',
      userGoal: 'Implement scheduler timestamp parser for chronosq',
      config: cfg,
      workspaceCwd: ws,
      autoApprove: true,
      llmRunner: mockLlm,
      forceSnapshotFallback: true,
    });

    assert.equal(finalState.fsm_state, 'COMPLETED');
    assert.equal(finalState.phases[0].local_retry_count, 1);
    assert.equal(finalState.phases[0].attempt_history.length, 2);
    assert.equal(verifierPrompts.length, 4);
    assert.equal(finalState.integration_verification.status, 'passed');
    assert.equal(finalState.integration_verification.retries, 1);
    assert.equal(finalState.integration_verification.blocking_defects?.[0]?.id, 'I1');
    assert.ok(finalState.integration_verification.attempt_ref);
  });
}

for (const fsmState of ['ABORTED', 'INTEGRATION_VERIFYING'] as const) {
  test(`integration retry lock survives ${fsmState} continuation without restoring discarded findings`, async (t) => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-retry-resume-'));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    const state = makeDummyState(ws);
    const runDir = createRunDirectory(ws, state.run_id);
    const vcs = await inspectWorkspaceVcs(ws, runDir, { forceSnapshotFallback: true });
    state.workspace.run_base_ref = vcs.runBaseRef;
    fs.writeFileSync(path.join(ws, 'app.js'), 'export const ready = false;\n');
    const attemptRef = await captureCheckpoint(ws, runDir, 'snapshot_fallback', 'integration_attempt_1');
    fs.writeFileSync(path.join(ws, 'app.js'), 'export const ready = true;\n');
    const prior: VerifierDefect = {
      id: 'I1', severity: 'blocking', category: 'wiring', location: 'app.js:1',
      description: 'Not ready', required_fix: 'Set ready',
    };
    const discarded: VerifierDefect = {
      ...prior, id: 'I2', description: 'Unrequested format', required_fix: 'Add another format',
    };
    const report = writeJsonArtifact(ws, runDir, 'integration_report_1', {
      verdict: 'LOCAL_FAIL', criteria_audit: [], defects: [prior, discarded], escalation_reason: null,
    });
    state.fsm_state = fsmState;
    state.phases = [{
      phase_id: 'P1', kind: 'mutation', index: 0, title: 'App', is_phase_zero: false, status: 'verified',
      depends_on: [], owned_paths: ['app.js'], spec_summary: 'Ready app',
      acceptance_criteria: ['Ready'], deterministic_checks: [], local_retry_count: 0,
      max_local_retries: 3, attempt_history: [], git_base_ref: vcs.runBaseRef,
      git_verified_ref: attemptRef,
    }];
    state.integration_verification = {
      required: true, status: 'running', commands: ['node -e "process.exit(0)"'],
      retries: 1, max_retries: 2, last_report_path: report,
      blocking_defects: [prior], attempt_ref: attemptRef,
    };
    // Save an actual interrupted run, including the raw report's discarded complaint.
    saveRunState(runDir, state);
    let verifierCalls = 0;
    const result = await resumeAgentRun({
      runId: state.run_id, workspaceCwd: ws, config: makeConfig(),
      llmRunner: async (params) => {
        assert.equal(params.modelId, 'ver-high', 'A discarded complaint must not dispatch another Coder turn');
        verifierCalls++;
        const prompt = params.messages[1].role === 'user' ? params.messages[1].content : '';
        assert.ok(prompt.includes('RETRY VERIFICATION LOCK (Attempt 2'));
        assert.ok(prompt.includes('[I1]'));
        assert.ok(!prompt.includes('[I2]'));
        assert.ok(prompt.includes('<untrusted_repo_data source="fix_diff">'));
        return {
          text: JSON.stringify({
            verdict: 'LOCAL_FAIL', criteria_audit: [],
            defects: [{ ...discarded, retry_basis: 'unresolved_prior' }], escalation_reason: null,
          }),
          thinking: '', toolCalls: [], stopReason: 'end_turn', usage: usage(),
        };
      },
    });
    assert.equal(result.fsm_state, 'COMPLETED');
    assert.equal(result.integration_verification.retries, 1);
    assert.equal(verifierCalls, 1);
  });
}
