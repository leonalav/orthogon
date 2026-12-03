import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_MARKETPLACES,
  getEnabledInstalledSkills,
  getEnabledMcpServers,
} from '../src/core/customize.js';
import {
  discoverExternalIntegrations,
  integrateExternalItems,
  parseCodexTomlMcpServers,
  stripJsoncComments,
} from '../src/core/externalDiscovery.js';
import { createDefaultPermissionConfig } from '../src/core/config.js';
import { classifyMcpError, expandEnvTemplate, McpRuntimeManager } from '../src/core/mcpClient.js';
import { ToolRegistry } from '../src/core/tools/registry.js';
import { FileStateCache } from '../src/core/tools/fileState.js';

function withIsolatedOrthogonHome(t: test.TestContext): { home: string; ws: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-ext-'));
  const home = path.join(root, 'home');
  const orthoHome = path.join(root, 'ortho-home');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(orthoHome, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const prevHome = process.env.ORTHOGON_HOME;
  process.env.ORTHOGON_HOME = orthoHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { home, ws };
}

test('DEFAULT_MARKETPLACES has zero hardcoded entries and externalDiscovery scans Claude, Codex, Cursor, Gemini, OpenCode', (t) => {
  assert.equal(DEFAULT_MARKETPLACES.length, 0);

  const { home, ws } = withIsolatedOrthogonHome(t);

  // 1. Claude Code (~/.claude/plugins/installed_plugins.json + ~/.claude.json + ~/.claude/skills)
  const claudePluginDir = path.join(home, '.claude', 'plugins', 'cache', 'demo-plugin');
  fs.mkdirSync(path.join(claudePluginDir, 'skills', 'claude-audit'), { recursive: true });
  fs.writeFileSync(
    path.join(claudePluginDir, 'skills', 'claude-audit', 'SKILL.md'),
    '---\nname: claude-audit\ndescription: Audit code changes\n---\nCheck everything.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(claudePluginDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { claude_plugin_mcp: { command: 'node', args: ['srv.js'] } } }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: { 'demo@official': [{ installPath: claudePluginDir }] },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { claude_root_mcp: { command: 'npx', args: ['-y', 'demo'] } } }),
    'utf8',
  );

  // 2. Codex (~/.codex/config.toml + ~/.codex/skills)
  fs.mkdirSync(path.join(home, '.codex', 'skills', 'codex-helper'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.codex', 'skills', 'codex-helper', 'SKILL.md'),
    '---\nname: codex-helper\ndescription: Codex workflow helper\n---\nRun codex steps.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(home, '.codex', 'config.toml'),
    [
      '[mcp_servers.node_repl]',
      'command = "node"',
      'args = ["--experimental-repl"]',
      '[mcp_servers.node_repl.env]',
      'FOO = "bar"',
      '',
      '[mcp_servers.remote_api]',
      'url = "https://mcp.example.com/mcp"',
      'bearer_token_env_var = "MY_API_KEY"',
      '[mcp_servers.remote_api.http_headers]',
      'X-Custom = "1"',
    ].join('\n'),
    'utf8',
  );

  // 3. Cursor (~/.cursor/mcp.json + skills)
  fs.mkdirSync(path.join(home, '.cursor', 'skills', 'cursor-fix'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { cursor_mcp: { command: 'uvx', args: ['demo'] } } }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(home, '.cursor', 'skills', 'cursor-fix', 'SKILL.md'),
    '---\nname: cursor-fix\ndescription: Fix Cursor lints\n---\nDo fix.\n',
    'utf8',
  );

  // 4. Gemini (~/.gemini/config/plugins/<name>/skills + .mcp.json)
  const gemPlug = path.join(home, '.gemini', 'config', 'plugins', 'gem-ext');
  fs.mkdirSync(path.join(gemPlug, 'skills', 'gem-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(gemPlug, 'skills', 'gem-skill', 'SKILL.md'),
    '---\nname: gem-skill\ndescription: Gemini helper\n---\nHelp.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(gemPlug, '.mcp.json'),
    JSON.stringify({ mcpServers: { gem_mcp: { url: 'https://gem.example/mcp' } } }),
    'utf8',
  );

  // 5. OpenCode (~/.config/opencode/opencode.jsonc + skills)
  fs.mkdirSync(path.join(home, '.config', 'opencode', 'skills', 'oc-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.config', 'opencode', 'skills', 'oc-skill', 'SKILL.md'),
    '---\nname: oc-skill\ndescription: OpenCode helper\n---\nHelp.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(home, '.config', 'opencode', 'opencode.jsonc'),
    `{\n  // JSONC comment & URL string preservation\n  "mcp": {\n    "oc_local": { "type": "local", "command": ["node", "oc.js"] },\n    "oc_remote": { "type": "remote", "url": "https://oc.example/mcp" }\n  }\n}\n`,
    'utf8',
  );

  const stripped = stripJsoncComments('{ "u": "https://a.b//c" // drop\n }');
  assert.equal(JSON.parse(stripped).u, 'https://a.b//c');

  const tomlMcps = parseCodexTomlMcpServers(
    fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'),
  );
  assert.equal((tomlMcps.node_repl as { command: string }).command, 'node');
  assert.equal(
    (tomlMcps.remote_api as { headers: Record<string, string> }).headers.Authorization,
    'Bearer ${MY_API_KEY}',
  );

  const discovered = discoverExternalIntegrations({ homeDir: home, workspaceCwd: ws });
  const sources = new Set(discovered.map((d) => d.source));
  assert.ok(sources.has('claude-code'));
  assert.ok(sources.has('codex'));
  assert.ok(sources.has('cursor'));
  assert.ok(sources.has('gemini'));
  assert.ok(sources.has('opencode'));

  const result = integrateExternalItems(discovered);
  assert.ok(result.mcpCount >= 6);
  assert.ok(result.skillCount >= 5);

  const enabledSkills = getEnabledInstalledSkills();
  assert.ok(enabledSkills.some((s) => s.slug === 'claude-audit'));
  assert.ok(enabledSkills.some((s) => s.slug === 'codex-helper'));

  const enabledMcps = getEnabledMcpServers();
  assert.ok('node_repl' in enabledMcps);
  assert.ok('remote_api' in enabledMcps);
  assert.ok('oc_remote' in enabledMcps);

  const rescanned = discoverExternalIntegrations({ homeDir: home, workspaceCwd: ws });
  assert.ok(rescanned.every((d) => d.alreadyIntegrated));
});

test('McpRuntimeManager connects stdio & HTTP MCP servers, executes tools via ToolRegistry, and formats auth errors neatly', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-mcp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Inline Node stdio MCP server (Content-Length framed JSON-RPC 2.0)
  const stdioScript = path.join(tmp, 'echo-mcp.mjs');
  fs.writeFileSync(
    stdioScript,
    `
let buf = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
  process.stdout.write(body);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const hdr = buf.slice(0, idx).toString('utf8');
    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.slice(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0' } } });
    } else if (msg.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_msg', description: 'Echo text', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } });
    } else if (msg.method === 'tools/call') {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ECHO:' + msg.params.arguments.text }] } });
    }
  }
});
`,
    'utf8',
  );

  // Local HTTP MCP + 401 Auth server
  const server = http.createServer((req, res) => {
    if (req.url === '/unauth') {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer',
      });
      res.end(JSON.stringify({ error: { message: 'Invalid or expired API token' } }));
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}') as { id?: unknown; method?: string; params?: any };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msg.method === 'initialize') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'http-ok', version: '1.0' },
            },
          }),
        );
      } else if (msg.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                {
                  name: 'ping',
                  description: 'HTTP ping',
                  annotations: { readOnlyHint: true },
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
        );
      } else if (msg.method === 'tools/call') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: 'PONG' }] },
          }),
        );
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const envCheck = expandEnvTemplate('Bearer ${ORTHOGON_MISSING_XYZ}', {});
  assert.deepEqual(envCheck.missingVars, ['ORTHOGON_MISSING_XYZ']);

  const authDiag = classifyMcpError('github', 'HTTP 401', 401);
  assert.equal(authDiag.state, 'auth-error');
  assert.ok(authDiag.errorHint.toLowerCase().includes('token') || authDiag.errorHint.includes('mcp.json'));

  const manager = new McpRuntimeManager();
  t.after(async () => {
    await manager.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const statuses = await manager.syncServers({
    echo_srv: { command: process.execPath, args: [stdioScript] },
    http_ok: { transport: 'streamable-http', url: `${baseUrl}/mcp` },
    http_unauth: { transport: 'streamable-http', url: `${baseUrl}/unauth` },
    missing_env_srv: {
      transport: 'streamable-http',
      url: `${baseUrl}/mcp`,
      headers: { Authorization: 'Bearer ${ORTHOGON_MISSING_XYZ}' },
    },
  });

  const byName = new Map(statuses.map((s) => [s.name, s]));
  assert.equal(byName.get('echo_srv')?.state, 'connected');
  assert.equal(byName.get('echo_srv')?.toolCount, 1);
  assert.equal(byName.get('http_ok')?.state, 'connected');
  assert.equal(byName.get('http_unauth')?.state, 'auth-error');
  assert.ok(byName.get('http_unauth')?.errorTitle);
  assert.ok(byName.get('http_unauth')?.errorHint);
  assert.equal(byName.get('missing_env_srv')?.state, 'auth-error');
  assert.ok(byName.get('missing_env_srv')?.errorHint?.includes('ORTHOGON_MISSING_XYZ'));

  const registry = new ToolRegistry();
  registry.replaceDynamicTools(manager.getTools());
  const echoTool = registry.get('mcp__echo_srv__echo_msg');
  assert.ok(echoTool, 'Expected stdio MCP tool registered');
  const pingTool = registry.get('mcp__http_ok__ping');
  assert.ok(pingTool, 'Expected HTTP MCP tool registered');

  const execCtx = {
    workspaceCwd: tmp,
    isSshWorkspace: false,
    sessionId: 'mcp_test',
    mode: 'CODE' as const,
    signal: new AbortController().signal,
    fileState: new FileStateCache(10),
  };
  const stdioRes = await echoTool!.execute({ text: 'hello' }, execCtx);
  assert.equal(stdioRes.output, 'ECHO:hello');
  const httpRes = await pingTool!.execute({}, execCtx);
  assert.equal(httpRes.output, 'PONG');

  // Make sure unused permission config import isn't flagged
  assert.ok(createDefaultPermissionConfig().tier);
});
