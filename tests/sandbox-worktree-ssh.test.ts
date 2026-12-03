import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDefaultPermissionConfig,
  createEmptyConfig,
  loadConfig,
  saveConfig,
  setSandboxMode,
} from '../src/core/config.js';
import { createPermissionSessionState, evaluatePermission } from '../src/core/permissions.js';
import { buildSandboxedSpawn } from '../src/core/sandbox.js';
import { buildSshBaseArgs, SshWorkspaceClient } from '../src/core/sshTransport.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import { createSshWorkspaceInfo } from '../src/core/workspace.js';

test('buildSandboxedSpawn builds bwrap, sandbox-exec, docker, and restricted-env commands cleanly', () => {
  const lin = buildSandboxedSpawn('echo ok', '/repo', 'auto', {
    platform: 'linux',
    hasBwrap: true,
    hasSandboxExec: false,
    hasDocker: true,
    recommendedBackend: 'bwrap',
  });
  assert.equal(lin.backend, 'bwrap');
  assert.equal(lin.exe, 'bwrap');
  assert.ok(lin.args.includes('--ro-bind'));

  const mac = buildSandboxedSpawn('echo ok', '/repo', 'auto', {
    platform: 'darwin',
    hasBwrap: false,
    hasSandboxExec: true,
    hasDocker: false,
    recommendedBackend: 'sandbox-exec',
  });
  assert.equal(mac.backend, 'sandbox-exec');
  assert.equal(mac.exe, 'sandbox-exec');

  const dkr = buildSandboxedSpawn('npm test', '/repo', 'docker', {
    platform: 'win32',
    hasBwrap: false,
    hasSandboxExec: false,
    hasDocker: true,
    recommendedBackend: 'windows-restricted',
  });
  assert.equal(dkr.backend, 'docker');
  assert.equal(dkr.exe, 'docker');
  assert.ok(dkr.args.includes('/workspace'));

  const prevSecret = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-secret-value';
  try {
    const winRestricted = buildSandboxedSpawn('Write-Host hi', 'C:\\repo', 'auto', {
      platform: 'win32',
      hasBwrap: false,
      hasSandboxExec: false,
      hasDocker: false,
      recommendedBackend: 'windows-restricted',
    });
    assert.equal(winRestricted.backend, 'windows-restricted');
    assert.equal(winRestricted.env.OPENAI_API_KEY, undefined);
    assert.equal(winRestricted.env.ORTHOGON_SANDBOX_ROOT, path.resolve('C:\\repo'));
  } finally {
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevSecret;
  }
});

test('setSandboxMode persists across loadConfig/saveConfig', () => {
  const prevCfg = process.env.ORTHOGON_CONFIG_PATH;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-sbxcfg-'));
  process.env.ORTHOGON_CONFIG_PATH = path.join(tmp, 'config.json');
  try {
    const cfg = setSandboxMode(createEmptyConfig(), 'auto');
    saveConfig(cfg);
    const loaded = loadConfig();
    assert.equal(loaded.permissions.sandboxMode, 'auto');
  } finally {
    if (prevCfg === undefined) delete process.env.ORTHOGON_CONFIG_PATH;
    else process.env.ORTHOGON_CONFIG_PATH = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktree_create, worktree_list, and worktree_remove manage real git worktrees', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-wt-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const reg = createDefaultToolRegistry();
    const ctx = {
      workspaceCwd: repo,
      isSshWorkspace: false,
      sessionId: 's-wt',
      mode: 'CODE' as const,
      signal: new AbortController().signal,
      fileState: new FileStateCache(10),
    };

    const cr = await reg.get('worktree_create')!.execute({ name: 'feat-iso' }, ctx);
    assert.equal(cr.isError, undefined, cr.output);
    assert.ok(cr.output.includes('feat-iso'));

    const ls = await reg.get('worktree_list')!.execute({}, ctx);
    assert.equal(ls.isError, undefined);
    assert.ok(ls.output.includes('feat-iso'));

    const wtDir = path.join(root, 'repo-feat-iso');
    assert.equal(fs.existsSync(wtDir), true);

    const rm = await reg.get('worktree_remove')!.execute({ path: wtDir }, ctx);
    assert.equal(rm.isError, undefined, rm.output);
    assert.equal(fs.existsSync(wtDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

test('SSH transport args, probe workspace info, and permission gate behave correctly', async () => {
  const target = {
    user: 'dev',
    host: '10.0.0.5',
    port: 2222,
    remotePath: '/srv/app',
    authMethod: 'key' as const,
    identityFile: '~/.ssh/id_ed25519',
  };
  const args = buildSshBaseArgs(target);
  assert.ok(args.includes('-p'));
  assert.ok(args.includes('2222'));
  assert.ok(args.includes('-i'));
  assert.ok(args.includes('dev@10.0.0.5'));

  const client = new SshWorkspaceClient(target);
  assert.equal(client.resolveRemotePath('src/main.ts'), '/srv/app/src/main.ts');
  assert.equal(client.resolveRemotePath('/etc/hosts'), '/etc/hosts');

  const wsInfo = createSshWorkspaceInfo(target, {
    remoteCwd: '/srv/app',
    gitBranch: 'feature/ssh',
    isGitRepo: true,
    fileCount: 42,
  });
  assert.equal(wsInfo.gitBranch, 'feature/ssh');
  assert.equal(wsInfo.isGitRepo, true);
  assert.equal(wsInfo.fileCount, 42);

  const reg = createDefaultToolRegistry();
  const readTool = reg.get('read')!;
  const permNoClient = await evaluatePermission({
    tool: readTool,
    input: { path: 'src/main.ts' },
    ctx: {
      workspaceCwd: wsInfo.cwd,
      isSshWorkspace: true,
      sessionId: 's-ssh',
      mode: 'CODE',
      signal: new AbortController().signal,
      fileState: new FileStateCache(10),
    },
    config: createDefaultPermissionConfig(),
    sessionState: createPermissionSessionState(),
    recentHistory: [],
  });
  assert.equal(permNoClient.behavior, 'deny');

  const permWithClient = await evaluatePermission({
    tool: readTool,
    input: { path: 'src/main.ts' },
    ctx: {
      workspaceCwd: wsInfo.cwd,
      isSshWorkspace: true,
      sshClient: client,
      sessionId: 's-ssh',
      mode: 'CODE',
      signal: new AbortController().signal,
      fileState: new FileStateCache(10),
    },
    config: createDefaultPermissionConfig(),
    sessionState: createPermissionSessionState(),
    recentHistory: [],
  });
  assert.equal(permWithClient.behavior, 'allow');
});
