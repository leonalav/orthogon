import type { ReadRequest, SourceRecord } from './types.js';

const ERROR_LINE = /\b(?:error|fatal|critical|panic)\b/i;
const DEFAULT_COUNT = 20;
const DEFAULT_CONTEXT = 2;

export function selectLog(records: SourceRecord[], request: Pick<ReadRequest, 'view' | 'count' | 'context'>) {
  const { view, count, context } = request;
  if ((view !== 'head' && view !== 'tail' && view !== 'errors')
    || (count !== undefined && (view === 'errors' || !Number.isSafeInteger(count) || count < 1))
    || (context !== undefined && (view !== 'errors' || !Number.isSafeInteger(context) || context < 0))) return;
  const lines = records.flatMap((record, index) => record.kind === 'text' && record.locator && 'line' in record.locator ? [index] : []);
  if (view === 'head') return lines.slice(0, count ?? DEFAULT_COUNT);
  if (view === 'tail') return lines.slice(-(count ?? DEFAULT_COUNT));
  const selected: number[] = [];
  const radius = context ?? DEFAULT_CONTEXT;
  let next = 0;
  for (const [index, record] of lines.entries()) {
    if (!ERROR_LINE.test(records[record].text)) continue;
    const end = Math.min(lines.length - 1, index + radius);
    for (let position = Math.max(next, index - radius, 0); position <= end; position++) {
      selected.push(lines[position]);
    }
    next = end + 1;
  }
  return selected;
}
