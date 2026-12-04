import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import React from 'react';
import { render } from 'ink';
import {
  createEmptyConfig,
  type OrthogonalisConfig,
  upsertProviderConfig,
} from '../src/core/config.js';
import {
  applyOrchestratorEvent,
  createInitialTreeViewState,
} from '../src/core/orchestrator/events.js';
import { renderHierarchyTree } from '../src/ui/components/hierarchyTreeLayout.js';
import { InterruptResumeBar } from '../src/ui/components/InterruptResumeBar.js';
import { OrchestratorTreePanel } from '../src/ui/components/OrchestratorTreePanel.js';
import { PlanApprovalBar } from '../src/ui/components/PlanApprovalBar.js';
import { ModeConfigWizardScreen } from '../src/ui/screens/ModeConfigWizardScreen.js';
import {
  computeTranscriptWindowSize,
  SessionScreen,
} from '../src/ui/screens/SessionScreen.js';
import { inspectWorkspace } from '../src/core/workspace.js';
import os from 'node:os';

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

async function renderInkElement(
  element: React.ReactElement,
  cols: number,
  rows: number,
): Promise<string> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
  stdout.columns = cols;
  stdout.rows = rows;
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: () => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  let lastChunk = '';
  stdout.on('data', (c: Buffer) => {
    lastChunk = c.toString('utf8');
  });

  const inst = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
  });
  await new Promise((r) => setTimeout(r, 80));
  inst.unmount();
  return stripAnsi(lastChunk);
}

test('hierarchy tree renders cleanly at wide (120x40), standard (100x30), and narrow (68x24) terminal dimensions', () => {
  let orchTree = createInitialTreeViewState({
    runId: 'orch_demo_1',
    mode: 'orchestrator',
    models: {
      orchestrator: 'anthropic::opus-4',
      researcher: null,
      explorer: 'google::flash',
      plan_reviewer: 'anthropic::opus-4',
      coder: 'anthropic::sonnet-4',
      verifier_medium: 'anthropic::sonnet-4',
      verifier_high: 'anthropic::opus-4',
    },
  });
  orchTree = applyOrchestratorEvent(orchTree, {
    type: 'fsm_transition',
    fsmState: 'VERIFYING_PHASE',
    sizingTier: 'medium',
    phaseIndex: 2,
    phaseTotal: 4,
    activePhaseId: 'P2',
  });
  orchTree = applyOrchestratorEvent(orchTree, {
    type: 'node_status',
    role: 'orchestrator',
    status: 'active',
    tokensDelta: 14200,
    detail: 'coordinating',
  });
  orchTree = applyOrchestratorEvent(orchTree, {
    type: 'node_status',
    role: 'explorer',
    status: 'passed',
    detail: '12 files',
  });
  orchTree = applyOrchestratorEvent(orchTree, {
    type: 'node_status',
    role: 'plan_reviewer',
    status: 'passed',
    detail: 'approved (1)',
  });
  orchTree = applyOrchestratorEvent(orchTree, {
    type: 'node_status',
    role: 'coder',
    status: 'retrying',
    detail: 'fixing...',
  });
  orchTree = applyOrchestratorEvent(orchTree, {
    type: 'edge_active',
    edge: { from: 'coder', to: 'verifier', label: 'diff', style: 'diff' },
    retryCount: 1,
    maxRetries: 3,
    verifierTier: 'high',
  });

  // Wide & standard layouts use multi-column box tree
  for (const cols of [120, 100]) {
    const lines = renderHierarchyTree(orchTree, cols, 0);
    assert.ok(lines.length > 8);
    for (const line of lines) {
      assert.ok(line.plain.length <= cols, `Overflow at ${cols} cols: ${line.plain.length} > ${cols}`);
    }
    const full = lines.map((l) => l.plain).join('\n');
    assert.ok(full.includes('ORCHESTRATOR'));
    assert.ok(full.includes('RESEARCHER'));
    assert.ok(full.includes('EXPLORER'));
    assert.ok(full.includes('CODER'));
    assert.ok(full.includes('PLAN REVIEW'));
    assert.ok(full.includes('VERIFIER'));
    assert.ok(full.includes('┌') && full.includes('└'));
    assert.ok(full.includes('retry 1/3'));
  }

  // Narrow (<90) switches automatically to indented vertical tree without broken boxes
  const narrowLines = renderHierarchyTree(orchTree, 68, 0);
  for (const line of narrowLines) {
    assert.ok(line.plain.length <= 68, `Overflow at 68 cols: ${line.plain.length}`);
  }
  const narrowFull = narrowLines.map((l) => l.plain).join('\n');
  assert.ok(narrowFull.includes('ORCHESTRATOR'));
  assert.ok(narrowFull.includes('├─') && narrowFull.includes('└─'));
  assert.ok(!narrowFull.includes('┌'), 'Narrow layout must not render multi-column boxes');

  // /plan tree layout check
  let planTree = createInitialTreeViewState({
    runId: 'plan_demo_1',
    mode: 'plan',
    models: {
      planner: 'anthropic::opus-4',
      explorer: 'google::flash',
      executor: 'anthropic::sonnet-4',
      verifier: 'anthropic::sonnet-4',
    },
  });
  planTree = applyOrchestratorEvent(planTree, {
    type: 'edge_active',
    edge: { from: 'executor', to: 'verifier', label: 'diff', style: 'diff' },
  });
  const planWide = renderHierarchyTree(planTree, 100, 0).map((l) => l.plain).join('\n');
  assert.ok(planWide.includes('PLANNER'));
  assert.ok(planWide.includes('EXPLORER'));
  assert.ok(planWide.includes('EXECUTOR'));
  assert.ok(planWide.includes('VERIFIER'));
});

test('OrchestratorTreePanel, PlanApprovalBar, and ModeConfigWizardScreen render cleanly in Ink', async () => {
  const tree = applyOrchestratorEvent(
    createInitialTreeViewState({
      runId: 'orch_ink_1',
      mode: 'orchestrator',
      models: {
        orchestrator: 'mock::opus',
        plan_reviewer: 'mock::opus',
        explorer: 'mock::flash',
        researcher: null,
        coder: 'mock::sonnet',
        verifier_medium: 'mock::sonnet',
        verifier_high: 'mock::opus',
      },
    }),
    {
      type: 'node_status',
      role: 'coder',
      status: 'active',
      detail: 'editing...',
      logLine: 'tool: edit src/core.ts',
    },
  );

  const panelOut = await renderInkElement(
    React.createElement(OrchestratorTreePanel, {
      tree,
      width: 116,
      inspectedRole: 'coder',
    }),
    120,
    40,
  );
  assert.ok(panelOut.includes('ORCHESTRATOR'));
  assert.ok(panelOut.includes('VERIFIER'));
  assert.ok(panelOut.includes('[CODER logs]'));
  assert.ok(panelOut.includes('tool: edit src/core.ts'));

  const collapsedOut = await renderInkElement(
    React.createElement(OrchestratorTreePanel, {
      tree,
      width: 116,
      collapsed: true,
    }),
    120,
    40,
  );
  assert.ok(collapsedOut.includes('collapsed'));
  assert.ok(!collapsedOut.includes('RESEARCHER'));

  const narrowPanelOut = await renderInkElement(
    React.createElement(OrchestratorTreePanel, {
      tree,
      width: 66,
    }),
    68,
    24,
  );
  assert.ok(narrowPanelOut.includes('ORCHESTRATOR'));
  assert.ok(narrowPanelOut.includes('└─'));

  const approvalOut = await renderInkElement(
    React.createElement(PlanApprovalBar, {
      request: {
        runId: 'orch_ink_1',
        mode: 'orchestrator',
        planMarkdown: '# Plan',
        reviewerExhausted: false,
        reviewerDefects: [],
        plan: {
          sizing_tier: 'medium',
          execution_strategy: 'per_phase',
          rationale: 'Clean 2-phase plan',
          locked_contract_paths: [],
          phases: [
            {
              phase_id: 'P1',
              kind: 'mutation',
              title: 'Implement core',
              is_phase_zero: false,
              depends_on: [],
              owned_paths: ['src/core.ts'],
              spec_summary: 'Add core',
              acceptance_criteria: ['works'],
              deterministic_checks: ['npm test'],
            },
          ],
          integration_checks: [],
          open_assumptions: [],
        },
      },
      width: 100,
      onRespond: () => {},
    }),
    100,
    30,
  );
  assert.ok(approvalOut.includes('PLAN APPROVAL'));
  assert.ok(approvalOut.includes('Approve & Execute'));

  let cfg: OrthogonalisConfig = createEmptyConfig();
  cfg = upsertProviderConfig(cfg, {
    id: 'mock',
    kind: 'openai',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk',
    selectedModels: ['opus', 'sonnet', 'flash'],
  });
  const wizardOut = await renderInkElement(
    React.createElement(ModeConfigWizardScreen, {
      mode: 'orchestrator',
      config: cfg,
      hardBlockNotice:
        'Cannot start /orchestrator: model aliases have not been assigned for required roles.',
      termCols: 100,
      termRows: 30,
      onSaveBindings: () => {},
      onOpenConfigure: () => {},
      onCancel: () => {},
    }),
    100,
    30,
  );
  assert.ok(wizardOut.includes('Cannot start /orchestrator'));
  assert.ok(wizardOut.includes('Orchestrator [req]'));
  assert.ok(wizardOut.includes('Plan Reviewer [req]'));
});

test('InterruptResumeBar renders exact prompt and responds to y/Enter and n/Esc', async () => {
  const makeBar = (onRespond: (resume: boolean) => void) =>
    React.createElement(InterruptResumeBar, {
      request: {
        runId: 'orch_int_1',
        mode: 'orchestrator',
        role: 'coder',
        fsmState: 'EXECUTING_PHASE',
        phaseId: 'P0',
        error: 'HTTP 429: rate limit exceeded',
      },
      width: 100,
      onRespond,
    });

  const out = await renderInkElement(makeBar(() => {}), 100, 20);
  assert.ok(out.includes('AGENT INTERRUPTED'));
  assert.ok(out.includes('CODER'));
  assert.ok(out.includes('Agent got interrupted: HTTP 429: rate limit exceeded. Resume?'));
  assert.ok(out.includes('Resume CODER'));

  const runKey = async (seq: string): Promise<boolean | null> => {
    const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
    stdout.columns = 100;
    stdout.rows = 20;
    const stdin = new PassThrough() as PassThrough & {
      isTTY: boolean;
      setRawMode: () => void;
      ref: () => void;
      unref: () => void;
    };
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    stdin.ref = () => {};
    stdin.unref = () => {};

    let decision: boolean | null = null;
    const inst = render(makeBar((res) => { decision = res; }), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    stdin.write(seq);
    await new Promise((r) => setTimeout(r, 40));
    inst.unmount();
    return decision;
  };

  assert.equal(await runKey('y'), true);
  assert.equal(await runKey('n'), false);
});

test('SessionScreen renders restored orchestratorTree + InterruptResumeBar and expands scroll window beyond 48 entries', async () => {
  assert.equal(computeTranscriptWindowSize(0, 100), 16);
  assert.equal(computeTranscriptWindowSize(120, 100), 76);
  assert.equal(computeTranscriptWindowSize(500, 100), 100);

  let tree = createInitialTreeViewState({
    runId: 'orch_resumed_ui',
    mode: 'orchestrator',
    models: {
      orchestrator: 'google::gemini-4',
      researcher: 'google::flash',
      explorer: 'google::flash',
      plan_reviewer: 'google::gemini-4',
      coder: 'anthropic::sonnet-4',
      verifier_medium: 'anthropic::sonnet-4',
      verifier_high: 'google::gemini-4',
    },
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'fsm_transition',
    fsmState: 'EXECUTING_PHASE',
    sizingTier: 'medium',
    phaseIndex: 1,
    phaseTotal: 2,
    activePhaseId: 'P0',
  });

  const out = await renderInkElement(
    React.createElement(SessionScreen, {
      workspace: inspectWorkspace(os.tmpdir()),
      sessionTitle: 'Build chronosq',
      mode: 'ORCHESTRATOR',
      effort: 'medium',
      effortOpen: false,
      supportedEfforts: ['auto', 'low', 'medium', 'high'],
      orchestratorTree: tree,
      pendingInterruptResume: {
        runId: 'orch_resumed_ui',
        mode: 'orchestrator',
        role: 'coder',
        fsmState: 'EXECUTING_PHASE',
        phaseId: 'P0',
        error: 'terminated',
      },
      entries: [
        { id: 'u1', role: 'user', text: '/orchestrator Build chronosq', turnKind: 'prompt' },
        { id: 's1', role: 'system', text: 'Agent got interrupted: terminated. Resume?' },
      ],
      contextPercent: 12,
      costUsd: 0.042,
      termCols: 110,
      termRows: 34,
      slashCommands: [],
      workspaceFiles: [],
      onSubmit: () => {},
      onCycleMode: () => {},
      onClearSession: () => {},
      onAbortStream: () => {},
      onToggleActivity: () => {},
      onToggleAllActivity: () => {},
      onApplyEffort: () => {},
      onCancelEffort: () => {},
      onRespondInterruptResume: () => {},
    }),
    110,
    34,
  );

  assert.ok(out.includes('AGENT INTERRUPTED'));
  assert.ok(out.includes('ORCHESTRATOR') || out.includes('/orchestrator'));
  assert.ok(out.includes('orchestrator'));
});

test('Composer supports Shift+Up/Shift+Down transcript scrolling alongside PgUp/PgDn', async () => {
  const { Composer } = await import('../src/ui/components/Composer.js');
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
  stdout.columns = 90;
  stdout.rows = 24;
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: () => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  const deltas: number[] = [];
  const inst = render(
    React.createElement(Composer, {
      mode: 'ORCHESTRATOR',
      width: 90,
      termRows: 24,
      onSubmit: () => {},
      onCycleMode: () => {},
      onClearSession: () => {},
      onScrollTranscript: (d) => deltas.push(d),
    }),
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true },
  );

  await new Promise((r) => setTimeout(r, 40));
  stdin.write('\x1b[1;2A'); // Shift+Up
  await new Promise((r) => setTimeout(r, 30));
  stdin.write('\x1b[1;2B'); // Shift+Down
  await new Promise((r) => setTimeout(r, 40));
  inst.unmount();

  assert.deepEqual(deltas, [3, -3]);
});
