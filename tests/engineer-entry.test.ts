import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';
import React from 'react';
import { render } from 'ink';
import { getSlashCommands } from '../src/core/commands.js';
import { digest } from './fixtures/engineer-reader.js';
import { workspace } from './fixtures/engineer-reader.js';

const root = process.cwd();

test('compiled engineer run and resume are discoverable without replacing diagnostics', t => {
  const cwd = workspace(t);
  const compiled = process.env.ENGINEER_TEST_COMPILED === '1';
  const args = compiled ? [path.join(root, 'dist/index.js')] : ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), path.join(root, 'src/index.tsx')];
  const invoke = (...extra: string[]) => spawnSync(process.execPath, [...args, ...extra], {
    cwd, encoding: 'utf8', env: { ...process.env, ORTHOGON_HOME: path.join(cwd, 'state'),
      ORTHOGON_CONFIG_PATH: path.join(cwd, 'config.json') },
  });
  assert.match(invoke('--help').stdout, /\/engineer run/);
  fs.mkdirSync(path.join(cwd, 'input'));
  fs.writeFileSync(path.join(cwd, 'task.txt'), 'Required output: /Memo.txt\n');
  const diagnostic = invoke('/engineer', 'setup', 'input', 'diagnostic', 'task.txt');
  assert.equal(diagnostic.status, 0, diagnostic.stderr);
  assert.equal(JSON.parse(diagnostic.stdout).files, 0);
  const unknown = invoke('/engineer', 'resume', 'unknown');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown engineering run/);
});

test('CLI runs in the selected workspace, reopens the memo and renders persisted Hand-in through Ink', { timeout: 15000 }, async t => {
  const { readEngineerRun } = await import('../src/core/engineer/controller.js');
  const { EngineerModeScreen } = await import('../src/ui/screens/EngineerModeScreen.js');
  const cwd = workspace(t);
  fs.writeFileSync(path.join(cwd, 'task.txt'), 'Required output: /Memo.txt\n');
  const memo = 'An engineered result.\n';
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk.toString();
    const body = JSON.parse(data);
    const prefix = body.messages[0].content;
    const first = body.messages.length === 2;
    requests.push(prefix.split('\n')[0]);
    let content = 'Ready';
    let tool: [string, object] | undefined;
    if (prefix.startsWith('Safe draft.') && first)
      tool = ['engineer_draft', { action: 'write', path: '/Memo.txt', completion: 'complete', data: Buffer.from(memo).toString('base64') }];
    if (prefix.startsWith('Fresh-eyes check.')) {
      if (first) tool = ['engineer_review_output', { path: '/Memo.txt' }];
      else content = '{"findings":[]}';
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: tool ? { tool_calls: [{ id: 'fixture', type: 'function',
      function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : { content },
    finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const provider = { id: 'fixture', name: 'Fixture', kind: 'custom', baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
    apiKey: 'fixture', selectedModels: ['fixture-model'] };
  const home = path.join(cwd, 'state');
  const config = path.join(cwd, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ providers: [provider], activeModelKey: 'fixture::fixture-model' }));
  const args = process.env.ENGINEER_TEST_COMPILED === '1' ? [path.join(root, 'dist/index.js')]
    : ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), path.join(root, 'src/index.tsx')];
  const invoke = (...extra: string[]) => promisify(execFile)(process.execPath, [...args, '/engineer', ...extra], {
    cwd, env: { ...process.env, ORTHOGON_HOME: home, ORTHOGON_CONFIG_PATH: config },
  });
  const started = JSON.parse((await invoke('run', 'task.txt', '--output', 'delivered')).stdout);
  assert.equal(started.stage, 'done');
  assert.equal(started.manifest.status, 'passed');
  assert.equal(started.files[0].sha256, digest(memo));
  assert.equal(digest(fs.readFileSync(path.join(cwd, 'delivered/Memo.txt'))), digest(memo));
  const callCount = requests.length;
  assert.equal(callCount, 9);
  const reopened = JSON.parse((await invoke('resume', started.runId)).stdout);
  assert.deepEqual(reopened, started);
  assert.equal(requests.length, callCount);
  assert.equal(getSlashCommands(cwd).some(item => item.name === 'engineer'), true);
  assert.deepEqual(fs.readdirSync(path.join(cwd, 'delivered')), ['Memo.txt']);
  const saved = readEngineerRun(path.join(home, 'engineer-runs', started.runId));
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 40 });
  const stdin = Object.assign(new PassThrough(), { columns: 120, rows: 40, isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let frame = '';
  stdout.on('data', chunk => { frame += chunk.toString(); });
  const screen = render(React.createElement(EngineerModeScreen, { view: { state: saved, runId: started.runId, running: false },
    onClose() {}, onCancel() {} }), { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false });
  t.after(() => screen.unmount());
  assert.match(frame, /Lab mode.*Hand-in check.*Thinking none/);
  assert.match(frame, /Unchecked rules 0.*Failed rules 0.*Open findings 0/);
  assert.match(frame, /Hand-in passed.*0 outstanding/);
  assert.ok(frame.includes(path.join(cwd, 'delivered/Memo.txt')));
  screen.unmount();

  const { App } = await import('../src/App.js');
  const { loadConfig } = await import('../src/core/config.js');
  const { inspectWorkspace } = await import('../src/core/workspace.js');
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries({ ORTHOGON_HOME: home, ORTHOGON_CONFIG_PATH: config, ORTHOGON_PRICING_OFFLINE: '1' })) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  const composerIn = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const composerOut = Object.assign(new PassThrough(), { columns: 120, rows: 40 });
  let ui = '';
  composerOut.on('data', chunk => { ui += chunk.toString(); });
  const app = render(React.createElement(App, { workspace: inspectWorkspace(cwd), initialConfig: loadConfig(), skipSplash: true }),
    { stdout: composerOut as never, stdin: composerIn as never, debug: true, exitOnCtrlC: false });
  t.after(() => {
    app.unmount();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const waitFor = async (needle: string) => {
    for (let loop = 0; loop < 100 && !ui.includes(needle); loop++) await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(ui.includes(needle), 'Missing screen text ' + needle);
  };
  await new Promise(resolve => setTimeout(resolve, 75));
  composerIn.write('/engi');
  await waitFor('Run or reopen an engineering job');
  composerIn.write('\t');
  await new Promise(resolve => setTimeout(resolve, 75));
  composerIn.write('run task.txt --output composer-output');
  await new Promise(resolve => setTimeout(resolve, 75));
  composerIn.write('\r');
  await waitFor('Hand-in passed');
  assert.equal(digest(fs.readFileSync(path.join(cwd, 'composer-output/Memo.txt'))), digest(memo));
});
