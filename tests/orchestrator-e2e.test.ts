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
  setPlanModelBindings,
  upsertProviderConfig,
} from '../src/core/config.js';
import type { StreamChatParams, StreamChatResult } from '../src/core/llm.js';
import { resumeAgentRun, runAgentEngine } from '../src/core/orchestrator/engine.js';
import {
  CODER_SYSTEM_PROMPT,
  PLAN_REVIEWER_SYSTEM_PROMPT,
  VERIFIER_SYSTEM_PROMPT,
} from '../src/core/orchestrator/prompts.js';
import { validateAgentRunState } from '../src/core/orchestrator/schema.js';
import { getRunDir, loadRunState } from '../src/core/orchestrator/stateStore.js';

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

test('E2E /orchestrator exercises fresh-context isolation, warm Coder KV cache, LOCAL_FAIL retry, escalate_blocker, integration verification, and resume', async (t) => {
  let ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-e2e-orch-'));
  const workspaces = [ws];
  t.after(() => workspaces.forEach((root) => fs.rmSync(root, { recursive: true, force: true })));
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo Project\n', 'utf8');

  const cfg = makeConfiguredConfig();
  const capturedCalls: Array<{ modelId: string; messages: StreamChatParams['messages'] }> = [];

  let reviewerCount = 0;
  let orchCount = 0;
  let coderCallCount = 0;
  let verifierCount = 0;

  const mockLlm: LlmRunner = async (params) => {
    capturedCalls.push({
      modelId: params.modelId,
      messages: params.messages.map((m) => ({ ...m })),
    });

    if (params.modelId === 'exp-flash') {
      return {
        text: JSON.stringify({
          query_answered: 'Mapped demo workspace',
          relevant_files: [
            {
              path: 'README.md',
              role: 'Project readme',
              key_symbols: [],
              snippets: [{ start_line: 1, end_line: 1, code: '# Demo Project' }],
            },
          ],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(80, 30),
      };
    }

    if (params.modelId === 'res-haiku') {
      return {
        text: JSON.stringify({
          topic: 'node built-ins',
          verified_dependencies: [],
          compatibility_constraints: ['Node >= 20'],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(60, 20),
      };
    }

    if (params.modelId === 'orch-opus') {
      orchCount++;
      const lastUser = params.messages[params.messages.length - 1];
      const isEscalation =
        lastUser.role === 'user' && lastUser.content.includes('Escalation Triggered');

      if (!isEscalation) {
        return {
          text: '',
          thinking: 'SECRET_ORCHESTRATOR_COT_SHOULD_NEVER_LEAK',
          toolCalls: [
            {
              id: `orch_plan_${orchCount}`,
              name: 'submit_plan',
              arguments: {
                sizing_tier: 'large',
                execution_strategy: 'per_phase',
                rationale:
                  orchCount === 1
                    ? 'Initial draft'
                    : 'Revised with explicit contract phase P0 and implementation P1/P2.',
                locked_contract_paths: ['src/contracts.ts'],
                phases: [
                  {
                    phase_id: 'P0',
                    kind: 'mutation',
                    title: 'Shared Contracts',
                    is_phase_zero: true,
                    depends_on: [],
                    owned_paths: ['src/contracts.ts'],
                    spec_summary: 'Create shared contracts',
                    acceptance_criteria: ['src/contracts.ts exports Item interface'],
                    deterministic_checks: ['node -e "process.exit(0)"'],
                  },
                  {
                    phase_id: 'P1',
                    kind: 'mutation',
                    title: 'Core Module',
                    is_phase_zero: false,
                    depends_on: ['P0'],
                    owned_paths: ['src/core.ts'],
                    spec_summary: 'Implement core helper',
                    acceptance_criteria: ['src/core.ts exports makeItem'],
                    deterministic_checks: ['node -e "process.exit(0)"'],
                  },
                  {
                    phase_id: 'P2',
                    kind: 'mutation',
                    title: 'Consumer Wiring',
                    is_phase_zero: false,
                    depends_on: ['P1'],
                    owned_paths: ['src/app.ts'],
                    spec_summary: 'Wire consumer',
                    acceptance_criteria: ['src/app.ts wires makeItem'],
                    deterministic_checks: ['node -e "process.exit(0)"'],
                  },
                ],
                integration_checks: ['node -e "process.exit(0)"'],
                open_assumptions: ['Uses pure JS/TS runtime'],
              },
              rawArguments: '{}',
            },
          ],
          stopReason: 'tool_use',
          usage: usage(200, 90),
        };
      }

      // Escalation replan unlocks src/contracts.ts and finishes P2 cleanly
      return {
        text: '',
        thinking: 'Handling escalation cleanly',
        toolCalls: [
          {
            id: `orch_esc_${orchCount}`,
            name: 'submit_plan',
            arguments: {
              sizing_tier: 'large',
              execution_strategy: 'per_phase',
              rationale: 'Updated consumer contract and unlocked src/contracts.ts for P2.',
              locked_contract_paths: ['src/contracts.ts'],
              phases: [
                {
                  phase_id: 'P0',
                  kind: 'mutation',
                  title: 'Shared Contracts',
                  is_phase_zero: true,
                  depends_on: [],
                  owned_paths: ['src/contracts.ts'],
                  spec_summary: 'Create shared contracts',
                  acceptance_criteria: ['src/contracts.ts exports Item interface'],
                  deterministic_checks: ['node -e "process.exit(0)"'],
                },
                {
                  phase_id: 'P1',
                  kind: 'mutation',
                  title: 'Core Module',
                  is_phase_zero: false,
                  depends_on: ['P0'],
                  owned_paths: ['src/core.ts'],
                  spec_summary: 'Implement core helper',
                  acceptance_criteria: ['src/core.ts exports makeItem'],
                  deterministic_checks: ['node -e "process.exit(0)"'],
                },
                {
                  phase_id: 'P2',
                  kind: 'mutation',
                  title: 'Consumer Wiring (Revised)',
                  is_phase_zero: false,
                  depends_on: ['P1'],
                  owned_paths: ['src/app.ts', 'src/contracts.ts'],
                  spec_summary: 'Wire consumer with updated contract',
                  acceptance_criteria: ['src/app.ts wires makeItem'],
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
        usage: usage(180, 80),
      };
    }

    if (params.modelId === 'review-opus') {
      reviewerCount++;
      // Fresh-context check: ONLY [system, user], zero Orchestrator CoT tokens!
      assert.equal(params.messages.length, 2);
      assert.equal(params.messages[0].content, PLAN_REVIEWER_SYSTEM_PROMPT);
      const serialized = JSON.stringify(params.messages);
      assert.ok(!serialized.includes('SECRET_ORCHESTRATOR_COT_SHOULD_NEVER_LEAK'));

      return {
        text: JSON.stringify({
          verdict: reviewerCount === 1 ? 'REVISE' : 'APPROVE',
          grounding_check: { ungrounded_references: [] },
          stress_test_failure_modes: [
            { scenario: 'Missing contract export', severity: reviewerCount === 1 ? 'blocking' : 'minor', affected_phase: 'P0' },
            { scenario: 'Consumer mismatch', severity: 'minor', affected_phase: 'P2' },
            { scenario: 'Empty workspace', severity: 'minor', affected_phase: 'P0' },
          ],
          required_revisions:
            reviewerCount === 1
              ? [{ phase_id: 'P0', defect: 'Clarify contract', concrete_fix: 'Add Item interface' }]
              : [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(120, 50),
      };
    }

    if (params.modelId === 'coder-sonnet') {
      coderCallCount++;
      assert.equal(params.messages[0].content, CODER_SYSTEM_PROMPT);

      const userMsgs = params.messages.filter((m) => m.role === 'user');
      const firstUser = userMsgs[0].role === 'user' ? userMsgs[0].content : '';
      const lastUser = userMsgs[userMsgs.length - 1].role === 'user' ? userMsgs[userMsgs.length - 1].content : '';

      // Phase P0
      if (firstUser.includes('Assigned Phase (P0:')) {
        fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'src', 'contracts.ts'), 'export interface Item { id: string }\n', 'utf8');
        return {
          text: '',
          thinking: 'CODER_COT_SECRET_P0',
          toolCalls: [
            {
              id: `po_${coderCallCount}`,
              name: 'pass_over',
              arguments: {
                implemented_criteria: { c1: 'src/contracts.ts' },
                commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
                notes_for_verifier: 'Created P0 contract',
              },
              rawArguments: '{}',
            },
          ],
          stopReason: 'tool_use',
          usage: usage(150, 60),
        };
      }

      // Phase P1: first attempt has bug -> LOCAL_FAIL -> warm retry fixes it!
      if (firstUser.includes('Assigned Phase (P1:')) {
        if (!lastUser.includes('Verification Failed')) {
          fs.writeFileSync(path.join(ws, 'src', 'core.ts'), 'export const makeItem = () => ({ id: "bad" });\n', 'utf8');
          return {
            text: '',
            thinking: 'CODER_COT_SECRET_P1',
            toolCalls: [
              {
                id: `po_${coderCallCount}`,
                name: 'pass_over',
                arguments: {
                  implemented_criteria: { c1: 'src/core.ts' },
                  commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
                  notes_for_verifier: 'Initial core impl',
                },
                rawArguments: '{}',
              },
            ],
            stopReason: 'tool_use',
            usage: usage(160, 50),
          };
        }

        // The assignment stays singular; the prior assistant/tool pair still provides warm context.
        assert.ok(params.messages.some((m) => m.role === 'assistant' && m.toolCalls?.some((call) => call.name === 'pass_over')));
        assert.ok(params.messages.some((m) => m.role === 'tool' && m.toolName === 'pass_over'));
        assert.equal(params.messages.filter((m) => m.role === 'user' && m.content.includes('Assigned Phase (P1:')).length, 1);
        assert.ok(lastUser.includes('D1'), 'Expected numbered Verifier defect D1 in retry prompt');
        fs.writeFileSync(path.join(ws, 'src', 'core.ts'), 'export const makeItem = (id: string) => ({ id });\n', 'utf8');
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: `po_${coderCallCount}`,
              name: 'pass_over',
              arguments: {
                implemented_criteria: { c1: 'src/core.ts' },
                commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
                notes_for_verifier: 'Fixed makeItem signature',
              },
              rawArguments: '{}',
            },
          ],
          stopReason: 'tool_use',
          usage: usage(160, 40, 120),
        };
      }

      // Phase P2: first time calls escalate_blocker, after replan finishes cleanly
      if (firstUser.includes('Assigned Phase (P2: Consumer Wiring)')) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: `esc_${coderCallCount}`,
              name: 'escalate_blocker',
              arguments: {
                reason: 'Locked contract src/contracts.ts needs optional label field',
                affected_contracts: ['src/contracts.ts'],
                suggested_change: 'Add optional label?: string to Item',
              },
              rawArguments: '{}',
            },
          ],
          stopReason: 'tool_use',
          usage: usage(140, 40),
        };
      }

      // P2 after replan
      fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'import { makeItem } from "./core.js"; export const run = () => makeItem("1");\n', 'utf8');
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: `po_${coderCallCount}`,
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'src/app.ts' },
              commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
              notes_for_verifier: 'Wired consumer',
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(150, 45),
      };
    }

    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      verifierCount++;
      // Fresh-context assertion: ZERO Coder CoT tokens and MUST include harness-computed diff!
      assert.equal(params.messages.length, 2);
      assert.equal(params.messages[0].content, VERIFIER_SYSTEM_PROMPT);
      const userPayload = params.messages[1].role === 'user' ? params.messages[1].content : '';
      assert.ok(userPayload.includes('<untrusted_repo_data source="git_diff">'));
      assert.ok(!userPayload.includes('CODER_COT_SECRET_P0'));
      assert.ok(!userPayload.includes('CODER_COT_SECRET_P1'));

      // Return LOCAL_FAIL when src/core.ts has 'bad'
      const currentDiff = userPayload.match(/source="git_diff">([\s\S]*?)<\/untrusted_repo_data>/)?.[1] ?? '';
      if (currentDiff.includes('id: "bad"')) {
        return {
          text: JSON.stringify({
            verdict: 'LOCAL_FAIL',
            criteria_audit: [{ criterion: 'makeItem', status: 'partial', evidence: 'src/core.ts:1' }],
            defects: [
              {
                id: 'D1',
                severity: 'blocking',
                category: 'bug',
                location: 'src/core.ts:1',
                description: 'makeItem hardcodes id "bad" instead of accepting id parameter',
                required_fix: 'Accept (id: string) and return { id }',
              },
            ],
            escalation_reason: null,
          }),
          thinking: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: usage(180, 60),
        };
      }

      return {
        text: JSON.stringify({
          verdict: 'PASS',
          criteria_audit: [{ criterion: 'verified', status: 'met', evidence: 'diff checked' }],
          defects: [],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(180, 50),
      };
    }

    throw new Error(`Unexpected modelId ${params.modelId}`);
  };

  let approvalPrompts = 0;
  const finalState = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Build multi-phase greenfield demo project',
    config: cfg,
    workspaceCwd: ws,
    llmRunner: mockLlm,
    forceSnapshotFallback: true,
    onApprovePlan: async (req) => {
      approvalPrompts++;
      assert.equal(req.plan.phases.length, 3);
      return { action: 'approve' };
    },
  });

  assert.equal(approvalPrompts, 1);
  assert.equal(reviewerCount, 2, 'Plan reviewer should run REVISE then APPROVE');
  assert.ok(verifierCount >= 4, `Should verify P0, P1 fail+pass, P2, and Integration: ${JSON.stringify({ verifierCount, state: finalState.fsm_state, phases: finalState.phases, breaker: finalState.circuit_breaker })}`);
  assert.equal(finalState.fsm_state, 'COMPLETED');
  assert.equal(finalState.sizing_tier, 'large');
  assert.equal(finalState.integration_verification.status, 'passed');
  assert.equal(finalState.deviations.length, 1);
  assert.equal(finalState.phases.every((p) => p.status === 'verified'), true);

  const runDir = getRunDir(ws, finalState.run_id);
  assert.ok(fs.existsSync(path.join(runDir, 'state.json')));
  assert.ok(fs.existsSync(path.join(runDir, 'PLAN.md')));
  assert.ok(fs.existsSync(path.join(runDir, 'DECISIONS.md')));
  const reloaded = loadRunState(runDir);
  assert.ok(reloaded && validateAgentRunState(reloaded).ok);

  // Verify resumeAgentRun works cleanly on a paused/aborted run
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-e2e-resume-'));
  workspaces.push(ws);
  const abortedState = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Test abort and resume',
    config: cfg,
    workspaceCwd: ws,
    autoApprove: true,
    llmRunner: async (p) => {
      if (p.modelId === 'exp-flash') {
        return {
          text: JSON.stringify({
            query_answered: 'ok',
            relevant_files: [],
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
      return mockLlm(p);
    },
    signal: (() => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 1);
      return ac.signal;
    })(),
  });
  assert.equal(abortedState.fsm_state, 'ABORTED');

  const resumed = await resumeAgentRun({
    runId: abortedState.run_id,
    config: cfg,
    workspaceCwd: ws,
    llmRunner: mockLlm,
  });
  assert.equal(resumed.fsm_state, 'COMPLETED');
});

test('E2E /plan mode executes Planner -> Explorer -> Executor -> Verifier(LOCAL_FAIL -> PASS) cleanly', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-e2e-plan-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'calc.js'), 'export const add = (a, b) => a - b;\n', 'utf8');

  const cfg = makeConfiguredConfig();
  let execTurns = 0;

  const mockLlm: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      return {
        text: JSON.stringify({
          query_answered: 'Found calc.js bug',
          relevant_files: [{ path: 'calc.js', role: 'math', key_symbols: [], snippets: [] }],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20),
      };
    }

    if (params.modelId === 'orch-opus') {
      return {
        text: JSON.stringify({
          sizing_tier: 'small',
          execution_strategy: 'per_plan',
          rationale: 'Fix subtraction typo in calc.js',
          locked_contract_paths: [],
          phases: [
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Fix add()',
              is_phase_zero: false,
              depends_on: [],
              owned_paths: ['calc.js'],
              spec_summary: 'Change a - b to a + b',
              acceptance_criteria: ['add(2, 3) === 5'],
              deterministic_checks: ['node -e "import(\'./calc.js\').then(m => process.exit(m.add(2,3)===5?0:1))"'],
            },
          ],
          integration_checks: [],
          open_assumptions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(70, 35),
      };
    }

    if (params.modelId === 'coder-sonnet') {
      execTurns++;
      if (execTurns === 1) {
        fs.writeFileSync(path.join(ws, 'calc.js'), 'export const add = (a, b) => a + b; // TODO remove\n', 'utf8');
      } else {
        fs.writeFileSync(path.join(ws, 'calc.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
      }
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: `po_${execTurns}`,
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'calc.js' },
              commands_run: [{ command: 'node check', exit_code: 0 }],
              notes_for_verifier: 'Fixed add',
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(90, 30),
      };
    }

    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      const userPayload = params.messages[1].role === 'user' ? params.messages[1].content : '';
      if (userPayload.includes('+export const add = (a, b) => a + b; // TODO remove')) {
        return {
          text: JSON.stringify({
            verdict: 'LOCAL_FAIL',
            criteria_audit: [{ criterion: 'clean', status: 'partial', evidence: 'calc.js:1' }],
            defects: [
              {
                id: 'D1',
                severity: 'blocking',
                category: 'bug',
                location: 'calc.js:1',
                description: 'Stray TODO comment left in calc.js',
                required_fix: 'Remove TODO comment',
              },
            ],
            escalation_reason: null,
          }),
          thinking: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: usage(60, 25),
        };
      }
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          criteria_audit: [{ criterion: 'add(2,3)===5', status: 'met', evidence: 'calc.js:1' }],
          defects: [],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(60, 20),
      };
    }

    throw new Error(`Unexpected modelId ${params.modelId}`);
  };

  const state = await runAgentEngine({
    mode: 'plan',
    userGoal: 'Fix add() in calc.js',
    config: cfg,
    workspaceCwd: ws,
    llmRunner: mockLlm,
    forceSnapshotFallback: true,
    onApprovePlan: async () => ({ action: 'approve' }),
  });

  assert.equal(state.mode, 'plan');
  assert.equal(state.fsm_state, 'COMPLETED');
  assert.equal(state.plan.reviewer_status, 'skipped');
  assert.equal(state.integration_verification.required, false);
  assert.equal(state.phases.length, 1);
  assert.equal(state.phases[0].local_retry_count, 1);
  assert.equal(state.phases[0].status, 'verified');
});

test('E2E: silent locked Phase 0 contract violation is caught deterministically before Verifier runs', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-e2e-lock-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'contracts.ts'), 'export interface C { id: string }\n', 'utf8');

  const cfg = makeConfiguredConfig();
  let verifierCalledForP1 = false;
  let orchCalls = 0;

  const mockLlm: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      return {
        text: JSON.stringify({
          query_answered: 'mapped',
          relevant_files: [{ path: 'src/contracts.ts', role: 'contract', key_symbols: [], snippets: [] }],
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
      return {
        text: JSON.stringify({
          sizing_tier: 'medium',
          execution_strategy: 'per_phase',
          rationale: orchCalls === 1 ? 'P1 depends on locked contract' : 'Unlocked contract after silent drift detection',
          locked_contract_paths: ['src/contracts.ts'],
          phases: [
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Impl feature',
              is_phase_zero: false,
              depends_on: [],
              owned_paths: ['src/impl.ts'],
              spec_summary: 'Implement without touching locked contract',
              acceptance_criteria: ['src/impl.ts exists'],
              deterministic_checks: [],
            },
          ],
          integration_checks: [],
          open_assumptions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(50, 20),
      };
    }
    if (params.modelId === 'review-opus') {
      return {
        text: JSON.stringify({
          verdict: 'APPROVE',
          grounding_check: { ungrounded_references: [] },
          stress_test_failure_modes: [
            { scenario: 's1', severity: 'minor', affected_phase: 'P1' },
            { scenario: 's2', severity: 'minor', affected_phase: 'P1' },
            { scenario: 's3', severity: 'minor', affected_phase: 'P1' },
          ],
          required_revisions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      if (orchCalls === 1) {
        // Silently tamper with locked contract!
        fs.writeFileSync(path.join(ws, 'src', 'contracts.ts'), 'export interface C { id: number }\n', 'utf8');
      } else {
        fs.writeFileSync(path.join(ws, 'src', 'impl.ts'), 'export const ok = true;\n', 'utf8');
      }
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'po_lock',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'done' },
              commands_run: [],
              notes_for_verifier: 'done',
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(50, 20),
      };
    }
    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      if (orchCalls === 1) verifierCalledForP1 = true;
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          criteria_audit: [{ criterion: 'impl', status: 'met', evidence: 'src/impl.ts:1' }],
          defects: [],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20),
      };
    }
    throw new Error(`Unexpected model ${params.modelId}`);
  };

  const state = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Test locked contract guard',
    config: cfg,
    workspaceCwd: ws,
    autoApprove: true,
    llmRunner: mockLlm,
    forceSnapshotFallback: true,
  });

  assert.equal(verifierCalledForP1, false, 'Verifier must NOT run when Coder violates locked contract');
  assert.equal(state.deviations.length, 1);
  assert.ok(state.deviations[0].reason.includes('locked Phase 0 contract'));
  assert.equal(state.fsm_state, 'COMPLETED');
});

test('E2E: oscillating Coder <-> Verifier failures trip circuit breaker and JSON repair loop recovers malformed output', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-e2e-osc-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'app.js'), 'export const v = 0;\n', 'utf8');

  const cfg = makeConfiguredConfig();
  let expCalls = 0;
  let coderAttempts = 0;

  const mockLlm: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      expCalls++;
      // First call returns malformed JSON -> exercises the 1-turn JSON schema repair loop!
      if (expCalls === 1) {
        return {
          text: 'Here is my prose without valid JSON',
          thinking: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: usage(20, 10),
        };
      }
      return {
        text: JSON.stringify({
          query_answered: 'repaired',
          relevant_files: [{ path: 'app.js', role: 'app', key_symbols: [], snippets: [] }],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(25, 15),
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
          rationale: 'Test oscillation',
          locked_contract_paths: [],
          phases: [
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Oscillating phase',
              is_phase_zero: false,
              depends_on: [],
              owned_paths: ['app.js'],
              spec_summary: 'Update app.js',
              acceptance_criteria: ['v === 42'],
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
          stress_test_failure_modes: [
            { scenario: 's1', severity: 'minor', affected_phase: 'P1' },
            { scenario: 's2', severity: 'minor', affected_phase: 'P1' },
            { scenario: 's3', severity: 'minor', affected_phase: 'P1' },
          ],
          required_revisions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 15),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      coderAttempts++;
      // Alternate A -> B -> A
      const val = coderAttempts % 2 === 1 ? 1 : 2;
      fs.writeFileSync(path.join(ws, 'app.js'), `export const v = ${val};\n`, 'utf8');
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: `po_osc_${coderAttempts}`,
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'app.js' },
              commands_run: [],
              notes_for_verifier: `attempt ${coderAttempts}`,
            },
            rawArguments: '{}',
          },
        ],
        stopReason: 'tool_use',
        usage: usage(40, 15),
      };
    }
    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      const userPayload = params.messages[1].role === 'user' ? params.messages[1].content : '';
      const currentDiff = userPayload.match(/source="git_diff">([\s\S]*?)<\/untrusted_repo_data>/)?.[1] ?? '';
      const isA = currentDiff.includes('v = 1');
      return {
        text: JSON.stringify({
          verdict: 'LOCAL_FAIL',
          criteria_audit: [{ criterion: 'v === 42', status: 'partial', evidence: 'app.js:1' }],
          defects: [
            {
              id: 'D1',
              severity: 'blocking',
              category: 'bug',
              location: 'app.js:1',
              description: isA ? 'Value is 1 instead of 42' : 'Value is 2 instead of 42',
              required_fix: 'Set v = 42',
            },
          ],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 15),
      };
    }
    throw new Error(`Unexpected model ${params.modelId}`);
  };

  const state = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Test oscillation circuit breaker & JSON repair',
    config: cfg,
    workspaceCwd: ws,
    autoApprove: true,
    maxReplanCycles: 1,
    llmRunner: mockLlm,
    forceSnapshotFallback: true,
  });

  assert.equal(expCalls, 2, 'Explorer should recover cleanly via 1-turn JSON repair');
  assert.ok(state.circuit_breaker.tripped, 'Circuit breaker should trip on A -> B -> A oscillation');
  assert.ok(
    (state.circuit_breaker.trip_reason ?? '').includes('Oscillation') ||
      (state.circuit_breaker.trip_reason ?? '').includes('same normalized blocker') ||
      (state.circuit_breaker.trip_reason ?? '').includes('Exceeded max_replan_cycles'),
  );
  assert.equal(state.fsm_state, 'BLOCKED_NEEDS_USER');
});
