import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { LlmRunner } from '../src/core/agent.js';
import { digest, workspace } from './fixtures/engineer-reader.js';

test('PLE Lab admits only the declared OpenAI-compatible model and endpoint', async t => {
  const { startPleServer } = await import('../src/core/engineer/ple.js');
  const directory = workspace(t);
  const manifest = path.join(directory, 'submission.yaml');
  const model = 'z-ai/glm-5.3-flash';
  const baseUrl = 'https://fixture.invalid/v1';
  fs.writeFileSync(manifest, 'model_api: openai-compatible/' + model + '\nmodel_base_url: ' + baseUrl + '\n');
  const options = { port: 0, host: '127.0.0.1', runsRoot: directory, submissionYaml: manifest,
    localModel: { api: 'openai-compatible/' + model, approvedEndpoint: baseUrl },
    settings: { configuration: 'A1' as const },
    binding: { alias: 'fixture', modelRef: { key: 'fixture::' + model, providerId: 'fixture', providerName: 'Fixture', modelId: model },
      provider: { id: 'fixture', name: 'Fixture', kind: 'custom' as const, selectedModels: [model], apiKey: 'fixture', baseUrl } },
  };
  assert.throws(() => startPleServer({ ...options, localModel: { ...options.localModel, api: 'openai-compatible/another' } }),
    /declared OpenAI-compatible model/);
  assert.throws(() => startPleServer({ ...options, localModel: { ...options.localModel, approvedEndpoint: 'https://other.invalid/v1' } }),
    /approved endpoint/);
  let admitted = false;
  const contents = 'print("fixture output")\n';
  const server = startPleServer({ ...options, llmRunner: async request => {
    assert.equal(request.modelId, model);
    assert.match(request.messages[0].content, /^Complete the deliverables/);
    admitted = true;
    const args = { path: 'output/solve.py', data: Buffer.from(contents).toString('base64') };
    const toolCalls = request.messages.some(message => message.role === 'tool') ? [] : [{
      id: 'write', name: 'engineer_write_output', arguments: args, rawArguments: JSON.stringify(args),
    }];
    return { text: 'Ready', thinking: '', stopReason: toolCalls.length ? 'tool_use' : 'end_turn', toolCalls,
      usage: { inputTokens: 10, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false } };
  } });
  t.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const socket = new WebSocket('ws://127.0.0.1:' + address.port);
  await once(socket, 'open');
  const writes: [string, string][] = [];
  const terminal = new Promise<string>(resolve => socket.on('message', bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === 'exec') socket.send(JSON.stringify({ type: 'result', id: frame.id, exit_code: 0,
      output: '/app/project/output/solve.py\0' }));
    if (frame.type === 'write_file') {
      const data = Buffer.from(frame.content_b64, 'base64');
      writes.push([frame.path, data.toString('utf8')]);
      socket.send(JSON.stringify({ type: 'result', id: frame.id, ok: true, size: data.length }));
    }
    if (frame.type === 'read_file') socket.send(JSON.stringify({ type: 'result', id: frame.id, ok: false }));
    if (frame.type === 'done' || frame.type === 'error') resolve(frame.type);
  }));
  socket.send(JSON.stringify({ type: 'task', protocol: 1, session: 'lab-fixture',
    instruction: '# Task\n## Expected output\nOne Python script at `output/solve.py` that generates `output/model.ifc`.',
    workdir: '/app/project', limits: { agent_timeout_sec: 20 }, mcp_servers: [] }));
  assert.equal(await terminal, 'done');
  assert.equal(admitted, true);
  assert.deepEqual(writes, [['/app/project/output/solve.py', contents]]);
});

test('PLE sessions correlate interleaved replies, use the advertised MCP relay and cancel after a committed grader file', { timeout: 15000 }, async t => {
  const { startPleServer } = await import('../src/core/engineer/ple.js');
  const directory = workspace(t);
  const manifest = path.join(directory, 'submission.yaml');
  fs.writeFileSync(manifest, 'model_api: google-cloud/gemini-4-argon\n');
  const model = 'gemini-4-argon';
  const waiting = new Set<string>();
  const runner: LlmRunner = async request => {
    const identity = request.messages[1].content.includes('Job alpha') ? 'alpha' : 'beta';
    const previous = request.messages.filter(item => item.role === 'tool');
    const stage = request.messages[0].content;
    let text = 'Ready';
    let tools: [string, Record<string, unknown>][] = [];
    if (stage.startsWith('Read the files.') && identity === 'alpha') {
      if (!previous.length) tools = [['engineer_task_tool', { action: 'list', server: 'apps' }]];
      if (previous.length === 1) tools = [['engineer_task_tool', { action: 'call', server: 'apps', name: 'get_project', arguments: { fixture: 7 } }]];
      if (previous.length === 2) tools = [['engineer_task_tool', { action: 'call', server: 'apps', name: 'get_project', arguments: { fixture: 8 } }]];
      if (previous.length === 3) {
        assert.match(previous[1].content, /synthetic project/);
        assert.match(previous[2].content, /reported a failure/);
      }
    }
    if (stage.startsWith('Safe draft.')) {
      if (!previous.length) tools = [['engineer_draft', { action: 'write', completion: 'complete',
        path: '/app/submission/Memo.txt', data: Buffer.from(identity + ' memo\n').toString('base64') }]];
      if (identity === 'alpha' && previous.length) {
        waiting.add(identity);
        await new Promise(resolve => request.signal!.addEventListener('abort', resolve, { once: true }));
      }
    }
    if (stage.startsWith('Fresh-eyes check.')) {
      if (!previous.length) tools = [['engineer_review_output', { path: '/app/submission/Memo.txt' }]];
      else text = '{"findings":[]}';
    }
    return { text, thinking: '', stopReason: tools.length ? 'tool_use' : 'end_turn',
      toolCalls: tools.map(([name, args], id) => ({ id: String(id), name, arguments: args, rawArguments: JSON.stringify(args) })),
      usage: { inputTokens: 20, outputTokens: 2, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false } };
  };
  const server = startPleServer({ port: 0, host: '127.0.0.1', runsRoot: directory, submissionYaml: manifest, llmRunner: runner,
    binding: { alias: 'fixture', modelRef: { key: 'fixture::' + model, providerId: 'fixture', providerName: 'Fixture', modelId: model },
      provider: { id: 'fixture', name: 'Fixture', kind: 'custom', selectedModels: [model], apiKey: 'test-only', baseUrl: 'https://fixture.invalid/v1' } },
  });
  t.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const files = new Map<string, Map<string, Buffer>>();
  const mcpMethods: string[] = [];
  async function evaluator(identity: 'alpha' | 'beta') {
    const socket = new WebSocket('ws://127.0.0.1:' + address.port);
    const storage = new Map<string, Buffer>();
    files.set(identity, storage);
    const terminal: any[] = [];
    const reads: string[] = [];
    let usage = 0;
    socket.on('message', buffer => {
      const frame = JSON.parse(buffer.toString());
      const reply = (data: object) => socket.send(JSON.stringify({ type: 'result', id: frame.id, ...data }));
      if (frame.type === 'exec') {
        assert.match(frame.command, /^find '\/app'/);
        reply({ exit_code: 0, output: '/app/source-a.txt\0/app/source-b.txt\0', truncated: false, timed_out: false });
      }
      if (frame.type === 'read_file') {
        reads.push(frame.path);
        const response = () => reply({ ok: true, content_b64: Buffer.from(identity + frame.path).toString('base64') });
        if (frame.path.endsWith('a.txt')) setTimeout(response, 10);
        else response();
      }
      if (frame.type === 'http') {
        assert.equal(frame.url, 'http://127.0.0.1:8000/mcp/');
        const request = JSON.parse(Buffer.from(frame.body_b64, 'base64').toString());
        mcpMethods.push(request.method);
        const initialized = request.method === 'initialize';
        const notification = request.method === 'notifications/initialized';
        if (!initialized) {
          assert.equal(frame.headers['Mcp-Session-Id'], 'fixture-session');
          assert.equal(frame.headers['MCP-Protocol-Version'], '2025-06-18');
        }
        const result = initialized ? { protocolVersion: '2025-06-18' } : request.method === 'tools/list'
          ? { tools: [{ name: 'get_project', inputSchema: { type: 'object' } }] }
          : request.params?.arguments.fixture === 8 ? { isError: true } : { content: [{ type: 'text', text: 'synthetic project' }] };
        const body = notification ? '' : 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n\n';
        reply({ ok: true, status: notification ? 202 : 200, headers: initialized ? { 'mcp-session-id': 'fixture-session' } : {},
          body_b64: Buffer.from(body).toString('base64') });
      }
      if (frame.type === 'usage') usage++;
      if (frame.type === 'write_file') {
        assert.equal(frame.path, '/app/submission/Memo.txt');
        const bytes = Buffer.from(frame.content_b64, 'base64');
        storage.set(frame.path, bytes);
        reply({ ok: true, size: bytes.length });
        if (identity === 'alpha') {
          const cancellation = setInterval(() => {
            if (!waiting.has(identity)) return;
            clearInterval(cancellation);
            socket.send('{"type":"cancel","reason":"fixture"}');
          }, 5);
          t.after(() => clearInterval(cancellation));
        }
      }
      if (frame.type === 'done' || frame.type === 'error') terminal.push(frame);
    });
    await once(socket, 'open');
    socket.send('malformed fixture');
    socket.send(JSON.stringify({ type: 'task', protocol: 1, session: identity, workdir: '/app',
      instruction: 'Job ' + identity + '\nRequired output: /app/submission/Memo.txt',
      limits: { agent_timeout_sec: 60, max_write_bytes: 10000 },
      mcp_servers: identity === 'alpha' ? [{ name: 'apps', url: 'http://127.0.0.1:8000/mcp/', transport: 'streamable-http' }] : [],
    }));
    await once(socket, 'close');
    assert.deepEqual(reads, ['/app/source-a.txt', '/app/source-b.txt']);
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].type, 'done', JSON.stringify(terminal));
    assert.match(terminal[0].final_message, /\/app\/submission\/Memo.txt/);
    assert.ok(usage > 0);
    if (identity === 'alpha') assert.match(terminal[0].final_message, /Cancelled/);
  }
  await Promise.all([evaluator('alpha'), evaluator('beta')]);
  assert.deepEqual(mcpMethods, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call']);
  assert.equal(digest(files.get('alpha')!.get('/app/submission/Memo.txt')!), digest('alpha memo\n'));
  assert.equal(digest(files.get('beta')!.get('/app/submission/Memo.txt')!), digest('beta memo\n'));
  const states = () => fs.readdirSync(directory).flatMap(name => {
    const snapshot = path.join(directory, name, 'run/controller.json');
    return fs.existsSync(snapshot) ? [JSON.parse(fs.readFileSync(snapshot, 'utf8'))] : [];
  });
  for (let i = 0; i < 50 && states().filter(item => item.stage === 'done').length !== 2; i++)
    await new Promise(resolve => setTimeout(resolve, 20));
  const alpha = states().find(item => item.task.startsWith('Job alpha'));
  assert.equal(alpha.stop, 'cancelled');
  assert.equal(alpha.stage, 'done');
  assert.ok(alpha.issues.includes('Interrupted stage: safe-draft'));
});

test('PLE Lab supports UTF-8 text writes, engineer_task_exec in workdir, skeleton timeout sync, and safe diagnostic stderr logs', { timeout: 15000 }, async t => {
  const { startPleServer } = await import('../src/core/engineer/ple.js');
  const directory = workspace(t);
  const manifest = path.join(directory, 'submission.yaml');
  const model = 'z-ai/glm-5.3-flash';
  const baseUrl = 'https://fixture.invalid/v1';
  const secretKey = 'super-secret-nvidia-key-do-not-log';
  fs.writeFileSync(manifest, 'model_api: openai-compatible/' + model + '\nmodel_base_url: ' + baseUrl + '\n');
  const stderrLines: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    stderrLines.push(String(chunk));
    return true;
  });

  const scriptText = 'import sys\nprint("ok")\n';
  const execCommands: { command: string; timeout_sec: number }[] = [];
  const server = startPleServer({
    port: 0, host: '127.0.0.1', runsRoot: directory, submissionYaml: manifest,
    localModel: { api: 'openai-compatible/' + model, approvedEndpoint: baseUrl },
    settings: { configuration: 'A1' as const },
    binding: { alias: 'fixture', modelRef: { key: 'fixture::' + model, providerId: 'fixture', providerName: 'Fixture', modelId: model },
      provider: { id: 'fixture', name: 'Fixture', kind: 'custom' as const, selectedModels: [model], apiKey: secretKey, baseUrl } },
    llmRunner: async request => {
      const toolMsgs = request.messages.filter(m => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return {
          text: '', thinking: '', stopReason: 'tool_use',
          toolCalls: [{ id: 'w1', name: 'engineer_write_output',
            arguments: { path: 'output/solve.py', text: scriptText },
            rawArguments: JSON.stringify({ path: 'output/solve.py', text: scriptText }) }],
          usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false },
        };
      }
      if (toolMsgs.length === 1) {
        return {
          text: '', thinking: '', stopReason: 'tool_use',
          toolCalls: [{ id: 'e1', name: 'engineer_task_exec',
            arguments: { command: 'python3 output/solve.py', timeout_sec: 999 },
            rawArguments: JSON.stringify({ command: 'python3 output/solve.py', timeout_sec: 999 }) }],
          usage: { inputTokens: 12, outputTokens: 5, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false },
        };
      }
      const execOut = JSON.parse(toolMsgs[1].content);
      assert.equal(JSON.parse(execOut.items[0].text).exit_code, 0);
      assert.equal(JSON.parse(execOut.items[0].text).output, 'ok\n');
      return {
        text: 'Done', thinking: '', stopReason: 'end_turn', toolCalls: [],
        usage: { inputTokens: 15, outputTokens: 2, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false },
      };
    },
  });
  t.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const socket = new WebSocket('ws://127.0.0.1:' + address.port);
  await once(socket, 'open');
  const writes: [string, string][] = [];
  const terminal = new Promise<string>(resolve => socket.on('message', bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === 'exec') {
      if (frame.command.startsWith('find ')) {
        socket.send(JSON.stringify({ type: 'result', id: frame.id, exit_code: 0, output: '' }));
      } else {
        execCommands.push({ command: frame.command, timeout_sec: frame.timeout_sec });
        socket.send(JSON.stringify({ type: 'result', id: frame.id, exit_code: 0, output: 'ok\n', truncated: false, timed_out: false }));
      }
    }
    if (frame.type === 'write_file') {
      const data = Buffer.from(frame.content_b64, 'base64');
      writes.push([frame.path, data.toString('utf8')]);
      socket.send(JSON.stringify({ type: 'result', id: frame.id, ok: true, size: data.length }));
    }
    if (frame.type === 'done' || frame.type === 'error') resolve(frame.type);
  }));
  socket.send(JSON.stringify({
    type: 'task', protocol: 1, session: 'lab-exec',
    instruction: '# Task\n## Expected output\nOne Python script at `output/solve.py`.',
    workdir: '/app/project', limits: { agent_timeout_sec: 30 }, mcp_servers: [],
  }));
  assert.equal(await terminal, 'done');
  assert.deepEqual(writes, [['/app/project/output/solve.py', scriptText]]);
  assert.equal(execCommands.length, 1);
  assert.equal(execCommands[0].command, "cd '/app/project' && python3 output/solve.py");
  assert.equal(execCommands[0].timeout_sec, 300);

  const diagText = stderrLines.join('');
  assert.match(diagText, /\[ple-diag\]/);
  assert.match(diagText, /"event":"task_start"/);
  assert.match(diagText, /"event":"transition"/);
  assert.match(diagText, /"event":"run_done"/);
  assert.doesNotMatch(diagText, new RegExp(secretKey));
  assert.doesNotMatch(diagText, new RegExp(Buffer.from(scriptText).toString('base64')));
});

test('PLE syncs safe-draft skeleton writes to task container when safe-draft times out before completion', { timeout: 15000 }, async t => {
  const { startPleServer } = await import('../src/core/engineer/ple.js');
  const directory = workspace(t);
  const manifest = path.join(directory, 'submission.yaml');
  fs.writeFileSync(manifest, 'model_api: google-cloud/gemini-4-argon\n');
  const skeleton = 'print("skeleton")\n';
  let abortSafeDraft!: () => void;
  const server = startPleServer({
    port: 0, host: '127.0.0.1', runsRoot: directory, submissionYaml: manifest,
    settings: { configuration: 'A3' as const, targetMs: 3000 },
    binding: { alias: 'fixture', modelRef: { key: 'fixture::gemini-4-argon', providerId: 'fixture', providerName: 'Fixture', modelId: 'gemini-4-argon' },
      provider: { id: 'fixture', name: 'Fixture', kind: 'custom' as const, selectedModels: ['gemini-4-argon'], apiKey: 'test-only', baseUrl: 'https://fixture.invalid/v1' } },
    llmRunner: async request => {
      const stage = request.messages[0].content;
      const toolMsgs = request.messages.filter(m => m.role === 'tool');
      if (stage.startsWith('Safe draft.')) {
        if (!toolMsgs.length) {
          return {
            text: '', thinking: '', stopReason: 'tool_use',
            toolCalls: [{ id: 's1', name: 'engineer_draft',
              arguments: { action: 'write', path: 'output/solve.py', completion: 'skeleton', text: skeleton },
              rawArguments: JSON.stringify({ action: 'write', path: 'output/solve.py', completion: 'skeleton', text: skeleton }) }],
            usage: { inputTokens: 10, outputTokens: 2, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false },
          };
        }
        await new Promise<void>(resolve => {
          abortSafeDraft = resolve;
          request.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      return { text: 'Ready', thinking: '', stopReason: 'end_turn', toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false } };
    },
  });
  t.after(() => { abortSafeDraft?.(); for (const socket of server.clients) socket.terminate(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const socket = new WebSocket('ws://127.0.0.1:' + address.port);
  await once(socket, 'open');
  const writes: [string, string][] = [];
  const terminal = new Promise<string>(resolve => socket.on('message', bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === 'exec') socket.send(JSON.stringify({ type: 'result', id: frame.id, exit_code: 0, output: '' }));
    if (frame.type === 'write_file') {
      const data = Buffer.from(frame.content_b64, 'base64');
      writes.push([frame.path, data.toString('utf8')]);
      socket.send(JSON.stringify({ type: 'result', id: frame.id, ok: true, size: data.length }));
    }
    if (frame.type === 'done' || frame.type === 'error') resolve(frame.type);
  }));
  socket.send(JSON.stringify({
    type: 'task', protocol: 1, session: 'skeleton-sync',
    instruction: '# Task\n## Expected output\nOne Python script at `output/solve.py`.',
    workdir: '/app/project', limits: { agent_timeout_sec: 4 }, mcp_servers: [],
  }));
  assert.equal(await terminal, 'done');
  assert.ok(writes.some(([p, c]) => p === '/app/project/output/solve.py' && c === skeleton));
});

test('PLE emits [ple-diag] model_error telemetry to stderr when model calls hit retryable HTTP 429', { timeout: 15000 }, async t => {
  const { startPleServer } = await import('../src/core/engineer/ple.js');
  const directory = workspace(t);
  const manifest = path.join(directory, 'submission.yaml');
  const model = 'gpt-6.1-terra';
  const baseUrl = 'https://fixture.invalid/v1';
  const secretKey = 'super-secret-terra-key-do-not-log';
  fs.writeFileSync(manifest, 'model_api: openai-compatible/' + model + '\nmodel_base_url: ' + baseUrl + '\n');
  const stderrLines: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    stderrLines.push(String(chunk));
    return true;
  });

  let fetchCalls = 0;
  const scriptText = 'print("ok")\n';
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return new Response(JSON.stringify({ error: { message: 'Upstream rate limit exceeded' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
      });
    }
    const req = JSON.parse(init.body as string);
    const toolMsgs = req.messages.filter((m: any) => m.role === 'tool');
    if (toolMsgs.length === 0) {
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'w1', type: 'function', function: { name: 'engineer_write_output', arguments: JSON.stringify({ path: 'output/solve.py', text: scriptText }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 15, completion_tokens: 2 },
    }), { headers: { 'Content-Type': 'application/json' } });
  });

  const server = startPleServer({
    port: 0, host: '127.0.0.1', runsRoot: directory, submissionYaml: manifest,
    localModel: { api: 'openai-compatible/' + model, approvedEndpoint: baseUrl },
    settings: { configuration: 'A1' as const, maxRetries: 500, retryBaseDelayMs: 1500, maxRetryWaitMs: 15_000 },
    binding: { alias: 'fixture', modelRef: { key: 'fixture::' + model, providerId: 'fixture', providerName: 'Fixture', modelId: model },
      provider: { id: 'fixture', name: 'Fixture', kind: 'custom' as const, selectedModels: [model], apiKey: secretKey, baseUrl } },
  });
  t.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const socket = new WebSocket('ws://127.0.0.1:' + address.port);
  await once(socket, 'open');
  const terminal = new Promise<string>(resolve => socket.on('message', bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === 'exec') socket.send(JSON.stringify({ type: 'result', id: frame.id, exit_code: 0, output: '' }));
    if (frame.type === 'write_file') {
      const data = Buffer.from(frame.content_b64, 'base64');
      socket.send(JSON.stringify({ type: 'result', id: frame.id, ok: true, size: data.length }));
    }
    if (frame.type === 'done' || frame.type === 'error') resolve(frame.type);
  }));
  socket.send(JSON.stringify({
    type: 'task', protocol: 1, session: 'model-error-diag',
    instruction: '# Task\n## Expected output\nOne Python script at `output/solve.py`.',
    workdir: '/app/project', limits: { agent_timeout_sec: 30 }, mcp_servers: [],
  }));
  assert.equal(await terminal, 'done');
  assert.equal(fetchCalls, 3);
  const diagText = stderrLines.join('');
  assert.match(diagText, /"event":"model_error"/);
  assert.match(diagText, /"kind":"stage"/);
  assert.match(diagText, /"maxRetries":500/);
  assert.match(diagText, /rate limit/i);
  assert.doesNotMatch(diagText, new RegExp(secretKey));
});
