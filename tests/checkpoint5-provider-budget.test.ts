import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createEmptyConfig, type ConfiguredProvider } from '../src/core/config.js';
import { ProviderBudgetExceededError, streamChatCompletion, type LlmToolCall, type ProviderAttemptBudget,
  type StreamChatParams, type StreamChatResult } from '../src/core/llm.js';
import { createExplorerRegistry, isRetryableRoleError, runRoleSession, runStructuredJsonRole,
  type RunRoleSessionParams } from '../src/core/orchestrator/roleRunner.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import { ToolRegistry } from '../src/core/tools/registry.js';
import type { TurnTokenUsage } from '../src/core/usage.js';

function chat(kind: ConfiguredProvider['kind'] = 'custom', modelId = 'mock'): StreamChatParams {
  return {
    provider: { id: kind, name: kind, kind, baseUrl: 'https://provider.invalid/v1', apiKey: 'test', selectedModels: [modelId] },
    modelId,
    effort: 'high',
    messages: [{ role: 'system', content: 'Answer directly.' }, { role: 'user', content: 'Question' }],
    retryBaseDelayMs: 0,
  };
}

interface Payload {
  max_tokens?: number;
  max_completion_tokens?: number;
  thinking?: { budget_tokens: number };
  generationConfig?: { maxOutputTokens?: number; thinkingConfig?: { thinkingBudget: number } };
  stream_options?: { include_usage: boolean };
}

function fakeFetch(t: TestContext, handle: (payload: Payload, init: RequestInit) => Response | Promise<Response>) {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(typeof init.body, 'string');
    return handle(JSON.parse(init.body as string), init);
  });
}

function sse(...events: Array<Record<string, unknown> | '[DONE]'>): Response {
  return new Response(events.map((event) => `data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

const openAIResponse = () => sse(
  { choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 100, completion_tokens: 13,
    prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 },
    completion_tokens_details: { reasoning_tokens: 4 } } },
  '[DONE]',
);

const anthropicResponse = () => sse(
  { type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 40,
    cache_creation_input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Thinking' } },
  { type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 13 } },
  { type: 'message_stop' },
);

const geminiResponse = () => sse({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'Thinking' }, { text: 'OK' }] } }],
  usageMetadata: { promptTokenCount: 70, cachedContentTokenCount: 40, candidatesTokenCount: 13, thoughtsTokenCount: 4 },
});

const cases: Array<{
  kind: ConfiguredProvider['kind']; modelId: string; response: () => Response;
  cap: (payload: Payload) => number | undefined;
  thinking?: (payload: Payload) => number | undefined;
  usage: [number, number, number, number, number];
}> = [
  { kind: 'custom', modelId: 'mock', response: openAIResponse, cap: (payload) => payload.max_tokens, usage: [30, 60, 10, 9, 4] },
  { kind: 'openai', modelId: 'gpt-5', response: openAIResponse, cap: (payload) => payload.max_completion_tokens, usage: [30, 60, 10, 9, 4] },
  { kind: 'anthropic', modelId: 'claude-sonnet-4', response: anthropicResponse, cap: (payload) => payload.max_tokens,
    thinking: (payload) => payload.thinking?.budget_tokens, usage: [20, 40, 10, 11, 2] },
  { kind: 'google', modelId: 'gemini-2.5-flash', response: geminiResponse, cap: (payload) => payload.generationConfig?.maxOutputTokens,
    thinking: (payload) => payload.generationConfig?.thinkingConfig?.thinkingBudget, usage: [30, 40, 0, 13, 4] },
];

for (const example of cases) {
  test(`${example.kind} sends its admitted output cap and settles disjoint provider counts`, async (t) => {
    const settled: Array<TurnTokenUsage | undefined> = [];
    let reserved = false;
    fakeFetch(t, (payload, init) => {
      assert.ok(reserved, 'reservation must exist before fetch');
      assert.equal(example.cap(payload), 1400);
      assert.equal(init.redirect, 'manual');
      if (example.thinking) {
        const budget = example.thinking(payload);
        assert.ok(budget !== undefined && budget > 0 && budget < 1400);
      }
      return example.response();
    });
    const res = await streamChatCompletion({ ...chat(example.kind, example.modelId), attemptBudget: ({ maxOutputTokens }) => {
      assert.ok(maxOutputTokens >= 1400);
      assert.equal(reserved, false);
      reserved = true;
      return { maxOutputTokens: 1400, settle: (usage) => settled.push(usage) };
    } });
    assert.equal(res.text, 'OK');
    const [inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens] = example.usage;
    assert.deepEqual(settled, [{ inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens, isEstimated: false }]);
  });
}

test('OpenAI re-reserves and re-caps every fallback and every transport retry', async (t) => {
  const timeline: string[] = [];
  const caps = [97, 61, 31, 21];
  let reserved = 0;
  let fetched = 0;
  fakeFetch(t, (payload) => {
    const index = fetched++;
    timeline.push(`fetch ${index}`);
    assert.equal(payload.max_tokens, caps[index]);
    assert.equal(payload.stream_options?.include_usage, index % 2 === 0 ? true : undefined);
    return [400, 503, 422][index] ? new Response(null, { status: [400, 503, 422][index] }) : openAIResponse();
  });
  const res = await streamChatCompletion({ ...chat(), maxRetries: 1, attemptBudget: () => {
    const index = reserved++;
    timeline.push(`reserve ${index}`);
    return { maxOutputTokens: caps[index], settle: (usage) => timeline.push(`settle ${index} ${usage ? 'reported' : 'unknown'}`) };
  } });
  assert.equal(res.text, 'OK');
  assert.deepEqual(timeline, [
    'reserve 0', 'fetch 0', 'settle 0 unknown', 'reserve 1', 'fetch 1', 'settle 1 unknown',
    'reserve 2', 'fetch 2', 'settle 2 unknown', 'reserve 3', 'fetch 3', 'settle 3 reported',
  ]);
});

test('tools and prior tool results are priced into admission; missing usage does not release that reservation', async (t) => {
  const estimates: number[] = [];
  const settlements: Array<TurnTokenUsage | undefined> = [];
  const attemptBudget: ProviderAttemptBudget = ({ inputTokens }) => {
    estimates.push(inputTokens);
    return { maxOutputTokens: 100, settle: (usage) => settlements.push(usage) };
  };
  fakeFetch(t, () => sse({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }, '[DONE]'));
  await streamChatCompletion({ ...chat(), attemptBudget });
  const res = await streamChatCompletion({
    ...chat(), attemptBudget,
    messages: [...chat().messages,
      { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'read', arguments: { path: 'a' }, rawArguments: '{"path":"a"}' }] },
      { role: 'tool', content: 'Result '.repeat(300), toolCallId: 'r', toolName: 'read' }],
    tools: [{ name: 'read', description: 'Read data', inputSchema: { type: 'object', properties: { path: {
      type: 'string', description: 'Tool schema '.repeat(300),
    } } } }],
  });
  assert.equal(estimates.length, 2);
  // Either of the two large fields alone is below this margin.
  assert.ok(estimates[1] > estimates[0] + 1200);
  assert.deepEqual(settlements, [undefined, undefined]);
  assert.ok(res.usage.isEstimated);
  assert.ok(res.usage.inputTokens >= estimates[1]);
});

for (const { kind, modelId, response } of cases) {
  test(`${kind} ${modelId} charges the reservation when an otherwise reported stream is aborted`, async (t) => {
    const controller = new AbortController();
    const settlements: Array<TurnTokenUsage | undefined> = [];
    fakeFetch(t, () => response());
    await streamChatCompletion({ ...chat(kind, modelId), signal: controller.signal,
      onTextDelta: () => controller.abort(),
      attemptBudget: () => ({ maxOutputTokens: 1400, settle: (usage) => settlements.push(usage) }),
    });
    assert.deepEqual(settlements, [undefined]);
  });
}

test('early OpenAI EOF and incomplete usage do not reconcile as complete provider counts', async (t) => {
  const settlements: Array<TurnTokenUsage | undefined> = [];
  const incomplete = [
    sse({ choices: [{ delta: { content: 'Partial' } }], usage: { prompt_tokens: 17, completion_tokens: 1 } }),
    sse({ choices: [{ finish_reason: 'stop', delta: { content: 'OK' } }], usage: { prompt_tokens: 17 } }, '[DONE]'),
  ];
  fakeFetch(t, () => incomplete.shift()!);
  for (let i = 0; i < 2; i++) {
    await streamChatCompletion({ ...chat(), attemptBudget: () => ({ maxOutputTokens: 100, settle: (usage) => settlements.push(usage) }) });
  }
  assert.deepEqual(settlements, [undefined, undefined]);
});

test('terminal markers without final output counts cannot reconcile earlier provisional stream usage', async (t) => {
  const responses = [
    sse({ choices: [{ delta: { content: 'Partial' } }], usage: { prompt_tokens: 17, completion_tokens: 1 } },
      { choices: [{ finish_reason: 'stop' }] }, '[DONE]'),
    sse({ type: 'message_start', message: { usage: { input_tokens: 17, output_tokens: 1 } } },
      { type: 'message_delta', usage: { output_tokens: 2 } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }),
    sse({ candidates: [{ content: { parts: [{ text: 'Partial' }] } }], usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 1 } },
      { candidates: [{ finishReason: 'STOP' }] }),
  ];
  const settlements: Array<TurnTokenUsage | undefined> = [];
  fakeFetch(t, () => responses.shift()!);
  for (const kind of ['custom', 'anthropic', 'google'] as const) {
    await streamChatCompletion({ ...chat(kind), attemptBudget: () => ({ maxOutputTokens: 100, settle: (usage) => settlements.push(usage) }) });
  }
  assert.deepEqual(settlements, [undefined, undefined, undefined]);
});

test('OpenAI usage-only snapshots stop being auditable when text, reasoning, or tool arguments follow', async (t) => {
  const settlements: Array<TurnTokenUsage | undefined> = [];
  const snapshot = { choices: [], usage: { prompt_tokens: 17, completion_tokens: 1 } };
  const deltas = [
    { content: 'More text' },
    { reasoning_content: 'More reasoning' },
    { tool_calls: [{ index: 0, id: 'r', function: { name: 'read', arguments: '{"path":"file"}' } }] },
  ];
  const responses = deltas.map((delta) => sse(
    { choices: [{ delta: { content: 'First' } }] }, snapshot,
    { choices: [{ delta }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]',
  ));
  fakeFetch(t, () => responses.shift()!);
  const attemptBudget: ProviderAttemptBudget = () => ({ maxOutputTokens: 100, settle: (usage) => settlements.push(usage) });
  const [text, reasoning, tool] = await Promise.all(deltas.map(() => streamChatCompletion({ ...chat(), attemptBudget })));
  assert.equal(text.text, 'FirstMore text');
  assert.equal(reasoning.thinking, 'More reasoning');
  assert.equal(tool.toolCalls[0]?.arguments.path, 'file');
  assert.deepEqual(settlements, [undefined, undefined, undefined]);
});

test('OpenAI cannot use an earlier finish reason to bless usage attached to a later nonterminal delta', async (t) => {
  const settlements: Array<TurnTokenUsage | undefined> = [];
  fakeFetch(t, () => sse(
    { choices: [{ delta: { content: 'Early' }, finish_reason: 'stop' }], usage: { prompt_tokens: 17, completion_tokens: 1 } },
    { choices: [{ delta: { content: 'Late' } }], usage: { prompt_tokens: 17, completion_tokens: 2 } },
    { choices: [{ delta: { content: ' last' }, finish_reason: 'stop' }] }, '[DONE]',
  ));
  await streamChatCompletion({ ...chat(), attemptBudget: () => ({ maxOutputTokens: 100, settle: (usage) => settlements.push(usage) }) });
  assert.deepEqual(settlements, [undefined]);
});

test('OpenAI still settles a fresh usage-only trailer or usage in the actual final choice', async (t) => {
  const settlements: Array<TurnTokenUsage | undefined> = [];
  const snapshot = { choices: [], usage: { prompt_tokens: 17, completion_tokens: 1 } };
  const usage = { prompt_tokens: 21, completion_tokens: 7 };
  const responses = [
    sse(snapshot, { choices: [{ delta: { content: 'Answer' } }] }, { choices: [], usage }, '[DONE]'),
    sse(snapshot, { choices: [{ delta: { content: 'Answer' }, finish_reason: 'stop' }], usage }),
  ];
  fakeFetch(t, () => responses.shift()!);
  for (let i = 0; i < 2; i++) {
    await streamChatCompletion({ ...chat(), attemptBudget: () => ({ maxOutputTokens: 100, settle: (counts) => settlements.push(counts) }) });
  }
  const expected = { inputTokens: 21, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 7, reasoningTokens: 0, isEstimated: false };
  assert.deepEqual(settlements, [expected, expected]);
});

test('Anthropic and Gemini retain the reservation when more content follows apparent final counts', async (t) => {
  const settlements: Array<TurnTokenUsage | undefined> = [];
  const responses = [
    sse({ type: 'message_start', message: { usage: { input_tokens: 17, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Late' } }, { type: 'message_stop' }),
    sse({ candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 2 } },
      { candidates: [{ content: { parts: [{ text: 'Late' }] } }] }, { candidates: [{ finishReason: 'STOP' }] }),
  ];
  fakeFetch(t, () => responses.shift()!);
  for (const kind of ['anthropic', 'google'] as const) {
    const response = await streamChatCompletion({ ...chat(kind), attemptBudget: () => ({
      maxOutputTokens: 100, settle: (usage) => settlements.push(usage),
    }) });
    assert.equal(response.text, 'Late');
  }
  assert.deepEqual(settlements, [undefined, undefined]);
});

test('Gemini cannot combine a final candidate count with stale counts for observed thoughts', async (t) => {
  const settlements: Array<TurnTokenUsage | undefined> = [];
  fakeFetch(t, () => sse(
    { usageMetadata: { promptTokenCount: 17, thoughtsTokenCount: 1 } },
    { candidates: [{ content: { parts: [{ thought: true, text: 'More reasoning' }] } }] },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Answer' }] } }],
      usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 4 } },
  ));
  const result = await streamChatCompletion({ ...chat('google'), attemptBudget: () => ({
    maxOutputTokens: 100, settle: (usage) => settlements.push(usage),
  }) });
  assert.equal(result.thinking, 'More reasoning');
  assert.deepEqual(settlements, [undefined]);
});

test('a clean nonstreaming OpenAI response settles its final JSON usage', async (t) => {
  const settlements: Array<TurnTokenUsage | undefined> = [];
  fakeFetch(t, () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
    usage: { prompt_tokens: 15, completion_tokens: 2 } }));
  await streamChatCompletion({ ...chat(), attemptBudget: () => ({ maxOutputTokens: 100, settle: (usage) => settlements.push(usage) }) });
  assert.deepEqual(settlements, [{ inputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 0, isEstimated: false }]);
});

test('unbudgeted OpenAI-compatible requests still use legacy fallback and output options', async (t) => {
  const sent: Payload[] = [];
  fakeFetch(t, (payload, init) => {
    assert.equal(init.redirect, undefined);
    sent.push(payload);
    return sent.length === 1 ? new Response(null, { status: 422 }) : openAIResponse();
  });
  const result = await streamChatCompletion({ ...chat('openai', 'gpt-5'), maxTokens: 250 });
  assert.equal(result.text, 'OK');
  assert.deepEqual(sent.map(({ max_tokens, max_completion_tokens, stream_options }) => [max_tokens, max_completion_tokens, stream_options]),
    [[250, undefined, { include_usage: true }], [250, undefined, undefined]]);
});

test('a denied OpenAI fallback is neither fetched nor normalized into a retryable transport error', async (t) => {
  const denial = new ProviderBudgetExceededError('max_total_steps_exceeded', 'socket timeout — one attempt allowed');
  let attempts = 0;
  let fetches = 0;
  const settlements: Array<TurnTokenUsage | undefined> = [];
  fakeFetch(t, () => {
    fetches++;
    return new Response(null, { status: 400 });
  });
  await assert.rejects(() => streamChatCompletion({ ...chat(), attemptBudget: () => {
    if (++attempts > 1) throw denial;
    return { maxOutputTokens: 100, settle: (usage) => settlements.push(usage) };
  } }), (err) => err === denial);
  assert.equal(attempts, 2);
  assert.equal(fetches, 1);
  assert.deepEqual(settlements, [undefined]);
});

test('an invalid returned allowance does not fall back to an uncapped request', async (t) => {
  const settlements: Array<TurnTokenUsage | undefined> = [];
  const fetch = t.mock.method(globalThis, 'fetch', async () => openAIResponse());
  await assert.rejects(() => streamChatCompletion({ ...chat(), attemptBudget: () => ({
    maxOutputTokens: 0, settle: (usage) => settlements.push(usage),
  }) }), { name: 'ProviderBudgetExceededError', reason: 'max_token_budget_exceeded' });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(settlements, [undefined]);
});

function role(): RunRoleSessionParams {
  const { provider, modelId, effort } = chat();
  const key = `${provider.id}::${modelId}`;
  return {
    role: 'explorer',
    binding: { alias: key, provider, modelRef: { key, modelId, providerId: provider.id, providerName: provider.name } },
    config: createEmptyConfig(), effort,
    systemPrompt: 'Respond after inspecting the evidence.', userPrompt: 'Inspect',
    registry: new ToolRegistry(), fileState: new FileStateCache(), workspaceCwd: process.cwd(),
    signal: new AbortController().signal, idleTimeoutMs: 0,
  };
}

const completeUsage: TurnTokenUsage = { inputTokens: 27, cacheReadTokens: 5, cacheWriteTokens: 4,
  outputTokens: 3, reasoningTokens: 1, isEstimated: false };
function answer(text = 'OK', toolCalls: LlmToolCall[] = []): StreamChatResult {
  return { text, thinking: '', toolCalls, stopReason: toolCalls.length ? 'tool_use' : 'end_turn', usage: completeUsage };
}

function call(id: string, name: string, args: Record<string, unknown>): LlmToolCall {
  return { id, name, arguments: args, rawArguments: JSON.stringify(args) };
}

test('an injected runner is admitted and capped on each role retry', async () => {
  const timeline: string[] = [];
  let reservations = 0;
  let calls = 0;
  const registry = new ToolRegistry().register({
    name: 'tool', description: 'Run a tool', inputSchema: { description: 'Large schema '.repeat(500) },
    activityKind: 'thinking', execute: async () => ({ output: 'OK', activityTitle: 'OK' }),
  });
  const result = await runRoleSession({ ...role(), registry,
    attemptBudget: ({ inputTokens }) => {
      assert.ok(inputTokens > 1000, 'tool schemas count toward injected admission');
      const index = reservations++;
      timeline.push(`reserve ${index}`);
      return { maxOutputTokens: 200 - index, settle: (usage) => timeline.push(`${index} ${usage ? 'reported' : 'unknown'}`) };
    },
    llmRunner: async ({ maxOutputTokens, attemptBudget }) => {
      const index = calls++;
      timeline.push(`runner ${index}`);
      assert.equal(maxOutputTokens, 200 - index);
      assert.equal(attemptBudget, undefined);
      if (index === 0) throw new Error('503 try again');
      return answer();
    },
  });
  assert.equal(result.finalText, 'OK');
  assert.deepEqual(timeline, ['reserve 0', 'runner 0', '0 unknown', 'reserve 1', 'runner 1', '1 reported']);
});

test('the production runner is admitted only at fetch, including when passed explicitly', async (t) => {
  let sends = 0;
  let admitted = 0;
  const receipts: Array<TurnTokenUsage | undefined> = [];
  fakeFetch(t, (payload) => {
    assert.equal(++sends, admitted);
    assert.equal(payload.max_tokens, 300);
    return openAIResponse();
  });
  for (const llmRunner of [undefined, streamChatCompletion]) {
    const result = await runRoleSession({ ...role(), llmRunner, attemptBudget: () => {
      admitted++;
      return { maxOutputTokens: 300, settle: (usage) => receipts.push(usage) };
    } });
    assert.equal(result.finalText, 'OK');
  }
  assert.equal(sends, 2);
  assert.equal(admitted, 2);
  assert.equal(receipts.length, 2);
});

test('an injected wrapper forwarding the preauthorized cap cannot resend on HTTP 422', async (t) => {
  let sends = 0;
  fakeFetch(t, (payload) => {
    assert.equal(payload.max_tokens, 300);
    return ++sends === 1 ? new Response(null, { status: 422 }) : openAIResponse();
  });
  const receipts: Array<TurnTokenUsage | undefined> = [];
  await assert.rejects(() => runRoleSession({ ...role(), llmRunner: (params) => streamChatCompletion(params),
    attemptBudget: () => ({ maxOutputTokens: 300, settle: (usage) => receipts.push(usage) }),
  }), { name: 'RoleExecutionError', retryable: false });
  assert.equal(sends, 1);
  assert.deepEqual(receipts, [undefined]);
});

test('the structured JSON repair cannot use a second call after a typed budget denial', async () => {
  const denial = new ProviderBudgetExceededError('max_total_steps_exceeded', '503 try again is not a transport error');
  const receipts: Array<TurnTokenUsage | undefined> = [];
  let admitted = 0;
  let calls = 0;
  await assert.rejects(() => runStructuredJsonRole({ ...role(),
    validator: (value) => ({ ok: true, value }),
    llmRunner: async () => answer(++calls === 1 ? 'Not JSON' : '{}'),
    attemptBudget: () => {
      if (++admitted > 1) throw denial;
      return { maxOutputTokens: 300, settle: (usage) => receipts.push(usage) };
    },
  }), (err) => err === denial);
  assert.equal(isRetryableRoleError(denial), false);
  assert.equal(admitted, 2);
  assert.equal(calls, 1);
  assert.deepEqual(receipts, [completeUsage]);
});

test('a typed denial from an injected runner propagates even if the parent signal has just aborted', async () => {
  const controller = new AbortController();
  const denial = new ProviderBudgetExceededError('max_token_budget_exceeded', '503 try again');
  const receipts: Array<TurnTokenUsage | undefined> = [];
  await assert.rejects(() => runRoleSession({ ...role(), signal: controller.signal,
    llmRunner: async () => { controller.abort(); throw denial; },
    attemptBudget: () => ({ maxOutputTokens: 300, settle: (usage) => receipts.push(usage) }),
  }), (err) => err === denial);
  assert.deepEqual(receipts, [undefined]);
});

test('a delegated tool budget denial escapes the role after an in-flight parallel sibling finishes', async () => {
  const denial = new ProviderBudgetExceededError('max_token_budget_exceeded', 'another branch used the allowance');
  let release!: () => void;
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const readOnly = { activityKind: 'thinking' as const, inputSchema: { type: 'object' },
    isReadOnly: () => true, isConcurrencySafe: () => true };
  const registry = new ToolRegistry()
    .register({ ...readOnly, name: 'denied', description: 'A denied delegation', execute: async () => { throw denial; } })
    .register({ ...readOnly, name: 'sibling', description: 'An in-flight delegation', execute: async () => {
      started();
      await gate;
      events.push('sibling finished');
      return { output: 'done', activityTitle: 'done' };
    } });
  let calls = 0;
  const outcome = runRoleSession({ ...role(), registry, llmRunner: async () =>
    ++calls === 1 ? answer('', [call('d', 'denied', {}), call('s', 'sibling', {})]) : answer(),
  }).then(() => { events.push('role returned'); return undefined; }, (err: unknown) => { events.push('role returned'); return err; });
  await running;
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  assert.equal(await outcome, denial);
  assert.deepEqual(events, ['sibling finished', 'role returned']);
  assert.equal(calls, 1);
});

test('read dedup uses only evidence from an actual prior provider request, never a sibling or fresh role', async (t) => {
  const workspaceCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-role-evidence-'));
  t.after(() => fs.rmSync(workspaceCwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workspaceCwd, 'proof.txt'), 'Inspect this evidence.');
  const params = { ...role(), workspaceCwd, registry: createExplorerRegistry(), maxSteps: 4 };
  const read = (id: string) => call(id, 'read', { path: 'proof.txt' });
  let turn = 0;
  await runRoleSession({ ...params, llmRunner: async ({ messages }) => {
    const results = messages.filter((msg) => msg.role === 'tool').map((msg) => msg.content);
    switch (++turn) {
      case 1: return answer('', [read('a'), read('b')]);
      case 2:
        assert.deepEqual(results, ['1: Inspect this evidence.', '1: Inspect this evidence.']);
        return answer('', [read('c')]);
      default:
        assert.match(results[2], /File unchanged since last read/);
        return answer();
    }
  } });
  assert.equal(turn, 3);
  await runRoleSession({ ...params, llmRunner: async ({ messages }) => {
    const result = messages.find((msg) => msg.role === 'tool');
    if (!result) return answer('', [read('fresh')]);
    assert.equal(result.content, '1: Inspect this evidence.');
    return answer();
  } });
});
