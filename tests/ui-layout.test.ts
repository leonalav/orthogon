import assert from 'node:assert/strict';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import React from 'react';
import { render } from 'ink';
import { createEmptyFileHistoryState } from '../src/core/fileHistory.js';
import { inspectWorkspace } from '../src/core/workspace.js';
import { CommandPalette } from '../src/ui/components/CommandPalette.js';
import {
  deleteSpawnedTokenAtCursor,
  detectTrigger,
  filterCommandsForTrigger,
  moveCursorVertical,
  tokenizeInlineHighlights,
  wrapComposerLines,
} from '../src/ui/components/Composer.js';
import { renderStaticPreview } from '../src/ui/preview.js';
import { SessionScreen, type SessionScreenProps } from '../src/ui/screens/SessionScreen.js';

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

async function renderSessionCustom(
  cols: number,
  rows: number,
  overrides: Partial<SessionScreenProps>,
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

  const baseProps: SessionScreenProps = {
    workspace: inspectWorkspace(os.tmpdir()),
    sessionTitle: 'Layout Regression',
    mode: 'CODE',
    effort: 'medium',
    effortOpen: false,
    supportedEfforts: ['auto', 'low', 'medium', 'high'],
    entries: [
      { id: 'u1', role: 'user', text: 'Inspect codebase', turnKind: 'prompt' },
      {
        id: 'a1',
        role: 'assistant',
        text: 'Done inspecting.',
        activity: { summary: 'Read 11 · Searched 4', totalDuration: '34.1s', steps: [] },
        activityCollapsed: true,
      },
    ],
    contextPercent: 12,
    costUsd: 0.01,
    termCols: cols,
    termRows: rows,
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
    ...overrides,
  };

  const inst = render(React.createElement(SessionScreen, baseProps), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
  });

  await new Promise((r) => setTimeout(r, 80));
  inst.unmount();
  return stripAnsi(lastChunk);
}

async function renderSessionFrame(cols: number, rows: number, replyText: string): Promise<string> {
  return renderSessionCustom(cols, rows, {
    entries: [
      { id: 'u1', role: 'user', text: 'Inspect codebase', turnKind: 'prompt' },
      {
        id: 'a1',
        role: 'assistant',
        text: replyText,
        activity: { summary: 'Read 11 · Searched 4', totalDuration: '34.1s', steps: [] },
        activityCollapsed: true,
      },
    ],
  });
}

test('SessionScreen keeps Composer and StatusBar uncrushed and formats Markdown on long replies', async () => {
  const longMd = [
    '### What it does',
    '',
    ...Array.from({ length: 35 }, (_, i) => `- Line ${i + 1}: **Bold item** with *italic* and \`code.ts\`.`),
  ].join('\n');

  for (const [cols, rows] of [
    [120, 26],
    [80, 24],
  ] as const) {
    const plain = await renderSessionFrame(cols, rows, longMd);
    const lines = plain.split('\n');
    assert.ok(lines.length < rows, `Expected frame height < ${rows}, got ${lines.length}`);
    assert.ok(plain.includes('[CODE]'), `Expected [CODE] composer prompt visible at ${cols}x${rows}`);
    assert.ok(plain.includes('% ctx'), `Expected StatusBar visible at ${cols}x${rows}`);
    assert.ok(plain.includes('Line 35:'), `Expected newest line visible at bottom at ${cols}x${rows}`);
    assert.ok(!plain.includes('**Bold item**'), 'Expected bold markdown markers to be stripped');
    assert.ok(!plain.includes('### What it does'), 'Expected heading ### markers to be stripped');
  }
});

test('SessionScreen keeps RevertBar, CopyBar, Composer, and StatusBar uncrushed at 80x24 and supports seedPrompt', async () => {
  const ws = inspectWorkspace(os.tmpdir());
  const revertPlain = await renderSessionCustom(80, 24, {
    revertState: {
      sessionId: 'sess_preview',
      fileHistory: createEmptyFileHistoryState(),
    },
    onRevertExecute: async () => {},
    onCancelRevert: () => {},
  });
  const revertLines = revertPlain.split('\n');
  assert.ok(revertLines.length < 24, `Expected RevertBar frame < 24 rows, got ${revertLines.length}`);
  assert.ok(revertPlain.includes('REVERT'), 'Expected REVERT panel visible');
  assert.ok(revertPlain.includes('(current)'), 'Expected (current) option visible');
  assert.ok(revertPlain.includes('[CODE]'), 'Expected Composer visible under RevertBar');
  assert.ok(revertPlain.includes('% ctx'), 'Expected StatusBar visible under RevertBar');

  const manyBlocks = Array.from({ length: 10 }, (_, i) => ({
    code: `const x${i} = ${i};`,
    lang: 'ts',
    lineCount: 1,
    previewLine: `const x${i} = ${i};`,
  }));
  const copyPlain = await renderSessionCustom(80, 24, {
    copyState: {
      fullText: 'Response with 10 blocks',
      codeBlocks: manyBlocks,
      messageAge: 0,
    },
    onCopyExecute: async () => {},
    onCancelCopy: () => {},
  });
  const copyLines = copyPlain.split('\n');
  assert.ok(copyLines.length < 24, `Expected CopyBar frame < 24 rows, got ${copyLines.length}`);
  assert.ok(copyPlain.includes('COPY'), 'Expected COPY panel visible');
  assert.ok(copyPlain.includes('Full response'), 'Expected Full response option visible');
  assert.ok(copyPlain.includes('[CODE]'), 'Expected Composer visible under CopyBar');
  assert.ok(copyPlain.includes('% ctx'), 'Expected StatusBar visible under CopyBar');

  const seededPlain = await renderSessionCustom(80, 24, {
    seedPrompt: { text: 'Refined prompt', nonce: 1 },
  });
  assert.ok(seededPlain.includes('Refined prompt'), 'Expected seedPrompt to populate Composer');

  for (const view of ['revert', 'copy'] as const) {
    const frame = stripAnsi(renderStaticPreview(view, ws, 80, 'gpt-6.1-terra', 0, 'medium'));
    assert.ok(frame.includes(view.toUpperCase()), `Expected preview "${view}" header`);
    for (const line of frame.split('\n')) {
      assert.ok(line.length <= 80, `Preview "${view}" line exceeded 80 chars (${line.length}): ${line}`);
    }
  }
});

test('CommandPalette never wraps long skill names across lines and detectTrigger supports mid-query / and @', async () => {
  // 1. Mid-query slash and @ triggers
  const midSlash = detectTrigger({ value: 'Restore the /supe', cursor: 17 });
  assert.ok(midSlash, 'Expected mid-query / trigger');
  assert.equal(midSlash?.mode, 'slash');
  assert.equal(midSlash?.query, 'supe');
  assert.equal(midSlash?.replaceStart, 12);
  assert.equal(midSlash?.replaceEnd, 17);

  const midSlashEmpty = detectTrigger({ value: 'Restore the /', cursor: 13 });
  assert.equal(midSlashEmpty?.mode, 'slash');
  assert.equal(midSlashEmpty?.query, '');
  assert.equal(midSlashEmpty?.replaceStart, 12);

  const midAt = detectTrigger({ value: 'Check @src/app', cursor: 14 });
  assert.equal(midAt?.mode, 'file');
  assert.equal(midAt?.query, 'src/app');
  assert.equal(midAt?.replaceStart, 6);

  // 2. CommandPalette with long skill names at 80 cols must not wrap or collide with SKILL
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
  stdout.columns = 80;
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
  let lastChunk = '';
  stdout.on('data', (c: Buffer) => {
    lastChunk = c.toString('utf8');
  });

  const inst = render(
    React.createElement(CommandPalette, {
      mode: 'slash',
      query: 'supe',
      selectedIndex: 0,
      width: 80,
      maxRows: 6,
      slashItems: [
        {
          name: 'using-superpowers',
          category: 'SKILL',
          description: 'Use when starting any conversation - establishes how to find and use skills',
          accentColor: '#67E8F9',
        },
        {
          name: 'diagnosing-superpowers',
          category: 'SKILL',
          description: 'Use when a superpowers session went wrong and your human partner wants to know why',
          accentColor: '#67E8F9',
        },
      ],
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
    },
  );
  await new Promise((r) => setTimeout(r, 80));
  inst.unmount();
  const plain = stripAnsi(lastChunk);
  const lines = plain.split('\n').filter((l) => l.trim().length > 0);
  // Top border + 2 command rows + bottom border = exactly 4 lines (no wrapped overflow lines)
  assert.equal(lines.length, 4, `Expected 4 palette lines without wrapping, got ${lines.length}:\n${plain}`);
  assert.equal(plain.includes('SKILL') && !plain.includes('superpSKILL'), true, 'Expected command name not to collide with SKILL');
});

test('mid-query slash excludes CONFIG/MODE/SESSION, highlights spawned tokens, and deletes them in bulk', () => {
  const sampleCmds = [
    { name: 'configure', category: 'CONFIG' as const, description: 'cfg', accentColor: '#7DD3FC' },
    { name: 'plan', category: 'MODE' as const, description: 'mode', accentColor: '#A5B4FC' },
    { name: 'revert', category: 'SESSION' as const, description: 'sess', accentColor: '#94A3B8' },
    { name: 'using-superpowers', category: 'SKILL' as const, description: 'skill', accentColor: '#67E8F9' },
    { name: 'context7', category: 'MCP' as const, description: 'mcp', accentColor: '#38BDF8' },
  ];

  // Start-of-line keeps all categories
  assert.equal(filterCommandsForTrigger(sampleCmds, '', 0).length, 5);
  // Mid-query excludes CONFIG, MODE, SESSION -> only SKILL and MCP remain
  const midFiltered = filterCommandsForTrigger(sampleCmds, '', 8);
  assert.deepEqual(
    midFiltered.map((c) => c.name),
    ['using-superpowers', 'context7'],
  );

  // Highlighting spawned artifacts and skills
  const spawned = new Set(['@logo/1.png', '/using-superpowers']);
  const segs = tokenizeInlineHighlights('Use /using-superpowers on @logo/1.png now', spawned);
  assert.deepEqual(
    segs.filter((s) => s.highlight).map((s) => s.text),
    ['/using-superpowers', '@logo/1.png'],
  );

  // Bulk deletion on Backspace at end of spawned token (with or without trailing space)
  const del1 = deleteSpawnedTokenAtCursor(
    { value: 'Check @logo/1.png ', cursor: 'Check @logo/1.png '.length },
    spawned,
  );
  assert.deepEqual(del1, { value: 'Check ', cursor: 6 });

  const del2 = deleteSpawnedTokenAtCursor(
    { value: 'Use /using-superpowers', cursor: 'Use /using-superpowers'.length },
    spawned,
  );
  assert.deepEqual(del2, { value: 'Use ', cursor: 4 });

  // Plain words are NOT bulk-deleted
  const delPlain = deleteSpawnedTokenAtCursor(
    { value: 'hello world', cursor: 11 },
    spawned,
  );
  assert.equal(delPlain, null);
});

test('Composer wraps long queries into multiple lines and supports vertical cursor navigation', async () => {
  const longQuery =
    'on the image above, build me the preview of a mobile app serving as something that would control an Orthogonalis coding agent';
  const wrapped = wrapComposerLines(longQuery, longQuery.length, 32);
  assert.ok(wrapped.lines.length >= 4, `Expected >=4 wrapped lines, got ${wrapped.lines.length}`);
  for (const line of wrapped.lines) {
    assert.ok(line.text.length <= 32, `Line exceeded maxWidth: "${line.text}"`);
  }
  assert.equal(wrapped.lines.map((l) => l.text).join(''), longQuery);
  assert.equal(wrapped.cursorLineIdx, wrapped.lines.length - 1);

  // Explicit newlines and empty lines
  const withNewlines = wrapComposerLines('first line\n\nthird line', 11, 30);
  assert.equal(withNewlines.lines.length, 3);
  assert.equal(withNewlines.lines[1].text, '');
  assert.equal(withNewlines.cursorLineIdx, 1);
  assert.equal(withNewlines.localCursor, 0);

  // Vertical cursor movement stays within lines until reaching top/bottom
  const up = moveCursorVertical(wrapped.lines, wrapped.cursorLineIdx, 4, -1);
  assert.ok(up !== null && up < longQuery.length);
  assert.equal(moveCursorVertical(wrapped.lines, 0, 2, -1), null);
  assert.equal(moveCursorVertical(wrapped.lines, wrapped.lines.length - 1, 2, 1), null);

  // Rendered SessionScreen shows full long seedPrompt wrapped instead of horizontally clipped
  const workspace = await inspectWorkspace(process.cwd());
  const seeded = await renderSessionCustom(80, 24, {
    workspace,
    seedPrompt: { text: longQuery, nonce: 1 },
  });
  const seededPlain = stripAnsi(seeded);
  assert.ok(seededPlain.includes('on the image above'), 'Expected start of long query to remain visible');
  assert.ok(seededPlain.includes('Orthogonalis coding agent'), 'Expected end of long query to remain visible');
});

test('Composer compresses very long pasted text to show head + [Pasted text +XX lines] and expands in full on Ctrl+O', async () => {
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

  let lastChunk = '';
  stdout.on('data', (c: Buffer) => {
    lastChunk = c.toString('utf8');
  });

  const longPaste = Array.from(
    { length: 14 },
    (_, i) => `Line ${i + 1}: requirement details for job scheduler`,
  ).join('\n');

  const inst = render(
    React.createElement(SessionScreen, {
      workspace: inspectWorkspace(os.tmpdir()),
      sessionTitle: 'Paste Compress Test',
      mode: 'ORCHESTRATOR',
      effort: 'medium',
      effortOpen: false,
      supportedEfforts: ['auto', 'low', 'medium', 'high'],
      entries: [{ id: 'u1', role: 'user', text: 'hi', turnKind: 'prompt' }],
      contextPercent: 0,
      costUsd: 0,
      termCols: 100,
      termRows: 30,
      slashCommands: [],
      workspaceFiles: [],
      seedPrompt: { text: longPaste, nonce: 42 },
      onSubmit: () => {},
      onCycleMode: () => {},
      onClearSession: () => {},
      onAbortStream: () => {},
      onToggleActivity: () => {},
      onToggleAllActivity: () => {},
      onApplyEffort: () => {},
      onCancelEffort: () => {},
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
    },
  );

  await new Promise((r) => setTimeout(r, 90));
  const compressed = stripAnsi(lastChunk);
  assert.ok(compressed.includes('Line 1: requirement details'), 'Expected head of pasted text visible');
  assert.ok(compressed.includes('[Pasted text +12 lines]'), `Expected compressed badge, got:\n${compressed}`);
  assert.ok(compressed.includes('Ctrl+O to expand'), 'Expected Ctrl+O expand hint');
  assert.ok(!compressed.includes('Line 14: requirement details'), 'Tail should be collapsed before Ctrl+O');

  // Press Ctrl+O (\x0f) to expand in full
  stdin.write('\x0f');
  await new Promise((r) => setTimeout(r, 90));
  const expanded = stripAnsi(lastChunk);
  assert.ok(expanded.includes('Line 1: requirement details'), 'Expected head still visible when expanded');
  assert.ok(expanded.includes('Line 14: requirement details'), 'Expected full tail visible when expanded');
  assert.ok(expanded.includes('[Expanded · 14 lines · Ctrl+O to collapse]'));

  inst.unmount();
});

test('Composer preserves 100% of head and tail when multi-line paste arrives as rapid consecutive chunks', async () => {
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

  let lastChunk = '';
  stdout.on('data', (c: Buffer) => {
    lastChunk = c.toString('utf8');
  });

  const submitted: string[] = [];
  const inst = render(
    React.createElement(SessionScreen, {
      workspace: inspectWorkspace(os.tmpdir()),
      sessionTitle: 'Multi-Chunk Paste',
      mode: 'ORCHESTRATOR',
      effort: 'medium',
      effortOpen: false,
      supportedEfforts: ['auto', 'low', 'medium', 'high'],
      entries: [{ id: 'u1', role: 'user', text: 'start', turnKind: 'prompt' }],
      contextPercent: 0,
      costUsd: 0,
      termCols: 100,
      termRows: 30,
      slashCommands: [],
      workspaceFiles: [],
      onSubmit: (v) => submitted.push(v),
      onCycleMode: () => {},
      onClearSession: () => {},
      onAbortStream: () => {},
      onToggleActivity: () => {},
      onToggleAllActivity: () => {},
      onApplyEffort: () => {},
      onCancelEffort: () => {},
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
    },
  );

  await new Promise((r) => setTimeout(r, 60));
  // Rapid multi-chunk burst in the same tick (previously dropped earlier chunks due to stale closure)
  stdin.write('/orchestrator Build a Python job queue ');
  stdin.write('with priority scheduling, deterministic clock, ');
  stdin.write('and full pytest suite.');
  await new Promise((r) => setTimeout(r, 80));

  const rendered = stripAnsi(lastChunk);
  assert.ok(rendered.includes('/orchestrator Build a Python'), 'Expected head preserved across multi-chunk paste');
  assert.ok(rendered.includes('and full pytest suite.'), 'Expected tail preserved across multi-chunk paste');

  stdin.write('\r');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    submitted[0],
    '/orchestrator Build a Python job queue with priority scheduling, deterministic clock, and full pytest suite.',
  );

  inst.unmount();
});

test('SessionScreen compresses long submitted You prompt to keep head visible above OrchestratorTreePanel', async () => {
  const longSubmitted = [
    '/orchestrator 1. Build SQLite job queue with priority ordering',
    '2. Add deterministic clock parameter',
    '3. Add CLI commands add/get/list/update/cancel/claim/complete/fail',
    '4. Support --json output on all commands',
    '5. Write thorough pytest suite covering CRUD and transitions',
    '6. Ensure clean error handling and exit codes',
  ].join('\n');

  const out = await renderSessionCustom(100, 30, {
    entries: [
      { id: 'u1', role: 'user', text: longSubmitted, turnKind: 'command' },
    ],
  });

  assert.ok(out.includes('1. Build SQLite job queue'), 'Expected head of submitted You prompt visible');
  assert.ok(out.includes('[Pasted text +'), 'Expected compressed badge on long submitted You prompt');
});
