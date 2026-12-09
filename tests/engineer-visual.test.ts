import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { PNG } from 'pngjs';
import { runEngineerCommand } from '../src/core/engineer/command.js';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import { createPdfAdapter } from '../src/core/engineer/pdf.js';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';
import { engineerPdf } from './fixtures/engineer-pdf.js';

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engineer-visual-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'input');
  fs.mkdirSync(root);
  const raster = new PNG({ width: 96, height: 64 });
  for (let y = 10; y < 50; y++) raster.data[(y * 96 + 40) * 4 + 3] = 255;
  fs.writeFileSync(path.join(root, 'Linework.png'), PNG.sync.write(raster));
  fs.writeFileSync(path.join(root, 'Sheets.pdf'), engineerPdf());
  return { root, task: '', runDir: path.join(directory, 'run') };
}

test('shipped drawing commands crop original pixels and rotated PDF source coordinates after reopening', async t => {
  const options = fixture(t);
  const index = await setupEngineer(options);
  const [image, pdf] = index.fileMap.files;
  assert.deepEqual(image.image, { format: 'PNG', width: 96, height: 64 });
  const command = async (name: string, file: string, ...args: string[]) =>
    JSON.parse(await runEngineerCommand([name, options.runDir, file, ...args]));
  const overview = await command('render', pdf.id, '--page', '4', '--scale', '0.5');
  assert.deepEqual([overview.locator.page, overview.locator.label, overview.rotation, overview.width, overview.height],
    [4, 'A-22', 90, 120, 140]);
  // The PDF places the glyph baseline at user coordinates (45,100) in CropBox [20,30,300,270].
  // With clockwise rotation its displayed baseline begins at (70,25). Allow 2 source points
  // for glyph bearings and 1 pixel for raster rounding.
  const quote = JSON.parse(index.search({ query: 'Turned label' })).items[0];
  assert.ok(Math.abs(quote.locator.box[1] - 25) <= 2);
  const crop = await command('render', pdf.id, '--page', '4', '--box', '60,20,84,100', '--scale', '3');
  assert.deepEqual([crop.locator, crop.rotation, crop.width, crop.height, crop.sourceToPixels], [
    { page: 4, label: 'A-22', box: [60, 20, 84, 100] }, 90, 72, 240, [3, 3, -180, -60],
  ]);
  const [sx, sy, tx, ty] = crop.sourceToPixels;
  const pixels = [70 * sx + tx, 25 * sy + ty];
  assert.deepEqual(pixels, [30, 15]);
  assert.deepEqual([(pixels[0] - tx) / sx, (pixels[1] - ty) / sy], [70, 25]);
  const png = PNG.sync.read(fs.readFileSync(crop.path));
  assert.ok(png.data.subarray((14 * png.width + 17) * 4, (78 * png.width + 32) * 4).some((v, i) => i % 4 !== 3 && v < 32));
  const detail = await command('render', image.id, '--box', '35,8,45,20');
  const line = PNG.sync.read(fs.readFileSync(detail.path));
  assert.deepEqual([...line.data.subarray(0, 4)], [255, 255, 255, 255]);
  assert.deepEqual([...line.data.subarray((2 * 10 + 5) * 4, (2 * 10 + 5) * 4 + 4)], [0, 0, 0, 255]);
  await assert.rejects(command('render', pdf.id, '--page', '6'), /page.*1.*5/i);
  await assert.rejects(command('render', image.id, '--box', '95,0,97,10'), /bounds/i);
  fs.unlinkSync(path.join(options.root, 'Sheets.pdf'));
  assert.equal((await command('render', pdf.id, '--page', '4', '--box', '60,20,84,100', '--scale', '3')).cropId, crop.cropId);
  assert.equal(openEngineer(options.runDir).promptPrefix, index.promptPrefix);
});

test('one-shot reads send a single crop and persist only corroboratable, located text', async t => {
  const options = fixture(t);
  const index = await setupEngineer(options);
  const image = index.fileMap.files[0];
  const render = JSON.parse(await runEngineerCommand(['render', options.runDir, image.id, '--box', '35,8,45,20']));
  const requests: any[] = [];
  const replies = ['18', '18', '16'];
  const tools = createEngineerTools(index, { vision: {
    model: 'google-cloud/gemini-4-argon',
    request: async (request: any) => {
      requests.push(request);
      if (!replies.length) throw new Error('Image rejected');
      const value = replies.shift();
      return { text: JSON.stringify({ observations: [{ text: value + ' mm', value, units: 'mm', box: [2, 2, 8, 8] }] }),
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, isEstimated: false } };
    },
  } });
  const inspect = tools.find(tool => tool.name === 'engineer_inspect')!;
  const ask = async (confirm?: string) => {
    const result = await inspect.execute({
      cropId: render.cropId, question: 'What dimension is shown?', confirm,
    }, {} as ToolExecutionContext);
    assert.equal(result.attachments, undefined);
    assert.doesNotMatch(result.output, /base64|image_url|attachment/i);
    return JSON.parse(result.output);
  };
  const unavailable = await index.inspect(render.cropId, 'What dimension is shown?');
  assert.equal(unavailable.capability, 'unavailable');
  const initial = await ask(unavailable.id);
  assert.equal(initial.status, 'unresolved');
  assert.deepEqual(initial.observations[0].locator, { box: [37, 10, 43, 16] });
  assert.equal(initial.observations[0].fileId, image.id);
  assert.equal((await ask(initial.id)).status, 'corroborated');
  const conflict = await ask(initial.id);
  assert.equal(conflict.status, 'unresolved');
  assert.deepEqual(conflict.observations.map((read: any) => read.value), ['18', '18', '16']);
  const rejected = await ask(initial.id);
  assert.equal(rejected.status, 'unresolved');
  assert.equal(rejected.capability, 'rejected');
  for (const request of requests) {
    assert.equal(request.model, 'google-cloud/gemini-4-argon');
    assert.equal(request.question, 'What dimension is shown?');
    assert.deepEqual(request.crop, fs.readFileSync(render.path));
  }
  const transcript = await runEngineerCommand(['visual-evidence', options.runDir, initial.id]);
  assert.equal(JSON.parse(transcript).status, 'unresolved');
  assert.doesNotMatch(transcript, /base64|image_url|attachment/i);
  assert.equal(index.promptPrefix, openEngineer(options.runDir).promptPrefix);
});

const pleRoot = process.env.ENGINEER_PLE_ROOT;
const realOcr = process.env.ENGINEER_REAL_OCR === '1';

test('real OCR locates scanned-only content alongside exact vector text and contains page faults', {
  skip: !realOcr && 'set ENGINEER_REAL_OCR=1 with Tesseract and Pillow installed',
}, async t => {
  const options = fixture(t);
  const width = 720;
  const height = 180;
  const python = process.env.ENGINEER_PDF_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const bytes = execFileSync(python, ['-c', [
    'from PIL import Image, ImageDraw, ImageFont',
    'import sys',
    'image = Image.new("L", (720, 180), "white")',
    'draw = ImageDraw.Draw(image)',
    'draw.text((50, 65), "SCAN ONLY 18 mm", fill=0, font=ImageFont.load_default(size=40))',
    'draw.text((50, 135), "EXCEPTION 12 mm", fill=0, font=ImageFont.load_default(size=32))',
    'sys.stdout.buffer.write(image.tobytes())',
  ].join('\n')]);
  fs.writeFileSync(path.join(options.root, 'Sheets.pdf'), engineerPdf({ width, height, bytes }));
  const index = await setupEngineer(options);
  const [, pdf] = index.fileMap.files;
  const search = (query: string) => JSON.parse(index.search({ query })).items;
  assert.equal(pdf.status, 'extracted', JSON.stringify(pdf.diagnostics));
  const scan = search('SCAN ONLY 18 mm');
  assert.deepEqual(scan.map((item: any) => [item.source, item.locator.page, item.locator.label]), [
    ['ocr', 2, 'A-20'], ['ocr', 3, 'A-21'],
  ]);
  // The image's original left margin maps to 56.7 pt and its top edge to 200 pt on page 2.
  assert.ok(Math.abs(scan[0].locator.box[0] - 57) <= 2);
  assert.ok(scan[0].locator.box[1] > 221 && scan[0].locator.box[3] < 245);
  assert.ok(scan[1].locator.box[3] < 165);
  const swept = await index.sweep(pdf.id);
  assert.deepEqual(swept.coverage.map(page => page.locator.page), [1, 2, 3, 4, 5]);
  const detail = swept.coverage[2].text.find(item => item.text === 'EXCEPTION 12 mm');
  assert.ok(detail);
  assert.equal(detail.source, 'ocr');
  assert.ok(detail.locator && 'page' in detail.locator && detail.locator.page === 3
    && detail.locator.box && detail.locator.box[1] > 160 && detail.locator.box[3] <= 180);
  for (const term of ['Title: Lift Station', 'Sheet: D-02', 'Revision: B', '6.0 mm']) {
    assert.deepEqual([search(term)[0].source, search(term)[0].locator.page, search(term)[0].text], ['vector', 2, term]);
  }
  assert.deepEqual(search('6.0 mm').map((item: any) => item.locator.page), [2, 4]);
  const dimension = search('6.0 mm')[1];
  assert.deepEqual([dimension.locator.page, dimension.locator.label], [4, 'A-22']);
  // The 5 pt glyphs start at user coordinates (140,170). The rotated displayed baseline begins at (140,120).
  assert.ok(Math.abs(dimension.locator.box[1] - 120) <= 2);
  const overview = await index.render({ fileId: pdf.id, page: 4, scale: 0.5 });
  assert.deepEqual([overview.width, overview.height], [120, 140]);
  const crop = await index.render({ fileId: pdf.id, page: 4, box: [134, 116, 149, 146], scale: 4 });
  assert.deepEqual([crop.sourceBounds, crop.width, crop.height, crop.sourceToPixels],
    [[20, 30, 300, 270], 60, 120, [4, 4, -536, -464]]);
  assert.ok(PNG.sync.read(fs.readFileSync(crop.path)).data.some((pixel, i) => i % 4 !== 3 && pixel < 32));
  assert.equal(JSON.parse(await runEngineerCommand(['map', options.runDir])).files[1].pages[1].drawingLabels
    .find((label: any) => label.kind === 'sheet').text, 'Sheet: D-02');
  const failed = await setupEngineer({ ...options, runDir: options.runDir + '-fault',
    adapters: { '.pdf': createPdfAdapter({ visual: true, faultOcr: 2 }) } });
  assert.deepEqual(failed.fileMap.files[1].diagnostics[0].locator, { page: 2, label: 'A-20', box: [40, 200, 280, 260] });
  assert.equal(JSON.parse(failed.search({ query: 'SCAN ONLY 18 mm' })).items[0].locator.page, 3);
  assert.equal(JSON.parse(failed.search({ query: 'Revision: B' })).items[0].locator.page, 2);
});

test('a governing sweep accounts for all pages and retains incomplete regions across retries', async t => {
  const options = fixture(t);
  const index = await setupEngineer(options);
  const [, pdf] = index.fileMap.files;
  let requests = 0;
  const binding = { model: 'google-cloud/gemini-4-argon', request: async () => {
    if (++requests === 2) throw new Error('Provider rejected image');
    return { text: JSON.stringify({ observations: [
      { text: 'Min 18 mm', value: '18', units: 'mm', box: [350, 360, 390, 380] },
      { text: 'Exception 12 mm', value: '12', units: 'mm', box: [450, 460, 490, 480] },
    ] }) };
  } };
  const first = await index.sweep(pdf.id, binding);
  assert.deepEqual(first.coverage.map(page => page.locator.page), [1, 2, 3, 4, 5]);
  assert.match(first.coverage[2].regions[0].diagnostic!, /failed/);
  const evidence = await index.visualEvidence(first.coverage[1].regions[0].evidenceId!);
  assert.equal(evidence.status, 'unresolved');
  assert.deepEqual(evidence.observations.map(read => [read.value, read.units, read.locator]), [
    ['18', 'mm', { page: 2, label: 'A-20', box: [175, 180, 195, 190] }],
    ['12', 'mm', { page: 2, label: 'A-20', box: [225, 230, 245, 240] }],
  ]);
  const reopened = openEngineer(options.runDir);
  const sweepTools = createEngineerTools(reopened, { vision: binding });
  const sweep = sweepTools.find(tool => tool.name === 'engineer_sweep')!;
  const readSweep = sweepTools.find(tool => tool.name === 'engineer_sweep_read')!;
  const result = await sweep.execute({ fileId: pdf.id }, {} as ToolExecutionContext);
  assert.deepEqual(JSON.parse(result.output), { sweepId: first.sweepId, pages: 5, regions: 2, unresolved: 2 });
  const coverage = await readSweep.execute({ id: first.sweepId }, {} as ToolExecutionContext);
  assert.equal(coverage.isError, undefined, coverage.output);
  const retried = JSON.parse(JSON.parse(coverage.output).items[0].text);
  assert.equal(retried.coverage[1].regions[0].evidenceId, evidence.id);
  assert.equal(retried.coverage[2].regions[0].diagnostic, undefined);
  assert.equal(requests, 3);
  assert.equal(reopened.promptPrefix, index.promptPrefix);
});

test('pinned development drawing is indexed and renderable through /engineer', {
  skip: !pleRoot && 'set ENGINEER_PLE_ROOT to the pinned snapshot root',
}, async t => {
  const options = fixture(t);
  const source = path.join(pleRoot!,
    'tasks/data-hall-mep-routing-offset/environment/filesystem/dc_model__hall_seed005_d100__mep_routing/input/E-101.png');
  const bytes = fs.readFileSync(source);
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  assert.equal(hash(bytes), '4718ba769559930354c60af6b4c109fa1d65af45f0f67cb676f7574ca8188674');
  fs.writeFileSync(path.join(options.root, 'E-101.png'), bytes);
  const index = await setupEngineer(options);
  const [drawing] = index.fileMap.files;
  assert.deepEqual(drawing.image, { format: 'PNG', width: 1600, height: 1100 });
  // Source ink bounds were measured in the original composite independently of the adapter.
  const region = [901, 895, 937, 903];
  const crop = JSON.parse(await runEngineerCommand(['render', options.runDir, drawing.id, '--box', '899,893,939,905']));
  assert.deepEqual([crop.width, crop.height, crop.locator.box], [40, 12, [899, 893, 939, 905]]);
  const original = PNG.sync.read(bytes);
  const assertSourcePixels = (raster: PNG, x: number, y: number) => {
    for (let row = 0; row < raster.height; row++) {
      for (let column = 0; column < raster.width; column++) {
        const from = ((row + y) * original.width + column + x) * 4;
        const to = (row * raster.width + column) * 4;
        for (let channel = 0; channel < 3; channel++) {
          const alpha = original.data[from + 3] / 255;
          const expected = Math.round(original.data[from + channel] * alpha + 255 * (1 - alpha));
          assert.equal(raster.data[to + channel], expected);
        }
        assert.equal(raster.data[to + 3], 255);
      }
    }
  };
  const ink = PNG.sync.read(fs.readFileSync(crop.path));
  assertSourcePixels(ink, 899, 893);
  const adjacent = await index.render({ fileId: drawing.id, box: [899, 909, 939, 921] });
  const adjacentPixels = PNG.sync.read(fs.readFileSync(adjacent.path));
  assertSourcePixels(adjacentPixels, 899, 909);
  assert.notDeepEqual(ink.data, adjacentPixels.data);
  if (realOcr) {
    const expectedWord = '158d17700a40830c549502cff17e1f34e25d47898357063f30f601a089037a9c';
    let word: string | undefined;
    let continuation: string | undefined;
    do {
      const response = JSON.parse(index.read({ fileId: drawing.id, continuation }));
      word = response.items.flatMap((item: any) => item.text.split(/\s+/)).find((text: string) => hash(text) === expectedWord);
      continuation = response.continuation;
    } while (!word && continuation);
    assert.ok(word, 'fixture word must be recognized');
    const hits = JSON.parse(index.search({ query: word })).items.filter((hit: any) => hit.fileId === drawing.id && hit.source === 'ocr');
    const matches = (box: number[]) => box.every((coordinate, i) => Math.abs(coordinate - region[i]) <= 3);
    assert.ok(hits.some((hit: any) => matches(hit.locator.box)), 'the independently measured region must resolve');
    assert.ok(hits.filter((hit: any) => matches(hit.locator.box)).every((hit: any) =>
      hit.locator.box[3] < adjacent.locator.box![1]));
  }
});

test('visual inspect clamps minor edge-rounding overshoot, allows null value/units, includes crop dimensions, and rejects gross bounds', async t => {
  const { bindEngineerVision } = await import('../src/core/engineer/visual.js');
  const options = fixture(t);
  const index = await setupEngineer(options);
  const image = index.fileMap.files[0];
  const crop = await index.render({ fileId: image.id, box: [35, 8, 45, 20] });
  assert.deepEqual([crop.width, crop.height], [10, 12]);

  let seenPrompt = '';
  let mode: 'edge' | 'gross' = 'edge';
  const vision = bindEngineerVision({
    modelId: 'z-ai/glm-5.3-flash',
    provider: { id: 'glm', name: 'GLM', kind: 'custom', baseUrl: 'https://fixture.invalid/v1', apiKey: 'test', selectedModels: ['z-ai/glm-5.3-flash'] },
    pleInference: false,
  }, async params => {
    seenPrompt = params.messages[0].content;
    return {
      text: JSON.stringify({
        observations: mode === 'edge'
          ? [{ text: 'EDGE LABEL', value: null, units: null, box: [2, 2, crop.width + 1, crop.height + 2] }]
          : [{ text: 'OUT OF BOUNDS', box: [2, 2, crop.width + 20, crop.height] }],
      }),
      thinking: '', stopReason: 'end_turn', toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, isEstimated: false },
    };
  });

  const accepted = await index.inspect(crop.cropId, 'Read label', vision);
  assert.match(seenPrompt, /10x12 pixels/);
  assert.equal(accepted.capability, 'accepted');
  assert.equal(accepted.observations.length, 1);
  assert.deepEqual(accepted.observations[0].locator, { box: [37, 10, 45, 20] });
  assert.equal(accepted.observations[0].value, undefined);
  assert.equal(accepted.observations[0].units, undefined);

  mode = 'gross';
  const rejected = await index.inspect(crop.cropId, 'Read label', vision);
  assert.equal(rejected.capability, 'invalid-response');
});

test('standalone images accept page 1 (rejecting page 2+) and sweep at native scale 1', async t => {
  const options = fixture(t);
  const sheet = new PNG({ width: 1600, height: 1100 });
  const wide = new PNG({ width: 2200, height: 100 });
  fs.writeFileSync(path.join(options.root, 'Sheet.png'), PNG.sync.write(sheet));
  fs.writeFileSync(path.join(options.root, 'Wide.png'), PNG.sync.write(wide));
  const index = await setupEngineer(options);
  const sheetFile = index.fileMap.files.find(file => file.relativePath === 'Sheet.png')!;
  const wideFile = index.fileMap.files.find(file => file.relativePath === 'Wide.png')!;

  const omitted = await index.render({ fileId: sheetFile.id, box: [0, 0, 20, 20] });
  const pageOne = await index.render({ fileId: sheetFile.id, page: 1, box: [0, 0, 20, 20] });
  assert.equal(pageOne.cropId, omitted.cropId);
  await assert.rejects(index.render({ fileId: sheetFile.id, page: 2, box: [0, 0, 20, 20] }), /without a page number/i);

  const sheetDims: [number, number][] = [];
  const sweptSheet = await index.sweep(sheetFile.id, {
    model: 'z-ai/glm-5.3-flash',
    request: async req => {
      sheetDims.push([req.width, req.height]);
      return { text: JSON.stringify({ observations: [{ text: 'TAG', box: [10, 10, 40, 25] }] }) };
    },
  });
  assert.deepEqual(sheetDims, [[1600, 1100]]);
  const ev = await index.visualEvidence(sweptSheet.coverage[0].regions[0].evidenceId!);
  assert.deepEqual(ev.observations[0].locator, { box: [10, 10, 40, 25] });

  const wideDims: [number, number][] = [];
  await index.sweep(wideFile.id, {
    model: 'z-ai/glm-5.3-flash',
    request: async req => {
      wideDims.push([req.width, req.height]);
      return { text: JSON.stringify({ observations: [{ text: 'WIDE', box: [10, 10, 40, 25] }] }) };
    },
  });
  assert.deepEqual(wideDims, [[2048, 100], [280, 100]]);
});

test('engineer_sweep and engineer_inspect are serialized to avoid upstream vision burst 429s', async t => {
  const options = fixture(t);
  const index = await setupEngineer(options);
  const tools = createEngineerTools(index);
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  assert.equal(byName.get('engineer_sweep')?.isConcurrencySafe?.({}), false);
  assert.equal(byName.get('engineer_inspect')?.isConcurrencySafe?.({}), false);
  for (const serial of ['engineer_governing', 'engineer_fact', 'engineer_rule', 'engineer_check', 'engineer_guard', 'engineer_draft']) {
    assert.equal(byName.get(serial)?.isConcurrencySafe?.({}), false, serial);
  }
});

test('VisualReader.inspect preserves upstream HTTP error details in diagnostic without crashing', async t => {
  const options = fixture(t);
  const index = await setupEngineer(options);
  const image = index.fileMap.files[0];
  const crop = await index.render({ fileId: image.id, box: [0, 0, 20, 20] });
  const rejected = await index.inspect(crop.cropId, 'Read label', {
    model: 'openai-compatible/gpt-6.1-terra',
    request: async () => {
      throw new Error('HTTP 429: Upstream rate limit exceeded, please retry later');
    },
  });
  assert.equal(rejected.capability, 'rejected');
  const diagnostic = rejected.attempts.at(-1)?.diagnostic ?? '';
  assert.match(diagnostic, /failed/i);
  assert.match(diagnostic, /HTTP 429/i);
  assert.match(diagnostic, /rate limit/i);
});
