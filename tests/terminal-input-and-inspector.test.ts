import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import React from 'react';
import { render } from 'ink';
import {
  applyOrchestratorEvent,
  createInitialTreeViewState,
} from '../src/core/orchestrator/events.js';
import {
  AgentInspectorView,
  createAgentInspectorState,
  getModeRoleOrder,
  isOutputExpandableRole,
  reduceAgentInspectorKey,
  wrapInspectorLogLine,
} from '../src/ui/components/AgentInspectorView.js';
import {
  Composer,
  isWithinCtrlCExitWindow,
  isWithinDoubleEscWindow,
} from '../src/ui/components/Composer.js';
import { StatusBar } from '../src/ui/components/StatusBar.js';
import { renderHierarchyTreeWithHitMap } from '../src/ui/components/hierarchyTreeLayout.js';
import {
  createSynchronizedStdout,
  createTerminalInputBridge,
  createTerminalInputParser,
  getMouseWheelDirection,
  TerminalInputContext,
  type TerminalMouseEvent,
} from '../src/ui/terminalInput.js';
import { SessionScreen } from '../src/ui/screens/SessionScreen.js';
import { inspectWorkspace } from '../src/core/workspace.js';
import os from 'node:os';

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

async function renderInk(el: React.ReactElement, cols: number, rows: number): Promise<string> {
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

  const inst = render(el, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
  });
  await new Promise((r) => setTimeout(r, 80));
  inst.unmount();
  return stripAnsi(lastChunk);
}

test('terminalInputParser extracts bracketed paste across split chunks without losing head or leaking escapes', () => {
  const pastes: string[] = [];
  const mice: TerminalMouseEvent[] = [];
  let passthrough = '';

  const parser = createTerminalInputParser({
    onPaste: (t) => pastes.push(t),
    onMouse: (ev) => mice.push(ev),
    onPassthrough: (c) => {
      passthrough += c;
    },
  });

  // Split PASTE_START, content with CRLF, and PASTE_END across chunks
  parser.feed('/orchestrator \x1b[20');
  parser.feed('0~1. First line head\r\n2. Second line\r\n3. Third line tail\x1b[20');
  parser.feed('1~');
  parser.feed('a');
  parser.flush();

  assert.equal(pastes.length, 1);
  assert.equal(
    pastes[0],
    '1. First line head\n2. Second line\n3. Third line tail',
  );
  assert.equal(passthrough, '/orchestrator a');
  assert.equal(mice.length, 0);
});

test('terminalInputParser parses SGR mouse press/release across chunks without leaking to keyboard passthrough', () => {
  const pastes: string[] = [];
  const mice: TerminalMouseEvent[] = [];
  let passthrough = '';

  const parser = createTerminalInputParser({
    onPaste: (t) => pastes.push(t),
    onMouse: (ev) => mice.push(ev),
    onPassthrough: (c) => {
      passthrough += c;
    },
  });

  parser.feed('x\x1b[<0;4');
  parser.feed('2;15M\x1b[<0;42;15my');
  parser.flush();

  assert.equal(passthrough, 'xy');
  assert.equal(pastes.length, 0);
  assert.deepEqual(mice, [
    { button: 0, col: 42, row: 15, pressed: true },
    { button: 0, col: 42, row: 15, pressed: false },
  ]);
});

test('createSynchronizedStdout wraps multi-line TTY updates in DEC 2026 synchronized output sequences', () => {
  const chunks: string[] = [];
  const fakeStdout = new PassThrough() as PassThrough & { isTTY: boolean };
  fakeStdout.isTTY = true;
  const origWrite = fakeStdout.write.bind(fakeStdout);
  fakeStdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk);
  }) as typeof fakeStdout.write;

  const synced = createSynchronizedStdout(fakeStdout as unknown as NodeJS.WriteStream);
  synced.write('\x1b[2K\x1b[1Aline1\nline2\n');

  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].startsWith('\x1b[?2026h'));
  assert.ok(chunks[0].endsWith('\x1b[?2026l'));
});

test('renderHierarchyTreeWithHitMap emits accurate hit regions for all agents and zero stray ellipsis in box headers', () => {
  const orchTree = createInitialTreeViewState({
    runId: 'orch_hit_1',
    mode: 'orchestrator',
    models: {
      orchestrator: 'p::gpt-6.2-sol',
      researcher: 'p::gpt-6.1-terra',
      explorer: 'p::gpt-6-luna',
      plan_reviewer: 'p::gpt-6.2-astra',
      coder: 'p::gpt-6.1-sol',
      verifier_medium: 'p::gpt-6.2-sol',
      verifier_high: 'p::gpt-6.2-sol',
    },
  });

  const wide = renderHierarchyTreeWithHitMap(orchTree, 110, 0);
  const roles = new Set(wide.hitRegions.map((r) => r.role));
  for (const r of getModeRoleOrder('orchestrator')) {
    assert.ok(roles.has(r), `Expected hitRegion for ${r}`);
  }
  const plain = wide.lines.map((l) => l.plain).join('\n');
  assert.ok(!plain.includes('RESEARCHER …'), 'Expected no stray ellipsis on RESEARCHER box');
  assert.ok(!plain.includes('EXPLORER …'), 'Expected no stray ellipsis on EXPLORER box');
  assert.ok(!plain.includes('CODER …'), 'Expected no stray ellipsis on CODER box');
  assert.ok(!plain.includes('PLAN REVIEW …'), 'Expected no stray ellipsis on PLAN REVIEW box');
  assert.ok(!plain.includes('VERIFIER …'), 'Expected no stray ellipsis on VERIFIER box');

  const planTree = createInitialTreeViewState({
    runId: 'plan_hit_1',
    mode: 'plan',
    models: {
      planner: 'p::opus',
      explorer: 'p::flash',
      executor: 'p::sonnet',
      verifier: 'p::sonnet',
    },
  });
  const planWide = renderHierarchyTreeWithHitMap(planTree, 100, 0);
  const planRoles = new Set(planWide.hitRegions.map((r) => r.role));
  for (const r of getModeRoleOrder('plan')) {
    assert.ok(planRoles.has(r), `Expected plan hitRegion for ${r}`);
  }
});

test('reduceAgentInspectorKey supports Single View arrows, d Double View, pane selection, Enter agent switching, and Esc', () => {
  let state = createAgentInspectorState('orchestrator', 'coder');
  assert.equal(state.layout, 'single');
  assert.equal(state.leftRole, 'coder');

  // Single View: Right arrow switches to plan_reviewer, Left arrow back to coder
  let res = reduceAgentInspectorKey(state, 'orchestrator', '', { rightArrow: true });
  assert.equal(res?.action, 'update');
  if (res?.action === 'update') state = res.state;
  assert.equal(state.leftRole, 'plan_reviewer');

  res = reduceAgentInspectorKey(state, 'orchestrator', '', { leftArrow: true });
  assert.equal(res?.action, 'update');
  if (res?.action === 'update') state = res.state;
  assert.equal(state.leftRole, 'coder');

  // Press 'd' to open Double View
  res = reduceAgentInspectorKey(state, 'orchestrator', 'd', {});
  assert.equal(res?.action, 'update');
  if (res?.action === 'update') state = res.state;
  assert.equal(state.layout, 'double');
  assert.equal(state.leftRole, 'coder');
  assert.equal(state.rightRole, 'plan_reviewer');
  assert.equal(state.focusedPane, 'right');
  assert.equal(state.switchingPane, false);

  // Left/Right selects left/right pane
  res = reduceAgentInspectorKey(state, 'orchestrator', '', { leftArrow: true });
  if (res?.action === 'update') state = res.state;
  assert.equal(state.focusedPane, 'left');

  // Enter activates switchingPane for left pane -> Left/Right switches leftRole only -> Enter confirms
  res = reduceAgentInspectorKey(state, 'orchestrator', '', { return: true });
  if (res?.action === 'update') state = res.state;
  assert.equal(state.switchingPane, true);

  res = reduceAgentInspectorKey(state, 'orchestrator', '', { leftArrow: true });
  if (res?.action === 'update') state = res.state;
  assert.equal(state.leftRole, 'explorer');
  assert.equal(state.rightRole, 'plan_reviewer');

  res = reduceAgentInspectorKey(state, 'orchestrator', '', { return: true });
  if (res?.action === 'update') state = res.state;
  assert.equal(state.switchingPane, false);

  // Press 'd' returns to Single View on focused pane ('explorer')
  res = reduceAgentInspectorKey(state, 'orchestrator', 'd', {});
  if (res?.action === 'update') state = res.state;
  assert.equal(state.layout, 'single');
  assert.equal(state.leftRole, 'explorer');

  // Press Esc closes
  res = reduceAgentInspectorKey(state, 'orchestrator', '', { escape: true });
  assert.equal(res?.action, 'close');
});

test('AgentInspectorView renders Single View and Double View cleanly in Ink', async () => {
  let tree = createInitialTreeViewState({
    runId: 'orch_insp_1',
    mode: 'orchestrator',
    models: {
      orchestrator: 'p::opus',
      researcher: 'p::terra',
      explorer: 'p::luna',
      plan_reviewer: 'p::astra',
      coder: 'p::sol',
      verifier_medium: 'p::sol',
      verifier_high: 'p::sol',
    },
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'coder',
    status: 'active',
    detail: 'editing...',
    currentAction: '▶ edit(path=src/scheduler.py)',
    logLine: '▶ edit(path=src/scheduler.py)',
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'verifier',
    status: 'passed',
    detail: 'PASS',
    currentAction: 'Verified all tests pass',
    logLine: '✓ pytest exited 0',
  });

  const singleState = createAgentInspectorState('orchestrator', 'coder');
  const singleOut = await renderInk(
    React.createElement(AgentInspectorView, {
      tree,
      state: singleState,
      width: 116,
      maxHeight: 24,
      onChangeState: () => {},
      onClose: () => {},
    }),
    120,
    40,
  );
  assert.ok(singleOut.includes('SINGLE'));
  assert.ok(singleOut.includes('▶ edit(path=src/scheduler.py)'));
  assert.ok(singleOut.includes('d: double view'));

  const doubleState = {
    ...singleState,
    layout: 'double' as const,
    rightRole: 'verifier' as const,
    focusedPane: 'right' as const,
    switchingPane: true,
  };
  const doubleOut = await renderInk(
    React.createElement(AgentInspectorView, {
      tree,
      state: doubleState,
      width: 116,
      maxHeight: 24,
      onChangeState: () => {},
      onClose: () => {},
    }),
    120,
    40,
  );
  assert.ok(doubleOut.includes('DOUBLE'));
  assert.ok(doubleOut.includes('L:'));
  assert.ok(doubleOut.includes('R:'));
  assert.ok(doubleOut.includes('SWITCHING'));
  assert.ok(doubleOut.includes('✓ pytest exited 0'));
});

test('AgentInspectorView Ctrl+O toggles detailed outputs strictly for Coder/Executor and ignores other roles', async () => {
  assert.equal(isOutputExpandableRole('coder'), true);
  assert.equal(isOutputExpandableRole('executor'), true);
  assert.equal(isOutputExpandableRole('orchestrator'), false);
  assert.equal(isOutputExpandableRole('researcher'), false);
  assert.equal(isOutputExpandableRole('explorer'), false);
  assert.equal(isOutputExpandableRole('plan_reviewer'), false);
  assert.equal(isOutputExpandableRole('verifier'), false);

  let tree = createInitialTreeViewState({
    runId: 'orch_ctrl_o',
    mode: 'orchestrator',
    models: {
      orchestrator: 'p::opus',
      researcher: 'p::terra',
      explorer: 'p::luna',
      plan_reviewer: 'p::astra',
      coder: 'p::sol',
      verifier_medium: 'p::sol',
      verifier_high: 'p::sol',
    },
  });

  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'coder',
    status: 'active',
    logLine: '▸ Run pytest -q',
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'coder',
    status: 'active',
    logLine: '✓ pytest -q (exit=0)',
    outputText: '4 passed in 0.12s\nALL CHECKS GREEN',
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'verifier',
    status: 'passed',
    logLine: '✓ PASS',
    outputText: 'SHOULD NOT EXPAND FOR VERIFIER',
  });

  // Ctrl+O on Coder in Single View toggles showCoderOutputs
  const coderState = createAgentInspectorState('orchestrator', 'coder');
  assert.equal(coderState.showCoderOutputs, false);
  const toggledOn = reduceAgentInspectorKey(coderState, 'orchestrator', 'o', { ctrl: true });
  assert.ok(toggledOn && toggledOn.action === 'update');
  assert.equal(toggledOn.state.showCoderOutputs, true);

  // Ctrl+O on non-Coder role returns null (no-op)
  for (const role of ['orchestrator', 'researcher', 'explorer', 'plan_reviewer', 'verifier'] as const) {
    const otherState = createAgentInspectorState('orchestrator', role);
    assert.equal(reduceAgentInspectorKey(otherState, 'orchestrator', 'o', { ctrl: true }), null);
  }

  // Collapsed vs Expanded Coder output rendering
  const collapsedCoder = await renderInk(
    React.createElement(AgentInspectorView, {
      tree,
      state: coderState,
      width: 116,
      maxHeight: 24,
      onChangeState: () => {},
      onClose: () => {},
    }),
    120,
    40,
  );
  assert.ok(collapsedCoder.includes('✓ pytest -q (exit=0)'));
  assert.ok(!collapsedCoder.includes('ALL CHECKS GREEN'));
  assert.ok(collapsedCoder.includes('Ctrl+O: outputs'));

  const expandedCoder = await renderInk(
    React.createElement(AgentInspectorView, {
      tree,
      state: toggledOn.state,
      width: 116,
      maxHeight: 24,
      onChangeState: () => {},
      onClose: () => {},
    }),
    120,
    40,
  );
  assert.ok(expandedCoder.includes('ALL CHECKS GREEN'));
  assert.ok(expandedCoder.includes('outputs: ON'));

  // Double View: right pane verifier with showCoderOutputs=true must still hide verifier outputs
  const doubleVerifier = await renderInk(
    React.createElement(AgentInspectorView, {
      tree,
      state: {
        ...toggledOn.state,
        layout: 'double',
        rightRole: 'verifier',
        focusedPane: 'right',
      },
      width: 116,
      maxHeight: 24,
      onChangeState: () => {},
      onClose: () => {},
    }),
    120,
    40,
  );
  assert.ok(doubleVerifier.includes('ALL CHECKS GREEN'));
  assert.ok(!doubleVerifier.includes('SHOULD NOT EXPAND FOR VERIFIER'));
  assert.equal(
    reduceAgentInspectorKey(
      { ...toggledOn.state, layout: 'double', rightRole: 'verifier', focusedPane: 'right' },
      'orchestrator',
      'o',
      { ctrl: true },
    ),
    null,
  );
});

test('Composer supports double-Esc to open revert menu and re-seeds /orchestrator prompts without popping slash palette', async () => {
  assert.equal(isWithinDoubleEscWindow(1000, 1250), true);
  assert.equal(isWithinDoubleEscWindow(1000, 1600), false);
  assert.equal(isWithinDoubleEscWindow(0, 100), false);

  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
  stdout.columns = 100;
  stdout.rows = 30;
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

  let lastFrame = '';
  stdout.on('data', (c: Buffer) => {
    lastFrame = c.toString('utf8');
  });

  let openRevertCount = 0;
  const instance = render(
    React.createElement(Composer, {
      mode: 'CODE',
      width: 100,
      termRows: 28,
      slashCommands: [
        { name: 'orchestrator', description: 'Run orchestrator', category: 'MODE', source: 'builtin' },
      ],
      seedPrompt: { text: '/orchestrator Build chronosq', nonce: 1 },
      onSubmit: () => {},
      onCycleMode: () => {},
      onClearSession: () => {},
      onOpenRevert: () => {
        openRevertCount++;
      },
    }),
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, exitOnCtrlC: false, debug: true },
  );

  await new Promise((r) => setTimeout(r, 80));
  const plainSeeded = stripAnsi(lastFrame);
  assert.ok(plainSeeded.includes('/orchestrator Build chronosq'));
  assert.ok(!plainSeeded.includes('Run orchestrator'), 'Seeded prompt should not auto-open slash palette');

  // Clear input using Ctrl+L -> then press Esc twice quickly
  stdin.write('\x0c');
  await new Promise((r) => setTimeout(r, 40));
  stdin.write('\x1b');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(openRevertCount, 0, 'Single Esc must not open revert menu');
  stdin.write('\x1b');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(openRevertCount, 1, 'Double Esc when idle & empty should open revert menu');

  instance.unmount();
});

test('AgentInspectorView word-wraps long formal descriptions cleanly without clipping with ellipsis', async () => {
  const longDesc =
    '✓ Verified Python 3.11 sqlite3 explicit BEGIN IMMEDIATE semantics and datetime.fromisoformat precision handling end-to-end';
  const wrapped = wrapInspectorLogLine(longDesc, 56);
  assert.ok(wrapped.length >= 2);
  assert.ok(wrapped.every((w) => w.length <= 56));
  assert.ok(wrapped[1].startsWith('  '));
  assert.ok(!wrapped.join(' ').includes('…'));
  assert.equal(
    wrapped.map((w, idx) => (idx === 0 ? w : w.slice(2))).join(' '),
    longDesc,
  );

  let tree = createInitialTreeViewState({
    runId: 'orch_wrap_1',
    mode: 'orchestrator',
    models: {
      orchestrator: 'p::opus',
      researcher: 'p::terra',
      explorer: 'p::luna',
      plan_reviewer: 'p::astra',
      coder: 'p::sol',
      verifier_medium: 'p::sol',
      verifier_high: 'p::sol',
    },
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'researcher',
    status: 'passed',
    logLine: longDesc,
  });

  const rendered = await renderInk(
    React.createElement(AgentInspectorView, {
      tree,
      state: createAgentInspectorState('orchestrator', 'researcher'),
      width: 72,
      maxHeight: 20,
      onChangeState: () => {},
      onClose: () => {},
    }),
    76,
    24,
  );
  assert.ok(rendered.includes('precision handling'));
  assert.ok(rendered.includes('end-to-end'));
});

test('Claude Code Ctrl+C: 1st Ctrl+C clears entire draft input cleanly and StatusBar shows exit hint for 2nd Ctrl+C', async () => {
  assert.equal(isWithinCtrlCExitWindow(1000, 2200), true);
  assert.equal(isWithinCtrlCExitWindow(1000, 3200), false);
  assert.equal(isWithinCtrlCExitWindow(0, 500), false);

  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
  stdout.columns = 100;
  stdout.rows = 30;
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

  let lastFrame = '';
  stdout.on('data', (c: Buffer) => {
    lastFrame = c.toString('utf8');
  });

  const draftStates: boolean[] = [];
  let ctrlCCount = 0;

  const instance = render(
    React.createElement(Composer, {
      mode: 'CODE',
      width: 100,
      termRows: 28,
      seedPrompt: { text: 'multi word query that should clear completely', nonce: 1 },
      onSubmit: () => {},
      onCycleMode: () => {},
      onClearSession: () => {},
      onHasDraftChange: (has) => draftStates.push(has),
      onCtrlC: () => {
        ctrlCCount++;
      },
    }),
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, exitOnCtrlC: false, debug: true },
  );

  await new Promise((r) => setTimeout(r, 60));
  assert.ok(stripAnsi(lastFrame).includes('multi word query that should clear completely'));
  assert.equal(draftStates[draftStates.length - 1], true);

  // Send Ctrl+C (0x03) -> deletes entire input & notifies parent
  stdin.write('\x03');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ctrlCCount, 1);
  assert.equal(draftStates[draftStates.length - 1], false);
  assert.ok(!stripAnsi(lastFrame).includes('multi word query that should clear completely'));
  instance.unmount();

  const statusWithHint = await renderInk(
    React.createElement(StatusBar, {
      mode: 'CODE',
      effort: 'medium',
      contextPercent: 10,
      costUsd: 0.01,
      width: 100,
      inSession: true,
      ctrlCExitHint: true,
    }),
    100,
    5,
  );
  assert.equal(statusWithHint.includes('Press Ctrl+C again to exit'), true);
});

test('getMouseWheelDirection decodes wheel up/down with modifiers and ignores clicks/releases', () => {
  assert.equal(getMouseWheelDirection({ button: 64, col: 10, row: 10, pressed: true }), 'up');
  assert.equal(getMouseWheelDirection({ button: 65, col: 10, row: 10, pressed: true }), 'down');
  assert.equal(getMouseWheelDirection({ button: 64 | 16, col: 10, row: 10, pressed: true }), 'up');
  assert.equal(getMouseWheelDirection({ button: 0, col: 10, row: 10, pressed: true }), null);
  assert.equal(getMouseWheelDirection({ button: 64, col: 10, row: 10, pressed: false }), null);
});

test('SessionScreen enables mouse tracking and scrolls long report after Orchestrator completes without overscrolling', async () => {
  const realStdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: () => void;
    ref: () => void;
    unref: () => void;
  };
  realStdin.isTTY = true;
  realStdin.setRawMode = () => {};
  realStdin.ref = () => {};
  realStdin.unref = () => {};

  const realStdout = new PassThrough() as PassThrough & {
    isTTY: boolean;
    columns: number;
    rows: number;
  };
  realStdout.isTTY = true;
  realStdout.columns = 90;
  realStdout.rows = 18;

  const ttySeqs: string[] = [];
  let lastFrame = '';
  realStdout.on('data', (c: Buffer) => {
    const text = c.toString('utf8');
    ttySeqs.push(text);
    if (stripAnsi(text).trim().length > 0) {
      lastFrame = text;
    }
  });

  const bridge = createTerminalInputBridge(
    realStdin as unknown as NodeJS.ReadStream,
    realStdout as unknown as NodeJS.WriteStream,
  );

  let completedTree = createInitialTreeViewState({
    runId: 'orch_done_scroll',
    mode: 'orchestrator',
    models: {
      orchestrator: 'mock::opus',
      researcher: null,
      explorer: 'mock::flash',
      plan_reviewer: 'mock::opus',
      coder: 'mock::sonnet',
      verifier_medium: 'mock::sonnet',
      verifier_high: 'mock::opus',
    },
  });
  completedTree = applyOrchestratorEvent(completedTree, {
    type: 'fsm_transition',
    fsmState: 'COMPLETED',
    sizingTier: 'small',
  });

  const reportLines = Array.from(
    { length: 40 },
    (_, i) => `REPORT_LINE_${String(i + 1).padStart(2, '0')}`,
  ).join('\n');

  const inst = render(
    React.createElement(
      TerminalInputContext.Provider,
      { value: bridge },
      React.createElement(SessionScreen, {
        workspace: inspectWorkspace(os.tmpdir()),
        sessionTitle: 'Completed Orchestrator Run',
        mode: 'ORCHESTRATOR',
        effort: 'medium',
        effortOpen: false,
        supportedEfforts: ['medium'],
        orchestratorTree: completedTree,
        orchestratorTreeCollapsed: true,
        entries: [{ id: 'a1', role: 'assistant', text: reportLines }],
        contextPercent: 10,
        costUsd: 0.3,
        termCols: 90,
        termRows: 18,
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
      }),
    ),
    {
      stdout: realStdout as unknown as NodeJS.WriteStream,
      stdin: bridge.inkStdin,
      debug: true,
    },
  );

  await new Promise((r) => setTimeout(r, 80));
  assert.ok(ttySeqs.some((s) => s.includes('\x1b[?1000h\x1b[?1006h')));
  const initialClean = stripAnsi(lastFrame);
  assert.ok(initialClean.includes('REPORT_LINE_40'));

  // Wheel up once: scrolls up and shows scroll indicator
  realStdin.write('\x1b[<64;20;10M');
  await new Promise((r) => setTimeout(r, 60));
  const afterOneWheelUp = stripAnsi(lastFrame);
  assert.ok(afterOneWheelUp.includes('↑ scrolled (+3 lines'));
  assert.ok(afterOneWheelUp.includes('Wheel/PgDn/Ctrl+D'));

  // Repeated wheel up must clamp cleanly so REPORT_LINE_01 stays visible (no overscroll into blank void)
  for (let i = 0; i < 30; i++) {
    realStdin.write('\x1b[<64;20;10M');
  }
  await new Promise((r) => setTimeout(r, 80));
  const afterManyWheelUp = stripAnsi(lastFrame);
  assert.ok(afterManyWheelUp.includes('REPORT_LINE_01'));

  // Wheel down repeatedly returns to bottom and clears scroll indicator
  for (let i = 0; i < 30; i++) {
    realStdin.write('\x1b[<65;20;10M');
  }
  await new Promise((r) => setTimeout(r, 80));
  const afterWheelDown = stripAnsi(lastFrame);
  assert.ok(!afterWheelDown.includes('↑ scrolled'));
  assert.ok(afterWheelDown.includes('REPORT_LINE_40'));

  inst.unmount();
  bridge.dispose();
  assert.ok(ttySeqs.some((s) => s.includes('\x1b[?1000l\x1b[?1006l')));
});

test('AgentInspectorView responds to SGR mouse wheel events to scroll logs', async () => {
  const realStdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: () => void;
    ref: () => void;
    unref: () => void;
  };
  realStdin.isTTY = true;
  realStdin.setRawMode = () => {};
  realStdin.ref = () => {};
  realStdin.unref = () => {};

  const realStdout = new PassThrough() as PassThrough & {
    isTTY: boolean;
    columns: number;
    rows: number;
  };
  realStdout.isTTY = true;
  realStdout.columns = 100;
  realStdout.rows = 24;

  const bridge = createTerminalInputBridge(
    realStdin as unknown as NodeJS.ReadStream,
    realStdout as unknown as NodeJS.WriteStream,
  );

  const tree = createInitialTreeViewState({
    runId: 'orch_insp_wheel',
    mode: 'orchestrator',
    models: {
      orchestrator: 'mock::opus',
      researcher: null,
      explorer: null,
      plan_reviewer: null,
      coder: 'mock::sonnet',
      verifier_medium: 'mock::sonnet',
      verifier_high: 'mock::opus',
    },
  });

  let inspState = createAgentInspectorState('orchestrator', 'coder');
  const changes: number[] = [];

  const inst = render(
    React.createElement(
      TerminalInputContext.Provider,
      { value: bridge },
      React.createElement(AgentInspectorView, {
        tree,
        state: inspState,
        width: 96,
        maxHeight: 16,
        onChangeState: (next) => {
          inspState = next;
          changes.push(next.scrollLeft);
        },
        onClose: () => {},
      }),
    ),
    {
      stdout: realStdout as unknown as NodeJS.WriteStream,
      stdin: bridge.inkStdin,
      debug: true,
    },
  );

  await new Promise((r) => setTimeout(r, 60));
  realStdin.write('\x1b[<64;20;8M');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(inspState.scrollLeft, 3);
  realStdin.write('\x1b[<65;20;8M');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(inspState.scrollLeft, 0);
  assert.ok(changes.includes(3));

  inst.unmount();
  bridge.dispose();
});
