import { runEngineerHelper } from './pdf.js';
import type { Adapter, AdapterResult, GeometryRecord } from './types.js';

export function geometryAdapter(format: 'dxf' | 'ifc' | 'ply'): Adapter {
  return async ({ bytes }): Promise<AdapterResult> =>
    JSON.parse((await runEngineerHelper(format + '.py', bytes, [])).toString('utf8'));
}

export const geometryQueries = ['position', 'bounds', 'length', 'volume'] as const;

export function geometryResult(geometry: GeometryRecord, query: typeof geometryQueries[number]) {
  const { units, frame, diagnostic, method } = geometry;
  if (frame === 'ifc-world' && query !== 'bounds' && query !== 'volume') return;
  const evidence = { query, frame, method, units };
  const raw = geometry.values[query];
  if (diagnostic) return { ...evidence, status: 'unresolved', diagnostic };
  if (frame === 'ifc-world' && query === 'volume' && raw === undefined) {
    return { ...evidence, status: 'unresolved', diagnostic: 'Volume requires one closed, consistently oriented triangle shell.' };
  }
  if (raw === undefined) return;
  const factor = units.metresPerUnit;
  if (units.status !== 'resolved' || factor === undefined) return { ...evidence, status: 'unresolved', raw };
  const scale = (coordinates: number[]) => coordinates.map(value => value * factor);
  const normalized = typeof raw === 'number' ? raw * factor ** (query === 'volume' ? 3 : 1)
    : Array.isArray(raw) ? scale(raw) : { min: scale(raw.min), max: scale(raw.max) };
  const values = typeof normalized === 'number' ? [normalized] : Array.isArray(normalized) ? normalized
    : [...normalized.min, ...normalized.max];
  if (!values.every(Number.isFinite)) return { ...evidence, status: 'unresolved', raw, diagnostic: 'Unit conversion overflow.' };
  return { ...evidence, status: 'resolved', raw, normalized, normalizedUnit: query === 'volume' ? 'm³' : 'm' };
}
