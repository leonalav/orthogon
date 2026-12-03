import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import type { ConfiguredProvider } from '../src/core/config.js';
import {
  sanitizeGeminiSchema,
  serializeAnthropicMessages,
  serializeGeminiContents,
  serializeOpenAIMessages,
  streamChatCompletion,
  type LlmMessage,
} from '../src/core/llm.js';

async function withMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('OpenAI streaming tool calls: chunked args, malformed JSON resilience, and 400 stream_options retry', async () => {
  let attempts = 0;
  let lastPayload: Record<string, unknown> = {};

  await withMockServer(
    (_req, body, res) => {
      attempts++;
      lastPayload = JSON.parse(body) as Record<string, unknown>;
      if (attempts === 1) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: 'stream_options unsupported' } }));
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      const chunks = [
        { choices: [{ delta: { content: 'Checking ' } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"path":' } }],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, function: { arguments: '"src/App.tsx"}' } },
                  { index: 1, id: 'call_2', function: { name: 'edit', arguments: '{"bad": ' } },
                ],
              },
            },
          ],
        },
        {
          choices: [{ finish_reason: 'tool_calls', delta: {} }],
          usage: { prompt_tokens: 120, completion_tokens: 30 },
        },
      ];
      for (const c of chunks) {
        res.write(`data: ${JSON.stringify(c)}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'openai-test',
        kind: 'openai',
        name: 'Mock OpenAI',
        baseUrl,
        apiKey: 'sk-test',
        selectedModels: ['gpt-5'],
      };
      const started: string[] = [];
      const res = await streamChatCompletion({
        provider,
        modelId: 'gpt-5',
        effort: 'medium',
        tools: [
          {
            name: 'read',
            description: 'Read a file',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
        ],
        messages: [{ role: 'user', content: 'read app' }],
        onToolCallStart: (info) => started.push(`${info.id}:${info.name}`),
      });

      assert.equal(attempts, 2);
      assert.equal('stream_options' in lastPayload, false);
      assert.equal(res.text, 'Checking ');
      assert.equal(res.stopReason, 'tool_use');
      assert.deepEqual(started, ['call_1:read', 'call_2:edit']);
      assert.equal(res.toolCalls.length, 2);
      assert.deepEqual(res.toolCalls[0].arguments, { path: 'src/App.tsx' });
      assert.equal(res.toolCalls[1].rawArguments, '{"bad": ');
      assert.deepEqual(res.toolCalls[1].arguments, {});
    },
  );
});

test('Anthropic tool serialization merges consecutive tool results and parses SSE tool_use', async () => {
  const history: LlmMessage[] = [
    { role: 'user', content: 'inspect' },
    {
      role: 'assistant',
      content: 'Let me check',
      toolCalls: [
        { id: 't1', name: 'read', arguments: { path: 'a.ts' }, rawArguments: '{"path":"a.ts"}' },
        { id: 't2', name: 'read', arguments: { path: 'b.ts' }, rawArguments: '{"path":"b.ts"}' },
      ],
    },
    { role: 'tool', toolCallId: 't1', toolName: 'read', content: 'ok1' },
    { role: 'tool', toolCallId: 't2', toolName: 'read', content: 'err2', isError: true },
  ];

  const serialized = serializeAnthropicMessages(history);
  assert.equal(serialized.length, 3);
  const merged = serialized[2] as { role: string; content: Array<{ type: string; tool_use_id: string; is_error?: boolean }> };
  assert.equal(merged.role, 'user');
  assert.equal(merged.content.length, 2);
  assert.equal(merged.content[0].tool_use_id, 't1');
  assert.equal(merged.content[1].is_error, true);

  await withMockServer(
    (_req, _body, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      const events = [
        { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'glob', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"pat' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'tern":"*.ts"}' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 25 } },
      ];
      for (const ev of events) {
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
      res.end();
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'anthropic-test',
        kind: 'anthropic',
        name: 'Mock Anthropic',
        baseUrl,
        apiKey: 'ant-test',
        selectedModels: ['claude-sonnet-4'],
      };
      const res = await streamChatCompletion({
        provider,
        modelId: 'claude-sonnet-4',
        effort: 'none',
        tools: [{ name: 'glob', description: 'Find files', inputSchema: { type: 'object' } }],
        messages: [{ role: 'user', content: 'find ts' }],
      });
      assert.equal(res.text, 'Working');
      assert.equal(res.stopReason, 'tool_use');
      assert.equal(res.toolCalls.length, 1);
      assert.equal(res.toolCalls[0].id, 'toolu_1');
      assert.deepEqual(res.toolCalls[0].arguments, { pattern: '*.ts' });
    },
  );
});

test('Gemini schema sanitization, thoughtSignature preservation, and consecutive tool merging', async () => {
  const sanitized = sanitizeGeminiSchema({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      mode: { const: 'fast', default: 'fast' },
      limit: { type: 'integer', default: 10 },
    },
  });
  assert.equal('$schema' in sanitized, false);
  assert.equal('additionalProperties' in sanitized, false);
  const props = sanitized.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(props.mode.enum, ['fast']);
  assert.equal('default' in props.limit, false);

  const history: LlmMessage[] = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'g1',
          name: 'read',
          arguments: { path: 'x.ts' },
          rawArguments: '{"path":"x.ts"}',
          thoughtSignature: 'sig_abc',
        },
      ],
    },
    { role: 'tool', toolCallId: 'g1', toolName: 'read', content: 'hello' },
  ];
  const contents = serializeGeminiContents(history);
  const modelParts = (contents[1] as { parts: Array<Record<string, unknown>> }).parts;
  assert.equal(modelParts[0].thoughtSignature, 'sig_abc');
  const userRespParts = (contents[2] as { parts: Array<{ functionResponse: { name: string } }> }).parts;
  assert.equal(userRespParts[0].functionResponse.name, 'read');

  await withMockServer(
    (_req, _body, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      const chunk = {
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                { thought: true, text: 'Let me grep' },
                { functionCall: { name: 'grep', args: { pattern: 'foo' } }, thoughtSignature: 'sig_xyz' },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12, thoughtsTokenCount: 5 },
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'google-test',
        kind: 'google',
        name: 'Mock Gemini',
        baseUrl,
        apiKey: 'gem-test',
        selectedModels: ['gemini-2.5-pro'],
      };
      const res = await streamChatCompletion({
        provider,
        modelId: 'gemini-2.5-pro',
        effort: 'low',
        tools: [{ name: 'grep', description: 'Search', inputSchema: { type: 'object' } }],
        messages: [{ role: 'user', content: 'search foo' }],
      });
      assert.equal(res.thinking, 'Let me grep');
      assert.equal(res.stopReason, 'tool_use');
      assert.equal(res.toolCalls.length, 1);
      assert.equal(res.toolCalls[0].thoughtSignature, 'sig_xyz');
      assert.deepEqual(res.toolCalls[0].arguments, { pattern: 'foo' });
    },
  );
});

test('serializeOpenAIMessages emits tool_calls and tool role properly', () => {
  const out = serializeOpenAIMessages([
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'shell', arguments: { command: 'ls' }, rawArguments: '{"command":"ls"}' }],
    },
    { role: 'tool', toolCallId: 'c1', toolName: 'shell', content: 'src/' },
  ]);
  assert.equal(out[0].content, null);
  assert.equal((out[0].tool_calls as unknown[]).length, 1);
  assert.equal(out[1].tool_call_id, 'c1');
});

test('OpenAI in-band SSE upstream_error retries and succeeds, or surfaces error when exhausted', async () => {
  let attempt = 0;
  await withMockServer(
    (_req, _body, res) => {
      attempt++;
      res.setHeader('Content-Type', 'text/event-stream');
      if (attempt === 1) {
        res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n');
        res.write('data: {"error":{"message":"Upstream request failed","type":"upstream_error"}}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }
      res.write('data: {"choices":[{"index":0,"delta":{"content":"Recovered!"}}]}\n\n');
      res.write('data: {"choices":[{"index":0,"finish_reason":"stop","delta":{}}]}\n\n');
      res.end('data: [DONE]\n\n');
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'openai-retry',
        kind: 'openai',
        name: 'Mock OpenAI',
        baseUrl,
        apiKey: 'sk-test',
        selectedModels: ['gpt-6.1-terra'],
      };
      const res = await streamChatCompletion({
        provider,
        modelId: 'gpt-6.1-terra',
        effort: 'medium',
        messages: [{ role: 'user', content: 'hi' }],
        retryBaseDelayMs: 10,
      });
      assert.equal(attempt, 2);
      assert.equal(res.text, 'Recovered!');

      // Reset to always fail with maxRetries: 0
      attempt = 0;
      await assert.rejects(
        () =>
          streamChatCompletion({
            provider,
            modelId: 'gpt-6.1-terra',
            effort: 'medium',
            messages: [{ role: 'user', content: 'hi' }],
            maxRetries: 0,
          }),
        /Upstream request failed/,
      );
    },
  );
});

test('Anthropic and Gemini surface in-band SSE error events instead of returning empty text', async () => {
  await withMockServer(
    (_req, _body, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
      res.end();
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'ant-err',
        kind: 'anthropic',
        name: 'Mock Anthropic',
        baseUrl,
        apiKey: 'ant-test',
        selectedModels: ['claude-sonnet-4'],
      };
      await assert.rejects(
        () =>
          streamChatCompletion({
            provider,
            modelId: 'claude-sonnet-4',
            effort: 'none',
            messages: [{ role: 'user', content: 'hi' }],
            maxRetries: 0,
          }),
        /Overloaded/,
      );
    },
  );

  await withMockServer(
    (_req, _body, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('data: {"error":{"code":503,"message":"Service unavailable"}}\n\n');
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'gem-err',
        kind: 'google',
        name: 'Mock Gemini',
        baseUrl,
        apiKey: 'gem-test',
        selectedModels: ['gemini-2.5-pro'],
      };
      await assert.rejects(
        () =>
          streamChatCompletion({
            provider,
            modelId: 'gemini-2.5-pro',
            effort: 'none',
            messages: [{ role: 'user', content: 'hi' }],
            maxRetries: 0,
          }),
        /Service unavailable/,
      );
    },
  );
});

test('Mid-stream SSE errors after partial text, finish_reason=error, and event: error always throw and fire onRetry', async () => {
  // 1. OpenAI partial delta followed by mid-stream error object must throw (not return partial text)
  await withMockServer(
    (_req, _body, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(
        [
          'data: {"choices":[{"delta":{"content":"Partial..."}}]}\n\n',
          'data: {"error":{"message":"upstream dropped mid-stream","type":"server_error"}}\n\n',
        ].join(''),
      );
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'oai-mid',
        kind: 'openai',
        name: 'Mock OAI',
        baseUrl,
        apiKey: 'sk-test',
        selectedModels: ['gpt-6.1-terra'],
      };
      await assert.rejects(
        () =>
          streamChatCompletion({
            provider,
            modelId: 'gpt-6.1-terra',
            effort: 'low',
            messages: [{ role: 'user', content: 'hi' }],
            maxRetries: 0,
          }),
        /upstream dropped mid-stream/,
      );
    },
  );

  // 2. OpenAI SSE event: error with non-JSON data + finish_reason: "error" must throw
  await withMockServer(
    (_req, _body, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('event: error\ndata: Gateway reset connection\n\n');
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'oai-ev-err',
        kind: 'openai',
        name: 'Mock OAI',
        baseUrl,
        apiKey: 'sk-test',
        selectedModels: ['gpt-6.1-terra'],
      };
      await assert.rejects(
        () =>
          streamChatCompletion({
            provider,
            modelId: 'gpt-6.1-terra',
            effort: 'low',
            messages: [{ role: 'user', content: 'hi' }],
            maxRetries: 0,
          }),
        /Gateway reset connection/,
      );
    },
  );

  // 3. Anthropic partial delta + error event must throw
  await withMockServer(
    (_req, _body, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(
        [
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
          'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded mid-turn"}}\n\n',
        ].join(''),
      );
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'anth-mid',
        kind: 'anthropic',
        name: 'Mock Anthropic',
        baseUrl,
        apiKey: 'ant-test',
        selectedModels: ['claude-sonnet-4'],
      };
      await assert.rejects(
        () =>
          streamChatCompletion({
            provider,
            modelId: 'claude-sonnet-4',
            effort: 'none',
            messages: [{ role: 'user', content: 'hi' }],
            maxRetries: 0,
          }),
        /Overloaded mid-turn/,
      );
    },
  );

  // 4. Gemini partial delta + error event must throw
  await withMockServer(
    (_req, _body, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(
        [
          'data: {"candidates":[{"content":{"parts":[{"text":"Partial gemini"}]}}]}\n\n',
          'data: {"error":{"code":500,"message":"Internal backend fault"}}\n\n',
        ].join(''),
      );
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'gem-mid',
        kind: 'google',
        name: 'Mock Gemini',
        baseUrl,
        apiKey: 'gem-test',
        selectedModels: ['gemini-2.5-pro'],
      };
      await assert.rejects(
        () =>
          streamChatCompletion({
            provider,
            modelId: 'gemini-2.5-pro',
            effort: 'none',
            messages: [{ role: 'user', content: 'hi' }],
            maxRetries: 0,
          }),
        /Internal backend fault/,
      );
    },
  );

  // 5. Retryable 429 fires onRetry before recovering on subsequent attempt
  let reqCount = 0;
  const retryEvents: Array<{ attempt: number; error: string }> = [];
  await withMockServer(
    (_req, _body, res) => {
      reqCount++;
      if (reqCount === 1) {
        res.statusCode = 429;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'rate limit temporary' } }));
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('data: {"choices":[{"delta":{"content":"Recovered!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'oai-retry',
        kind: 'openai',
        name: 'Mock OAI',
        baseUrl,
        apiKey: 'sk-test',
        selectedModels: ['gpt-6.1-terra'],
      };
      const result = await streamChatCompletion({
        provider,
        modelId: 'gpt-6.1-terra',
        effort: 'low',
        messages: [{ role: 'user', content: 'hi' }],
        maxRetries: 2,
        retryBaseDelayMs: 10,
        onRetry: (info) => retryEvents.push({ attempt: info.attempt, error: info.error }),
      });
      assert.equal(result.text, 'Recovered!');
      assert.equal(retryEvents.length, 1);
      assert.equal(retryEvents[0].attempt, 1);
      assert.ok(retryEvents[0].error.includes('rate limit temporary'));
    },
  );
});
