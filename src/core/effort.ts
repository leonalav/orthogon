import type { ProviderKind } from './providers.js';

export type EffortLevel =
  | 'auto'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra';

export interface EffortMeta {
  id: EffortLevel;
  label: string;
  shortLabel: string;
  color: string;
  description: string;
}

export const ALL_EFFORT_LEVELS: readonly EffortLevel[] = [
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;

export const EFFORT_META: Record<EffortLevel, EffortMeta> = {
  auto: {
    id: 'auto',
    label: 'Auto',
    shortLabel: 'Auto',
    color: '#94A3B8',
    description: 'Provider/model default reasoning budget',
  },
  low: {
    id: 'low',
    label: 'Low',
    shortLabel: 'Low',
    color: '#67E8F9',
    description: 'Fastest responses, minimal reasoning tokens',
  },
  medium: {
    id: 'medium',
    label: 'Medium',
    shortLabel: 'Med',
    color: '#7DD3FC',
    description: 'Balanced speed and reasoning depth',
  },
  high: {
    id: 'high',
    label: 'High',
    shortLabel: 'High',
    color: '#38BDF8',
    description: 'Deep analysis for complex engineering tasks',
  },
  xhigh: {
    id: 'xhigh',
    label: 'Extra High',
    shortLabel: 'XHigh',
    color: '#818CF8',
    description: 'Extended multi-step verification & planning',
  },
  max: {
    id: 'max',
    label: 'Max',
    shortLabel: 'Max',
    color: '#A5B4FC',
    description: 'Maximum standard reasoning budget',
  },
  ultra: {
    id: 'ultra',
    label: 'Ultra',
    shortLabel: 'Ultra',
    color: '#C4B5FD',
    description: 'Deepest reasoning tier (highest latency/cost)',
  },
};

/**
 * Determine which effort levels are offered by the active provider/model.
 * Gemini exposes [low, medium, high]; Claude & GPT expose the full 7-tier range.
 */
export function getSupportedEfforts(
  providerKind?: ProviderKind | null,
  modelId?: string | null,
): EffortLevel[] {
  const lowerModel = (modelId ?? '').toLowerCase();

  if (providerKind === 'google' || lowerModel.includes('gemini')) {
    return ['low', 'medium', 'high'];
  }

  if (
    providerKind === 'anthropic' ||
    providerKind === 'openai' ||
    /claude|gpt|^o[134]/i.test(lowerModel)
  ) {
    return ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  }

  if (providerKind === 'xai' || lowerModel.includes('grok')) {
    return ['auto', 'low', 'medium', 'high'];
  }

  return ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
}

/**
 * Map a saved effort level onto the nearest valid tier for `supported`.
 */
export function reconcileEffort(
  current: EffortLevel,
  supported: readonly EffortLevel[],
): EffortLevel {
  if (supported.length === 0) return 'auto';
  if (supported.includes(current)) return current;

  if (current === 'auto') {
    return supported.includes('medium') ? 'medium' : supported[0];
  }

  const currentRank = ALL_EFFORT_LEVELS.indexOf(current);
  // Clamp higher tiers down to the highest supported tier, or nearest tier
  let best = supported[0];
  let bestDist = Infinity;
  for (const cand of supported) {
    const candRank = ALL_EFFORT_LEVELS.indexOf(cand);
    const dist = Math.abs(candRank - currentRank);
    if (dist < bestDist || (dist === bestDist && candRank > ALL_EFFORT_LEVELS.indexOf(best))) {
      best = cand;
      bestDist = dist;
    }
  }
  return best;
}

/** Parse user input / CLI aliases into an EffortLevel or null. */
export function parseEffortArg(raw: string): EffortLevel | null {
  const cleaned = raw.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!cleaned) return null;

  switch (cleaned) {
    case 'auto':
      return 'auto';
    case 'low':
    case 'l':
      return 'low';
    case 'medium':
    case 'med':
    case 'm':
      return 'medium';
    case 'high':
    case 'h':
      return 'high';
    case 'xhigh':
    case 'extra-high':
    case 'extrahigh':
    case 'xh':
      return 'xhigh';
    case 'max':
      return 'max';
    case 'ultra':
    case 'u':
      return 'ultra';
    default:
      return null;
  }
}
