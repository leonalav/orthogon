export interface Quantity { value: string; unit: string }
export interface NormalizedQuantity { value: number; unit: string; dimension: string }

const units: Record<string, [string, string, number]> = {
  mm: ['length', 'm', 0.001], cm: ['length', 'm', 0.01], m: ['length', 'm', 1],
  km: ['length', 'm', 1000], in: ['length', 'm', 0.0254], ft: ['length', 'm', 0.3048],
  'm²': ['area', 'm²', 1], 'm2': ['area', 'm²', 1], 'mm²': ['area', 'm²', 0.000001],
  'm³': ['volume', 'm³', 1], 'm3': ['volume', 'm³', 1], L: ['volume', 'm³', 0.001],
  kg: ['mass', 'kg', 1], g: ['mass', 'kg', 0.001], s: ['time', 's', 1], min: ['time', 's', 60],
  h: ['time', 's', 3600], Pa: ['pressure', 'Pa', 1], kPa: ['pressure', 'Pa', 1000], MPa: ['pressure', 'Pa', 1000000],
  N: ['force', 'N', 1], kN: ['force', 'N', 1000], W: ['power', 'W', 1], kW: ['power', 'W', 1000],
  Hz: ['frequency', 'Hz', 1], 'm³/s': ['flow', 'm³/s', 1], 'L/s': ['flow', 'm³/s', 0.001],
  '%': ['ratio', '1', 0.01], '1': ['ratio', '1', 1],
};

export function normalizeQuantity(quantity: Quantity): NormalizedQuantity | undefined {
  if (typeof quantity?.value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(quantity.value)
    || typeof quantity.unit !== 'string' || !Object.hasOwn(units, quantity.unit)) return;
  const [dimension, unit, factor] = units[quantity.unit];
  const value = Number(quantity.value) * factor;
  if (Number.isFinite(value)) return { value, unit, dimension };
}
