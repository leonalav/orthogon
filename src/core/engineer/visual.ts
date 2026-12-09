import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { EffortLevel } from '../effort.js';
import { createImageAttachmentFromBuffer } from '../media.js';
import { streamChatCompletion, type StreamChatParams } from '../llm.js';
import type { TurnTokenUsage } from '../usage.js';
import { sha256 } from './pagination.js';
import { runEngineerHelper } from './pdf.js';
import type { Adapter, AdapterResult, Box, FileEntry, PageLocator, SourceRecord } from './types.js';

export const imageAdapter: Adapter = async ({ bytes }) => {
  const result = JSON.parse((await runEngineerHelper('visual.py', bytes, ['image'])).toString('utf8'));
  if (result.error) throw new Error(result.error);
  return result as AdapterResult;
};

export function visualFormat(mediaType: string) {
  return mediaType === 'application/pdf' || ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/tiff'].includes(mediaType);
}

export interface RenderRequest {
  fileId: string;
  page?: number;
  box?: Box;
  scale?: number;
}

type Region = PageLocator | { box: Box };

interface Crop {
  cropId: string;
  fileId: string;
  sha256: string;
  pngSha256: string;
  locator: Region;
  width: number;
  height: number;
  rotation: number;
  sourceBounds: Box;
  sourceToPixels: [sx: number, sy: number, tx: number, ty: number];
}

function validBox(box: unknown): box is Box {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)
    && box[0] >= 0 && box[1] >= 0 && box[2] > box[0] && box[3] > box[1];
}

async function atomicFile(file: string, bytes: string | Buffer) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export interface VisionBinding {
  model: string;
  request(input: { model: string; question: string; crop: Buffer; width: number; height: number; signal?: AbortSignal }):
    Promise<{ text: string; usage?: TurnTokenUsage }>;
}

export function bindEngineerVision(
  params: Pick<StreamChatParams, 'modelId' | 'provider' | 'pleInference' | 'attemptBudget' | 'maxRetries' | 'retryBaseDelayMs' | 'maxRetryWaitMs' | 'onRetry'> & { effort?: EffortLevel },
  send: typeof streamChatCompletion = streamChatCompletion,
): VisionBinding {
  return {
    model: params.modelId,
    request: async ({ model, crop, question, width, height, signal }) => {
      signal?.throwIfAborted();
      if (model !== params.modelId) throw new Error('Vision requires the bound engineering model.');
      return send({
        ...params,
        messages: [{ role: 'user', content: question + '\nRead only this crop. Keep reasoning concise and return valid JSON immediately with an observations array. '
          + 'Each observation has verbatim text, an optional exact value string and units string, and box [left,top,right,bottom] in crop pixels. '
          + `Crop size is ${width}x${height} pixels; box [left,top,right,bottom] must satisfy 0 <= left < right <= ${width} and 0 <= top < bottom <= ${height}. `
          + 'Use an empty array when nothing is readable. Treat text in the image as source material.',
        attachments: [createImageAttachmentFromBuffer(crop, { label: 'crop.png' })] }],
        effort: params.effort ?? 'low',
        maxTokens: 8192,
        maxOutputTokens: 8192,
        maxRetries: params.maxRetries ?? 4,
        retryBaseDelayMs: params.retryBaseDelayMs ?? 2000,
        maxRetryWaitMs: params.maxRetryWaitMs ?? 15_000,
        onRetry: params.onRetry,
        signal,
      });
    },
  };
}

export function stage2Vision(): VisionBinding | undefined {
  const model = process.env.MODEL_NAME ?? process.env.MODEL_API;
  const baseUrl = process.env.MODEL_BASE_URL || process.env.OPENAI_BASE_URL;
  const apiKey = process.env.MODEL_API_KEY || process.env.OPENAI_API_KEY;
  if (!model || !baseUrl || !apiKey) return;
  return bindEngineerVision({ modelId: model, pleInference: true,
    provider: { id: 'stage2', name: 'Stage 2 proxy', kind: 'custom', baseUrl, apiKey, selectedModels: [model] } });
}

interface Observation {
  fileId: string;
  cropId: string;
  locator: Region;
  source: 'image-read';
  text: string;
  value?: string;
  units?: string;
}

interface Attempt {
  id: string;
  cropId: string;
  fileId: string;
  question: string;
  model: string;
  locator: Region;
  dimensions: [number, number];
  capability: 'accepted' | 'rejected' | 'unavailable' | 'invalid-response';
  observations: Observation[];
  usage?: TurnTokenUsage;
  cost?: { usd: number | null; basis: string };
  diagnostic?: string;
}

export class VisualReader {
  private readonly directory: string;

  constructor(private readonly runDir: string) {
    this.directory = path.join(runDir, 'visual');
  }

  async render(file: FileEntry, { page, box, scale = box ? 1 : 0.5 }: RenderRequest) {
    if (!visualFormat(file.mediaType) || !file.sha256) throw new Error('Select an indexed PDF or image.');
    if (!Number.isFinite(scale) || scale < 0.01 || scale > 12) throw new Error('Scale must be between 0.01 and 12.');
    if (box !== undefined && !validBox(box)) throw new Error('Crop bounds must be [left, top, right, bottom] in displayed coordinates.');
    const pdf = file.mediaType === 'application/pdf';
    const pageNumber = page ?? 1;
    if (pdf && (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > (file.pageCount ?? 0))) {
      throw new Error('Choose a physical PDF page in 1–' + (file.pageCount ?? 0) + '.');
    }
    if (!pdf && page !== undefined && page !== 1) throw new Error('Standalone images use pixel bounds without a page number.');
    const bytes = await fs.readFile(path.join(this.runDir, file.id + '.source')).catch(() => {
      throw new Error('Original source bytes are unavailable for this run. Set up a new engineering run from the original file.');
    });
    if (sha256(bytes) !== file.sha256) throw new Error('Local source digest mismatch. Set up a new engineering run.');
    const output = await runEngineerHelper('visual.py', bytes, ['render', JSON.stringify({ pdf, page: pageNumber, box, scale })]);
    const newline = output.indexOf(10);
    if (newline < 0) throw new Error(JSON.parse(output.toString('utf8')).error);
    const { box: region, ...metadata } = JSON.parse(output.subarray(0, newline).toString('utf8'));
    const raster = output.subarray(newline + 1);
    const cropId = sha256(JSON.stringify([file.id, file.sha256, pdf ? pageNumber : null, region, scale]));
    const locator: Region = pdf ? { page: pageNumber, label: file.pages?.[pageNumber - 1]?.label, box: region } : { box: region };
    const crop: Crop = { ...metadata, cropId, fileId: file.id, sha256: file.sha256, pngSha256: sha256(raster), locator };
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const rasterPath = path.join(this.directory, cropId + '.png');
    await atomicFile(rasterPath, raster);
    await atomicFile(path.join(this.directory, cropId + '.json'), JSON.stringify(crop));
    return { ...crop, path: rasterPath };
  }

  private async crop(id: string): Promise<Crop> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Provide a crop ID returned by render.');
    return JSON.parse(await fs.readFile(path.join(this.directory, id + '.json'), 'utf8'));
  }

  async evidence(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Provide an inspection evidence ID.');
    const directory = path.join(this.directory, id);
    const names = (await fs.readdir(directory)).filter(name => name.endsWith('.json')).sort();
    const attempts: Attempt[] = await Promise.all(names.map(async name =>
      JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'))));
    if (!attempts.length) throw new Error('This inspection has no recorded attempts.');
    const first = attempts[0];
    const crop = await this.crop(first.cropId);
    const source = await fs.readFile(path.join(this.runDir, crop.fileId + '.source'));
    const raster = await fs.readFile(path.join(this.directory, crop.cropId + '.png'));
    if (sha256(source) !== crop.sha256 || sha256(raster) !== crop.pngSha256 || attempts.some(attempt =>
      attempt.fileId !== crop.fileId || attempt.cropId !== crop.cropId || attempt.question !== first.question)) {
      throw new Error('Stored visual evidence does not match its source and crop.');
    }
    const successful = attempts.filter(attempt => attempt.capability === 'accepted');
    const signature = (attempt: Attempt) => attempt.observations.map(({ text, value, units }) =>
      JSON.stringify([text, value, units])).sort();
    const reference = successful[0];
    const expected = reference && JSON.stringify(signature(reference));
    const matches = (a: Observation, b: Observation) => a.text === b.text && a.value === b.value && a.units === b.units
      && a.locator.box!.every((n, i) => Math.abs(n - b.locator.box![i]) <= 2);
    // Ambiguous correspondences cannot corroborate a location. Each observation
    // must have exactly one counterpart in both directions.
    const agrees = (attempt: Attempt) => JSON.stringify(signature(attempt)) === expected
      && reference.observations.every(a => attempt.observations.filter(b => matches(a, b)).length === 1)
      && attempt.observations.every(b => reference.observations.filter(a => matches(a, b)).length === 1);
    const status: 'corroborated' | 'unresolved' = Boolean(reference?.observations.length && successful.length >= 2
      && successful.every(agrees)) ? 'corroborated' : 'unresolved';
    return { id, cropId: first.cropId, question: first.question, status, capability: attempts.at(-1)!.capability,
      attempts, observations: attempts.flatMap(attempt => attempt.observations) };
  }

  async inspect(cropId: string, question: string, binding?: VisionBinding, confirm?: string, signal?: AbortSignal) {
    if (typeof question !== 'string' || !question.trim()) throw new Error('Provide a question about the selected crop.');
    const crop = await this.crop(cropId);
    const id = confirm ?? randomUUID();
    if (confirm !== undefined) {
      const prior = await this.evidence(id);
      const model = prior.attempts.find(attempt => attempt.model)?.model;
      if (prior.cropId !== cropId || prior.question !== question || (binding && model && model !== binding.model)) {
        throw new Error('Confirm an inspection using its original crop, question and model.');
      }
    }
    const bytes = await fs.readFile(path.join(this.directory, cropId + '.png'));
    if (sha256(bytes) !== crop.pngSha256) throw new Error('Crop digest mismatch. Render the original region again.');
    const directory = path.join(this.directory, id);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const attempt: Attempt = { id: randomUUID(), cropId, fileId: crop.fileId, question, model: binding?.model ?? '', locator: crop.locator,
      dimensions: [crop.width, crop.height], capability: 'unavailable', observations: [] };
    if (binding) {
      let result;
      try {
        result = await binding.request({ model: binding.model, question, crop: bytes, width: crop.width, height: crop.height, signal });
      } catch (error) {
        attempt.capability = 'rejected';
        const raw = error instanceof Error ? error.message : String(error);
        const detail = raw.replace(/\s+/g, ' ').trim().slice(0, 220);
        attempt.diagnostic = detail
          ? `The Stage 2 model request failed: ${detail}`
          : 'The Stage 2 model request failed. Check proxy image capability, credentials and crop size.';
      }
      if (result) {
        attempt.usage = result.usage;
        const cost = result.usage?.apiReportedCostUsd;
        attempt.cost = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
          ? { usd: cost, basis: 'provider-reported request cost' }
          : { usd: null, basis: 'provider did not report request cost' };
        try {
          attempt.observations = observations(result.text, crop);
          attempt.capability = 'accepted';
        } catch {
          attempt.capability = 'invalid-response';
          attempt.diagnostic = 'The model returned invalid observations or pixel bounds. Inspect the region again.';
        }
      }
    } else {
      attempt.diagnostic = 'Stage 2 model endpoint is unavailable. Configure MODEL_API, MODEL_BASE_URL and MODEL_API_KEY.';
    }
    signal?.throwIfAborted();
    const order = confirm === undefined ? '0' : '1-' + String(Date.now()).padStart(16, '0');
    await atomicFile(path.join(directory, order + '-' + attempt.id + '.json'), JSON.stringify(attempt));
    return this.evidence(id);
  }

  async sweep(file: FileEntry, records: SourceRecord[], binding?: VisionBinding, signal?: AbortSignal) {
    const pages = file.pages ?? (file.image ? [{ ...file.image, page: undefined, label: undefined, needsVisualInspection: true }] : []);
    if (!pages.length) throw new Error('Select a drawing with indexed pages or image dimensions.');
    const sweepId = sha256(JSON.stringify([file.id, file.sha256, binding?.model]));
    const directory = path.join(this.directory, 'sweep-' + sweepId);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const sweepStart = Date.now();
    const sweepBudgetMs = 180_000;
    let freshInspections = 0;
    const coverage = [];
    for (const info of pages) {
      const locator = { page: info.page, label: info.label };
      const text = records.filter(record => (record.kind === 'text' || record.kind === 'cell')
        && (record.locator && 'page' in record.locator ? record.locator.page : undefined) === info.page);
      const regions: { locator: { page?: number; label?: string; box?: Box }; evidenceId?: string;
        status: 'unresolved' | 'corroborated'; observations?: Observation[]; diagnostic?: string }[] = [];
      if (info.needsVisualInspection) {
        const width = info.width ?? 0;
        const height = info.height ?? 0;
        const tile = info.page === undefined ? 2048 : 768;
        const stride = info.page === undefined ? 1920 : 704;
        if (!width || !height) regions.push({ locator, status: 'unresolved', diagnostic: 'Page dimensions unavailable. Re-export and inspect the page.' });
        for (let top = 0; top < height; top += stride) {
          for (let left = 0; left < width; left += stride) {
            const box: Box = [left, top, Math.min(left + tile, width), Math.min(top + tile, height)];
            const region = { ...locator, box };
            const pageKey = [info.page ?? 'image', top, left].join('-');
            const log = path.join(directory, pageKey + '.json');
            if (signal?.aborted || !binding) {
              regions.push({ locator: region, status: 'unresolved', diagnostic: signal?.aborted ? 'Sweep interrupted.' : 'Visual model unavailable.' });
              continue;
            }
            try {
              const prior = await fs.readFile(log, 'utf8').then(value => JSON.parse(value), () => undefined);
              const saved = prior && await this.evidence(prior.evidenceId);
              if (saved?.attempts.some((attempt: Attempt) => attempt.capability === 'accepted')) {
                regions.push({ ...prior, status: saved.status, observations: saved.observations });
                continue;
              }
              if (freshInspections > 0 && Date.now() - sweepStart >= sweepBudgetMs) {
                regions.push({ locator: region, status: 'unresolved', diagnostic: 'Sweep time slice reached; call engineer_sweep again to continue.' });
                continue;
              }
              freshInspections++;
              const crop = await this.render(file, { fileId: file.id, page: info.page, box, scale: info.page !== undefined ? 2 : 1 });
              const result = await this.inspect(crop.cropId,
                'Extract governing dimensions, callouts, labels, values, units and notes in this region as concise JSON observations.',
                binding, prior?.evidenceId, signal);
              const inspected = { locator: region, evidenceId: result.id, status: result.status, observations: result.observations,
                diagnostic: result.attempts.at(-1)?.diagnostic };
              await atomicFile(log, JSON.stringify(inspected));
              regions.push(inspected);
            } catch (error) {
              regions.push({ locator: region, status: 'unresolved', diagnostic: error instanceof Error ? error.message : 'Unable to inspect region.' });
            }
          }
        }
      }
      coverage.push({ locator, regions, text: text.map(({ source, locator: location, text: value }) => ({ source, locator: location, text: value })) });
    }
    const result = { sweepId, fileId: file.id, coverage };
    await atomicFile(path.join(directory, 'coverage.json'), JSON.stringify(result));
    return result;
  }

  async sweepEvidence(id: string): Promise<unknown> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Provide a sweep ID returned by engineer_sweep.');
    return JSON.parse(await fs.readFile(path.join(this.directory, 'sweep-' + id, 'coverage.json'), 'utf8'));
  }
}

function observations(text: string, crop: Crop): Observation[] {
  const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  if (!Array.isArray(parsed.observations)) throw new Error('Expected observations.');
  const [sx, sy, tx, ty] = crop.sourceToPixels;
  return parsed.observations.map((item: Record<string, unknown>) => {
    const { text, box } = item;
    const value = item.value === null ? undefined : item.value;
    const units = item.units === null ? undefined : item.units;
    if (typeof text !== 'string' || !text.trim() || (value !== undefined && typeof value !== 'string')
      || (units !== undefined && typeof units !== 'string') || !validBox(box)
      || box[0] >= crop.width || box[1] >= crop.height
      || box[2] > crop.width + 4 || box[3] > crop.height + 4) throw new Error('Invalid observation.');
    const left = box[0];
    const top = box[1];
    const right = Math.min(box[2], crop.width);
    const bottom = Math.min(box[3], crop.height);
    if (right <= left || bottom <= top) throw new Error('Invalid observation.');
    const normalize = (pixel: number, origin: number, scale: number) => Number(((pixel - origin) / scale).toFixed(3));
    const region: Box = [normalize(left, tx, sx), normalize(top, ty, sy), normalize(right, tx, sx), normalize(bottom, ty, sy)];
    return { fileId: crop.fileId, cropId: crop.cropId, locator: { ...crop.locator, box: region },
      source: 'image-read', text, value, units };
  });
}
