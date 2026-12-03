import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentTurn, type LlmRunner } from '../src/core/agent.js';
import {
  createDefaultPermissionConfig,
  type ConfiguredProvider,
} from '../src/core/config.js';
import { LspManager } from '../src/core/lsp.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import type { WorkspaceInfo } from '../src/core/workspace.js';

const MOCK_PROVIDER: ConfiguredProvider = {
  id: 'mock',
  kind: 'openai',
  name: 'Mock',
  baseUrl: 'http://localhost:1/v1',
  apiKey: 'sk-test',
  selectedModels: ['gpt-4o'],
};

function writeMockLspServer(dir: string): string {
  const script = path.join(dir, 'mock-lsp.mjs');
  fs.writeFileSync(
    script,
    `let rx = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii'), body]));
}
function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { definitionProvider: true } } });
    return;
  }
  if (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    const text = msg.params.textDocument.text ?? (msg.params.contentChanges?.[0]?.text ?? '');
    const diags = text.includes('BAD_TYPE')
      ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } }, severity: 1, message: 'Cannot find name BAD_TYPE', source: 'ts' }]
      : [];
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: diags } });
    return;
  }
  if (msg.method === 'textDocument/definition') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 4, character: 2 }, end: { line: 4, character: 10 } } }],
    });
    return;
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }
  if (msg.method === 'exit') {
    process.exit(0);
  }
}
process.stdin.on('data', (chunk) => {
  rx = Buffer.concat([rx, chunk]);
  while (true) {
    const he = rx.indexOf('\\r\\n\\r\\n');
    if (he < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(rx.slice(0, he).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (rx.length < he + 4 + len) break;
    const raw = rx.slice(he + 4, he + 4 + len).toString('utf8');
    rx = rx.slice(he + 4 + len);
    handle(JSON.parse(raw));
  }
});
`,
    'utf8',
  );
  return script;
}

test('LspManager, lspTool, and passive post-edit diagnostics work end-to-end with stdio JSON-RPC server', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-lsp-'));
  const lsp = new LspManager(tmp);
  try {
    const serverScript = writeMockLspServer(tmp);
    fs.mkdirSync(path.join(tmp, '.orthogonalis'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.orthogonalis', 'lsp.json'),
      JSON.stringify({
        servers: {
          mockts: {
            command: process.execPath,
            args: [serverScript],
            extensions: ['.ts'],
            languageId: 'typescript',
          },
        },
      }),
      'utf8',
    );

    const srcFile = path.join(tmp, 'app.ts');
    fs.writeFileSync(srcFile, 'export const ok = 1;\n', 'utf8');

    const reg = createDefaultToolRegistry();
    const lspTool = reg.get('lsp')!;
    const defRes = await lspTool.execute(
      { operation: 'definition', path: 'app.ts', line: 1, character: 14 },
      {
        workspaceCwd: tmp,
        isSshWorkspace: false,
        sessionId: 's-lsp',
        mode: 'CODE',
        signal: new AbortController().signal,
        fileState: new FileStateCache(10),
        lspManager: lsp,
      },
    );
    assert.equal(defRes.isError, undefined);
    assert.ok(defRes.output.includes('app.ts:5:3'));

    // Now test passive post-edit diagnostics during runAgentTurn
    const fileState = new FileStateCache(10);
    const st = fs.statSync(srcFile);
    fileState.recordRead(srcFile, { mtimeMs: st.mtimeMs, size: st.size, content: 'export const ok = 1;\n', isPartial: false });

    let step = 0;
    let sawDiagInTool = '';
    const mockLlm: LlmRunner = async (params) => {
      step++;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          stopReason: 'tool_use',
          toolCalls: [
            {
              id: 'ed1',
              name: 'edit',
              arguments: { path: 'app.ts', old_string: 'export const ok = 1;', new_string: 'export const ok = BAD_TYPE;' },
              rawArguments: '{}',
            },
          ],
          usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
        };
      }
      const tm = params.messages.find((m) => m.role === 'tool');
      if (tm && tm.role === 'tool') sawDiagInTool = tm.content;
      return {
        text: 'Saw diagnostic.',
        thinking: '',
        stopReason: 'end_turn',
        toolCalls: [],
        usage: { inputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
      };
    };

    const ws: WorkspaceInfo = {
      cwd: tmp,
      displayPath: tmp,
      dirName: path.basename(tmp),
      gitBranch: 'main',
      gitDirty: false,
      isGitRepo: true,
      fileCount: 1,
    };

    const turnRes = await runAgentTurn({
      provider: MOCK_PROVIDER,
      modelId: 'gpt-4o',
      effort: 'auto',
      mode: 'CODE',
      workspace: ws,
      sessionId: 's-lsp-turn',
      priorEntries: [],
      userPrompt: 'edit app.ts',
      readFiles: [],
      registry: reg,
      fileState,
      permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(),
      lspManager: lsp,
      signal: new AbortController().signal,
      llmRunner: mockLlm,
      onRequestApproval: async () => ({ action: 'allow-once' }),
    });

    assert.ok(sawDiagInTool.includes('[LSP diagnostics]'));
    assert.ok(sawDiagInTool.includes('Cannot find name BAD_TYPE'));
    assert.equal(turnRes.text, 'Saw diagnostic.');
  } finally {
    lsp.dispose();
    await new Promise((r) => setTimeout(r, 100));
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore Windows handle delay
    }
  }
});
