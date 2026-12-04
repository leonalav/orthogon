import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import React from 'react';
import { render } from 'ink';
import { App } from '../src/App.js';
import { createEmptyConfig } from '../src/core/config.js';
import { parseCliArgs, resolveCliSessionIntent } from '../src/core/cliArgs.js';
import { createNewSession, loadSession, saveSession } from '../src/core/sessions.js';
import { inspectWorkspace } from '../src/core/workspace.js';

const delay = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay();
  }
  assert.ok(predicate(), 'Expected state was not reached');
}

test('switching a chat workspace persists the new directory and reload restores it from another launch folder', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-workspace-session-'));
  const launch = path.join(root, 'orthogon');
  const target = path.join(root, 'orthotest');
  fs.mkdirSync(launch);
  fs.mkdirSync(target);
  const previousCwd = process.cwd();
  const previousEnv = { ...process.env };
  process.env.ORTHOGON_HOME = path.join(root, 'home');
  process.env.ORTHOGON_CONFIG_PATH = path.join(root, 'config.json');
  process.env.ORTHOGON_PRICING_OFFLINE = '1';
  const instances: ReturnType<typeof render>[] = [];
  t.after(async () => {
    for (const instance of instances) instance.unmount();
    process.chdir(previousCwd);
    for (const key of ['ORTHOGON_HOME', 'ORTHOGON_CONFIG_PATH', 'ORTHOGON_PRICING_OFFLINE']) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    await delay(100);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const session = saveSession({
    ...createNewSession({ workspacePath: launch }),
    entries: [{ id: 'u1', role: 'user' as const, text: 'Work in this folder' }],
  });
  const config = createEmptyConfig();
  config.recentWorkspaces = [{ kind: 'local', path: target }];
  const open = () => {
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {},
    });
    const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 30 });
    let output = '';
    stdout.on('data', (chunk) => { output += chunk.toString(); });
    const instance = render(React.createElement(App, {
      workspace: inspectWorkspace(launch), initialConfig: config,
      initialSessionId: session.id, skipSplash: true,
    }), { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream });
    instances.push(instance);
    return { stdin, instance, output: () => output };
  };
  process.chdir(launch);
  const first = open();
  await until(() => first.output().includes('Work in this folder'));
  first.stdin.write('/workspace');
  await delay();
  first.stdin.write('\r');
  await until(() => first.output().includes('Recent Workspaces'));
  first.stdin.write('\x1b[B');
  await delay();
  first.stdin.write('\x1b[B');
  await delay();
  first.stdin.write('\r');
  await until(() => process.cwd() === target);
  await until(() => loadSession(session.id)?.workspacePath === target);
  first.instance.unmount();
  await delay();
  process.chdir(launch);
  const second = open();
  await until(() => second.output().includes('Work in this folder'));
  assert.equal(process.cwd(), target);
});

test('startup opens the last selected local workspace and falls back when it no longer exists', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-startup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launch = path.join(root, 'launch-folder');
  const target = path.join(root, 'remembered-project');
  fs.mkdirSync(launch);
  fs.mkdirSync(target);
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    ...createEmptyConfig(), recentWorkspaces: [{ kind: 'local', path: target }],
  }));
  const preview = () => execFileSync(process.execPath, [
    '--import', new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).href,
    fileURLToPath(new URL('../src/index.tsx', import.meta.url)), '--preview', 'fresh', '--cols', '140',
  ], { cwd: launch, encoding: 'utf8', env: {
    ...process.env, ORTHOGON_CONFIG_PATH: configPath, ORTHOGON_HOME: path.join(root, 'home'),
  } });
  assert.ok(preview().includes('remembered-project'), 'Startup must restore the selected project');
  fs.rmdirSync(target);
  assert.ok(preview().includes('launch-folder'), 'An absent remembered directory must fall back to the launch folder');
});

test('continue matches an absolute saved workspace to its home-shortened display path', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-workspace-match-'));
  const previous = process.env.ORTHOGON_HOME;
  process.env.ORTHOGON_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const original = saveSession({
    ...createNewSession({ workspacePath: path.join(os.homedir(), 'my-project') }),
    entries: [{ id: 'u1', role: 'user' as const, text: 'Original' }],
  });
  await delay(10);
  saveSession({
    ...createNewSession({ workspacePath: path.join(root, 'other-project') }),
    entries: [{ id: 'u2', role: 'user' as const, text: 'Other' }],
  });
  assert.equal(resolveCliSessionIntent(parseCliArgs(['-c']), '~/my-project').initialSessionId, original.id);
});
