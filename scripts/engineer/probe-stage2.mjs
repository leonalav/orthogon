// Use the approved Stage 2 environment and a separate invocation per model.
import { createHash } from 'node:crypto';
import { streamChatCompletion } from '../../dist/core/llm.js';

const model = process.env.MODEL_NAME;
const baseUrl = process.env.MODEL_BASE_URL;
const apiKey = process.env.MODEL_API_KEY;
if (!model || !baseUrl || !apiKey ||
    !['claude-opus-5-5', 'gemini-4-argon'].includes(model) ||
    process.env.MODEL_API !== 'google-cloud/' + model) {
  console.error('Set MODEL_API, MODEL_NAME, MODEL_BASE_URL and MODEL_API_KEY for the approved Stage 2 model.');
  process.exit(2);
}

const system = 'You are checking an inference proxy. Reply with the number 7. ' +
  Array.from({ length: 700 }, (_, i) => 'This synthetic reference entry identifies independent item ' + i + '.').join('\n');
const provider = { id: 'stage2-probe', name: 'Stage 2', kind: 'custom', baseUrl, apiKey, selectedModels: [model] };
const efforts = model === 'gemini-4-argon' ? ['low', 'medium', 'high'] : ['medium', 'medium'];
let failed = false;
for (const [i, effort] of efforts.entries()) {
  try {
    const response = await streamChatCompletion({
      provider, modelId: model, effort, pleInference: true,
      messages: [{ role: 'system', content: system }, { role: 'user', content: 'Return 7. Probe ' + (i + 1) }],
      maxOutputTokens: 4096, maxRetries: 0, signal: AbortSignal.timeout(120_000),
    });
    console.log(JSON.stringify({ model, effort, accepted: true, usage: response.usage, stopReason: response.stopReason,
      prefixSha256: createHash('sha256').update(system).digest('hex') }));
  } catch (error) {
    // Proxy errors may contain request data. Only emit classification and status.
    console.log(JSON.stringify({ model, effort, accepted: false, httpStatus: error?.status ?? null }));
    failed = true;
  }
}
if (failed) process.exitCode = 1;
