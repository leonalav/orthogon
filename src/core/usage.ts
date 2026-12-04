import type { PricingSource, ResolvedModelPricing } from './pricing.js';
import type { ProviderKind } from './providers.js';

export interface TurnTokenUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  isEstimated: boolean;
  apiReportedCostUsd?: number;
}

export interface ContextBreakdown {
  systemTokens: number;
  fileTokens: number;
  conversationTokens: number;
  toolTokens?: number;
  outputTokens: number;
}

export interface ModelUsageAccumulator {
  modelId: string;
  providerName: string;
  providerKind?: ProviderKind;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number | null;
  pricingSource: PricingSource;
}

export interface SessionUsageState {
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  lastTurnActiveContextTokens: number;
  lastContextBreakdown: ContextBreakdown;
  totalCostUsd: number;
  hasUnknownCost: boolean;
  byModel: Record<string, ModelUsageAccumulator>;
}

export function createEmptyContextBreakdown(): ContextBreakdown {
  return {
    systemTokens: 0,
    fileTokens: 0,
    conversationTokens: 0,
    toolTokens: 0,
    outputTokens: 0,
  };
}

export function createEmptySessionUsage(): SessionUsageState {
  return {
    turns: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    lastTurnActiveContextTokens: 0,
    lastContextBreakdown: createEmptyContextBreakdown(),
    totalCostUsd: 0,
    hasUnknownCost: false,
    byModel: {},
  };
}

/**
 * Content-aware lightweight token estimator (used only when an API omits `usage`).
 * Accounts for code symbol density (~3.3 chars/tok), ASCII prose (~4.0 chars/tok),
 * and non-ASCII/CJK text (~1.5 chars/tok).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  let codePunct = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 127) {
      nonAscii++;
    } else if (
      code === 123 ||
      code === 125 ||
      code === 40 ||
      code === 41 ||
      code === 91 ||
      code === 93 ||
      code === 59 ||
      code === 61 ||
      code === 46 ||
      code === 47 ||
      code === 95
    ) {
      codePunct++;
    }
  }
  const asciiLen = text.length - nonAscii;
  const isCodeLike = codePunct > asciiLen * 0.04;
  const asciiRate = isCodeLike ? 3.3 : 4.0;
  return Math.max(1, Math.ceil(asciiLen / asciiRate + nonAscii / 1.5));
}

/**
 * Compute USD cost for a single turn:
 * 1. Trust provider-reported `usage.cost` if present (`api-cost`).
 * 2. Use resolved pricing rates (applying >200k tiered rates when applicable).
 * 3. Return `null` when pricing is `unknown` (`cost: n/a`).
 */
export function calculateTurnCostUsd(
  usage: TurnTokenUsage,
  resolved: ResolvedModelPricing,
): { costUsd: number | null; source: PricingSource } {
  if (
    typeof usage.apiReportedCostUsd === 'number' &&
    Number.isFinite(usage.apiReportedCostUsd) &&
    usage.apiReportedCostUsd >= 0
  ) {
    return { costUsd: usage.apiReportedCostUsd, source: 'api-cost' };
  }

  if (!resolved.pricing) {
    return { costUsd: null, source: 'unknown' };
  }

  const tier = resolved.pricing;
  const totalInputVolume =
    usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const useLongTier =
    Boolean(tier.longContextThreshold) &&
    totalInputVolume > (tier.longContextThreshold ?? Infinity);

  const inputRate =
    useLongTier && tier.longContextInputPerMtok !== undefined
      ? tier.longContextInputPerMtok
      : tier.inputPerMtok;
  const outputRate =
    useLongTier && tier.longContextOutputPerMtok !== undefined
      ? tier.longContextOutputPerMtok
      : tier.outputPerMtok;

  const usd =
    (usage.inputTokens * inputRate +
      usage.cacheReadTokens * tier.cacheReadPerMtok +
      usage.cacheWriteTokens * tier.cacheWritePerMtok +
      (usage.outputTokens + usage.reasoningTokens) * outputRate) /
    1_000_000;

  return { costUsd: usd, source: resolved.source };
}

/** Record a completed turn into cumulative session totals & active context snapshot. */
export function recordTurnUsage(
  prev: SessionUsageState,
  params: {
    usage: TurnTokenUsage;
    breakdown: ContextBreakdown;
    modelId: string;
    providerName: string;
    providerKind?: ProviderKind;
    resolved: ResolvedModelPricing;
  },
): SessionUsageState {
  const { usage, breakdown, modelId, providerName, providerKind, resolved } = params;
  const { costUsd, source } = calculateTurnCostUsd(usage, resolved);

  const activeContextTokens =
    usage.inputTokens +
    usage.cacheReadTokens +
    usage.cacheWriteTokens +
    usage.outputTokens;

  const mapKey = `${providerName}::${modelId}`;
  const existingModel = prev.byModel[mapKey];

  const nextModelCost =
    costUsd === null
      ? existingModel?.costUsd ?? null
      : (existingModel?.costUsd ?? 0) + costUsd;

  const nextModel: ModelUsageAccumulator = {
    modelId,
    providerName,
    providerKind: providerKind ?? existingModel?.providerKind,
    turns: (existingModel?.turns ?? 0) + 1,
    inputTokens: (existingModel?.inputTokens ?? 0) + usage.inputTokens,
    cacheReadTokens: (existingModel?.cacheReadTokens ?? 0) + usage.cacheReadTokens,
    cacheWriteTokens: (existingModel?.cacheWriteTokens ?? 0) + usage.cacheWriteTokens,
    outputTokens: (existingModel?.outputTokens ?? 0) + usage.outputTokens,
    reasoningTokens: (existingModel?.reasoningTokens ?? 0) + usage.reasoningTokens,
    costUsd: nextModelCost,
    pricingSource: source,
  };

  return {
    turns: prev.turns + 1,
    inputTokens: prev.inputTokens + usage.inputTokens,
    cacheReadTokens: prev.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: prev.cacheWriteTokens + usage.cacheWriteTokens,
    outputTokens: prev.outputTokens + usage.outputTokens,
    reasoningTokens: prev.reasoningTokens + usage.reasoningTokens,
    lastTurnActiveContextTokens: activeContextTokens,
    lastContextBreakdown: breakdown,
    totalCostUsd: prev.totalCostUsd + (costUsd ?? 0),
    hasUnknownCost: prev.hasUnknownCost || costUsd === null,
    byModel: {
      ...prev.byModel,
      [mapKey]: nextModel,
    },
  };
}

/** Active context window percentage based strictly on latest turn footprint. */
export function computeContextPercent(
  activeContextTokens: number,
  contextWindow: number,
): number {
  if (activeContextTokens <= 0 || contextWindow <= 0) return 0;
  return Math.min(100, Math.round((activeContextTokens / contextWindow) * 100));
}

export function formatCostValue(costUsd: number | null): string {
  if (costUsd === null || !Number.isFinite(costUsd)) return 'n/a';
  if (costUsd === 0) return '$0.00';
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function formatCostDisplay(
  costUsd: number | null,
  hasUnknownCost = false,
): string {
  if (costUsd === null || (hasUnknownCost && costUsd === 0)) {
    return 'cost: n/a';
  }
  const formatted = formatCostValue(costUsd);
  return hasUnknownCost ? `cost: ${formatted}+` : `cost: ${formatted}`;
}

export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count < 1000) return String(Math.round(count));
  if (count < 100_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(2)}M`;
}
/** Cache reads are reported separately from uncached input by the providers. */
export function cacheHitRate(inputTokens: number, cachedTokens: number): number {
  const total = inputTokens + cachedTokens;
  return total > 0 ? cachedTokens / total : 0;
}
