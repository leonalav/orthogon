import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentTurn, type LlmRunner } from '../src/core/agent.js';
import { createDefaultPermissionConfig, type ConfiguredProvider } from '../src/core/config.js';
import {
  type LlmMessage,
  serializeAnthropicMessages,
  serializeGeminiContents,
  serializeOpenAIMessages,
} from '../src/core/llm.js';
import {
  detectImageMediaType,
  extractImageDimensions,
  formatAttachmentChip,
  type MediaAttachment,
  readImageFromPath,
  toAttachmentSummary,
} from '../src/core/media.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import { inspectWorkspace } from '../src/core/workspace.js';
import { resolveLocalDirAction } from '../src/ui/screens/WorkspaceScreen.js';

function makeMinimalPng(width = 320, height = 240): Buffer {
  // Valid 8-byte PNG signature + IHDR chunk (enough for header & dimension inspection)
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

test('resolveLocalDirAction prompts confirm-create when typed local directory does not exist', () => {
  const target = path.resolve('A:\\poses');
  const decision = resolveLocalDirAction(undefined, {
    exists: false,
    resolvedDir: target,
    browseDir: path.dirname(target),
    parent: null,
    children: [],
  });
  assert.deepEqual(decision, { action: 'confirm-create', targetPath: target });

  const existing = resolveLocalDirAction(undefined, {
    exists: true,
    resolvedDir: target,
    browseDir: target,
    parent: path.dirname(target),
    children: [],
  });
  assert.deepEqual(existing, { action: 'select', targetPath: target });
});

test('media utilities detect PNG/JPEG/GIF/WebP, read dimensions, enforce limits, and strip base64 from summaries', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-media-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pngBuf = makeMinimalPng(640, 480);
  assert.equal(detectImageMediaType(pngBuf), 'image/png');
  assert.deepEqual(extractImageDimensions(pngBuf, 'image/png'), { width: 640, height: 480 });

  assert.equal(detectImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])), 'image/jpeg');
  assert.equal(detectImageMediaType(Buffer.from('GIF89a\x10\x00\x20\x00', 'binary')), 'image/gif');
  assert.deepEqual(
    extractImageDimensions(Buffer.from('GIF89a\x10\x00\x20\x00', 'binary'), 'image/gif'),
    { width: 16, height: 32 },
  );
  assert.equal(detectImageMediaType(Buffer.from('RIFF\x00\x00\x00\x00WEBP')), 'image/webp');
  assert.equal(detectImageMediaType(Buffer.from('not an image')), null);

  const imgPath = path.join(tmp, 'shot.png');
  fs.writeFileSync(imgPath, pngBuf);
  const att = readImageFromPath(imgPath, tmp);
  assert.equal(att.mediaType, 'image/png');
  assert.equal(att.width, 640);
  assert.equal(att.height, 480);
  assert.equal(att.base64, pngBuf.toString('base64'));

  const summary = toAttachmentSummary(att);
  assert.equal('base64' in summary, false);
  assert.ok(formatAttachmentChip(summary, 0).includes('Image #1'));
  assert.ok(formatAttachmentChip(summary, 0).includes('640x480'));

  assert.throws(() => readImageFromPath(imgPath, tmp, 10), /exceeds/i);
  const txtPath = path.join(tmp, 'notes.txt');
  fs.writeFileSync(txtPath, 'hello', 'utf8');
  assert.throws(() => readImageFromPath(txtPath, tmp), /unsupported|not a supported image/i);
});

test('multimodal serialization works across OpenAI, Anthropic, Gemini, and runAgentTurn', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-llm-media-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pngBuf = makeMinimalPng(128, 128);
  const b64 = pngBuf.toString('base64');
  const attachment: MediaAttachment = {
    id: 'img_1',
    kind: 'image',
    mediaType: 'image/png',
    label: 'shot.png',
    sizeBytes: pngBuf.length,
    width: 128,
    height: 128,
    base64: b64,
  };

  const msgs: LlmMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Describe this screenshot', attachments: [attachment] },
  ];

  const oai = serializeOpenAIMessages(msgs);
  assert.ok(Array.isArray(oai[1].content));
  const oaiParts = oai[1].content as Array<Record<string, unknown>>;
  assert.equal(oaiParts[0].type, 'text');
  assert.equal(oaiParts[1].type, 'image_url');
  assert.equal((oaiParts[1].image_url as { url: string }).url, `data:image/png;base64,${b64}`);

  const ant = serializeAnthropicMessages(msgs);
  const antParts = ant[0].content as Array<Record<string, unknown>>;
  assert.equal(antParts[0].type, 'image');
  assert.deepEqual(antParts[0].source, {
    type: 'base64',
    media_type: 'image/png',
    data: b64,
  });
  assert.equal(antParts[1].type, 'text');

  const gem = serializeGeminiContents(msgs);
  const gemParts = gem[0].parts as Array<Record<string, unknown>>;
  assert.deepEqual(gemParts[0], { inlineData: { mimeType: 'image/png', data: b64 } });
  assert.deepEqual(gemParts[1], { text: 'Describe this screenshot' });

  let seenUserAttachments: MediaAttachment[] | undefined;
  const mockLlm: LlmRunner = async (params) => {
    const userMsg = params.messages.find((m) => m.role === 'user') as
      | Extract<LlmMessage, { role: 'user' }>
      | undefined;
    seenUserAttachments = userMsg?.attachments;
    return {
      text: 'Looks like a 128x128 PNG.',
      thinking: '',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: {
        inputTokens: 300,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 10,
        reasoningTokens: 0,
        isEstimated: false,
      },
    };
  };

  const provider: ConfiguredProvider = {
    id: 'mock',
    kind: 'openai',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    selectedModels: ['mock-vision'],
  };

  const res = await runAgentTurn({
    provider,
    modelId: 'mock-vision',
    effort: 'low',
    mode: 'ASK',
    workspace: inspectWorkspace(tmp),
    sessionId: 'sess_media',
    priorEntries: [],
    userPrompt: 'What is in this image?',
    attachments: [attachment],
    readFiles: [],
    registry: createDefaultToolRegistry(),
    fileState: new FileStateCache(20),
    permissionConfig: createDefaultPermissionConfig(),
    permissionSessionState: createPermissionSessionState(),
    signal: new AbortController().signal,
    llmRunner: mockLlm,
    onRequestApproval: async () => ({ action: 'allow-once' }),
  });

  assert.equal(res.text, 'Looks like a 128x128 PNG.');
  assert.equal(seenUserAttachments?.length, 1);
  assert.equal(seenUserAttachments?.[0].base64, b64);
});
