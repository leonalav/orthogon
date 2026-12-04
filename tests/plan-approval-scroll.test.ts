import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import React from 'react';
import { render } from 'ink';
import type { PlanApprovalDecision, PlanApprovalRequest } from '../src/core/orchestrator/engine.js';
import { createInitialTreeViewState } from '../src/core/orchestrator/events.js';
import { SessionScreen } from '../src/ui/screens/SessionScreen.js';
import { inspectWorkspace } from '../src/core/workspace.js';
import os from 'node:os';
import { createTerminalInputBridge, TerminalInputContext } from '../src/ui/terminalInput.js';

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
const clean = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');

for (const cols of [68, 80, 120]) {
  test(`plan approval exposes all text by keyboard and wheel within a ${cols}x24 session`, async (t) => {
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {},
    });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: cols, rows: 24 });
    const bridge = createTerminalInputBridge(
      stdin as unknown as NodeJS.ReadStream, stdout as unknown as NodeJS.WriteStream,
    );
    let frame = '';
    stdout.on('data', (chunk) => {
      if (clean(chunk.toString()).trim()) frame = clean(chunk.toString());
    });
    const request: PlanApprovalRequest = {
      runId: 'approval_scroll', mode: 'orchestrator', reviewerExhausted: true,
      reviewerDefects: [
        'REVIEW_START ' + 'A long warning must be readable in full. '.repeat(8) + 'REVIEW_END',
        'SECOND_REVIEWER_FINDING',
      ],
      planMarkdown: '# Full plan\n' + Array.from({ length: 45 }, (_, i) => `PLAN_ROW_${i + 1}`).join('\n') + '\nFINAL_PLAN_DETAIL',
      plan: {
        sizing_tier: 'medium', execution_strategy: 'per_phase',
        rationale: 'Full rationale', locked_contract_paths: [], integration_checks: [], open_assumptions: [],
        phases: Array.from({ length: 7 }, (_, i) => ({
          phase_id: `P${i}`, title: `Phase ${i}`, is_phase_zero: false, depends_on: [],
          owned_paths: [], spec_summary: 'Build it', acceptance_criteria: ['Works'], deterministic_checks: [],
        })),
      },
    };
    const responses: PlanApprovalDecision[] = [];
    const instance = render(React.createElement(TerminalInputContext.Provider, { value: bridge },
      React.createElement(SessionScreen, {
        workspace: inspectWorkspace(os.tmpdir()), sessionTitle: 'Plan review', mode: 'ORCHESTRATOR',
        effort: 'medium', effortOpen: false, supportedEfforts: ['medium'], entries: [
          { id: 'a1', role: 'assistant', text: 'TRANSCRIPT_BOTTOM\n'.repeat(50) },
        ], contextPercent: 0, costUsd: 0, termCols: cols, termRows: 24,
        slashCommands: [], workspaceFiles: [], pendingPlanApproval: request,
        orchestratorTree: createInitialTreeViewState({ runId: request.runId, mode: 'orchestrator', models: {} }),
        onResolvePlanApproval: (decision) => responses.push(decision),
        onSubmit: () => {}, onCycleMode: () => {}, onClearSession: () => {}, onAbortStream: () => {},
        onToggleActivity: () => {}, onToggleAllActivity: () => {}, onApplyEffort: () => {}, onCancelEffort: () => {},
      })), { stdin: bridge.inkStdin, stdout: stdout as unknown as NodeJS.WriteStream, debug: true });
    t.after(() => { instance.unmount(); bridge.dispose(); });
    await pause();
    assert.ok(frame.includes('REVIEW_START'));
    const seen = [frame];
    for (let i = 0; i < 70; i++) {
      stdin.write('\x1b[B');
      await pause();
      seen.push(frame);
    }
    assert.ok(seen.some((f) => f.includes('REVIEW_END')), 'Long warning tail must be reachable');
    assert.ok(seen.some((f) => f.includes('SECOND_REVIEWER_FINDING')), 'Every reviewer finding must be reachable');
    for (let i = 1; i <= 45; i++) {
      assert.ok(seen.some((f) => new RegExp(`PLAN_ROW_${i}(?!\\d)`).test(f)), `Plan row ${i} must be reachable`);
    }
    assert.ok(frame.includes('FINAL_PLAN_DETAIL'), 'Full PLAN.md tail must be reachable');
    assert.ok(frame.includes('Approve') && frame.includes('Cancel'), 'Decisions remain visible at bottom');
    assert.ok(frame.split('\n').length <= 24, 'Approval must fit terminal height');
    const bottom = frame;
    stdin.write('\x1b[B');
    await pause();
    assert.equal(frame, bottom, 'Down at bottom must clamp');
    for (let i = 0; i < 20; i++) { stdin.write('\x1b[5~'); await pause(); }
    assert.ok(frame.includes('REVIEW_START'));
    stdin.write('\x1b[6~');
    await pause();
    assert.ok(!frame.includes('REVIEW_START'), 'Page Down scrolls approval');
    for (let i = 0; i < 20; i++) { stdin.write('\x1b[5~'); await pause(); }
    stdin.write('\x1b[<65;20;10M');
    await pause();
    assert.ok(!frame.includes('REVIEW_START'), 'Wheel down scrolls approval');
    assert.ok(!frame.includes('↑ scrolled'), 'Wheel must not also scroll the transcript');
    stdin.write('\x1b[<64;20;10M');
    await pause();
    assert.ok(frame.includes('REVIEW_START'));
    assert.deepEqual(responses, [], 'Scrolling must not approve or cancel');
    stdin.write('r');
    await pause();
    const feedback = 'FEEDBACK_START ' + 'Show all checks and keep the original acceptance criteria. '.repeat(20) + 'FEEDBACK_END';
    stdin.write(feedback);
    await pause();
    assert.ok(frame.split('\n').length <= 24, 'Long revision feedback must fit terminal height');
    assert.ok(frame.includes('PLAN APPROVAL'), 'Plan header remains visible during revision');
    assert.ok(frame.includes('FEEDBACK_END'), 'Feedback editor follows the cursor');
    assert.ok(!frame.includes('FEEDBACK_START'), 'Feedback uses a bounded viewport');
    stdin.write('\r');
    await pause();
    assert.deepEqual(responses, [{ action: 'revise', feedback: feedback.trim() }]);
  });
}
