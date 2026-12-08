import { ProviderBudgetExceededError, type ProviderAttemptBudget } from '../llm.js';
import type { ResolvedModelPricing } from '../pricing.js';
import { calculateTurnCostUsd } from '../usage.js';
import type { AgentRunState, RunBudgetOverride } from './schema.js';

const tokenCount = (value: number): number => Number.isFinite(value) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(value))) : 0;

export function totalTokensFromTelemetry(state: AgentRunState): number {
  return Object.values(state.telemetry.by_role).reduce((total, r) =>
    total + r.input_tokens + r.output_tokens + r.cached_input_tokens + (r.cache_write_tokens ?? 0), 0);
}

function tokensCharged(state: AgentRunState): number {
  return state.circuit_breaker.budget_tokens_used ?? totalTokensFromTelemetry(state);
}

export function providerBudgetBlockers(state: AgentRunState, minimumTokens = 1): string[] {
  const budget = state.circuit_breaker;
  const messages: string[] = [];
  if (budget.current_steps >= budget.max_total_steps) {
    messages.push(`Call budget exhausted (max_total_steps: ${budget.current_steps}/${budget.max_total_steps}).`);
  }
  if (budget.max_token_budget != null && budget.max_token_budget > 0 && tokensCharged(state) + minimumTokens > budget.max_token_budget) {
    messages.push(`Token budget cannot fit the next request (max_token_budget: ${tokensCharged(state)}/${budget.max_token_budget} charged; at least ${minimumTokens} further tokens needed).`);
  }
  return messages;
}

export function applyRunBudgetOverride(state: AgentRunState, override: RunBudgetOverride): AgentRunState {
  const { maxTotalSteps: calls, maxTokenBudget: tokens } = override;
  const budget = state.circuit_breaker;
  if (calls !== undefined && (!Number.isSafeInteger(calls) || calls <= budget.max_total_steps || calls <= budget.current_steps)) {
    throw new Error(`--max-calls must be a whole number above both the old ceiling (${budget.max_total_steps}) and attempts already spent (${budget.current_steps}).`);
  }
  const ceiling = budget.max_token_budget;
  if (tokens !== undefined && (!Number.isSafeInteger(tokens) || ceiling == null || tokens <= ceiling || tokens <= tokensCharged(state))) {
    throw new Error(`--max-tokens must raise a finite ceiling (${ceiling ?? 'unlimited'}) and exceed the ${tokensCharged(state)} tokens charged.`);
  }
  if (calls === undefined && tokens === undefined) throw new Error('Supply an explicit higher call or token ceiling.');
  return { ...state, circuit_breaker: { ...budget,
    max_total_steps: calls ?? budget.max_total_steps,
    max_token_budget: tokens ?? budget.max_token_budget,
  } };
}

/** One synchronous admission/settlement transaction for all roles on this run.
 * Persist the full reservation before dispatch so a lost process cannot spend it again. */
export function providerAttemptBudget(params: {
  read: () => AgentRunState;
  persist: (state: AgentRunState) => void;
  role: string;
  pricing: ResolvedModelPricing;
  onDenied: (minimumTokens: number) => void;
  onResponse: (delta: { tokens: number; costUsd: number }) => void;
}): ProviderAttemptBudget {
  return ({ inputTokens, maxOutputTokens }) => {
    const state = params.read();
    const budget = state.circuit_breaker;
    const charged = tokensCharged(state);
    const input = Math.max(1, tokenCount(inputTokens));
    const desired = Math.max(1, tokenCount(maxOutputTokens));
    const allowance = budget.max_token_budget == null || budget.max_token_budget <= 0 ? desired
      : Math.min(desired, budget.max_token_budget - charged - input);
    const blockers = providerBudgetBlockers(state, input + 1);
    if (blockers.length > 0) {
      params.onDenied(input + 1);
      throw new ProviderBudgetExceededError(budget.current_steps >= budget.max_total_steps
        ? 'max_total_steps_exceeded' : 'max_token_budget_exceeded', blockers.join(' '));
    }
    const reservation = input + allowance;
    const start = Date.now();
    const prev = state.telemetry.by_role[params.role] ?? {
      calls: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, latency_ms: 0,
    };
    params.persist({ ...state,
      circuit_breaker: { ...budget, current_steps: budget.current_steps + 1, budget_tokens_used: charged + reservation },
      telemetry: { ...state.telemetry, by_role: { ...state.telemetry.by_role, [params.role]: { ...prev, calls: prev.calls + 1 } } },
    });
    let settled = false;
    return {
      maxOutputTokens: allowance,
      settle(usage) {
        if (settled) return;
        settled = true;
        const latest = params.read();
        const stats = latest.telemetry.by_role[params.role];
        const inputTokens = tokenCount(usage?.inputTokens ?? 0);
        const cached = tokenCount(usage?.cacheReadTokens ?? 0);
        const written = tokenCount(usage?.cacheWriteTokens ?? 0);
        const output = tokenCount(usage?.outputTokens ?? 0) + tokenCount(usage?.reasoningTokens ?? 0);
        const actual = inputTokens + cached + written + output;
        // Missing, partial, or estimate-only usage cannot prove unused capacity.
        const accounted = !usage || usage.isEstimated || actual === 0 ? Math.max(reservation, actual) : actual;
        const cost = usage ? calculateTurnCostUsd(usage, params.pricing).costUsd : null;
        params.persist({ ...latest,
          circuit_breaker: { ...latest.circuit_breaker, budget_tokens_used: tokensCharged(latest) - reservation + accounted },
          telemetry: { ...latest.telemetry,
            has_unknown_cost: latest.telemetry.has_unknown_cost || cost === null,
            total_cost_usd: latest.telemetry.total_cost_usd + (cost ?? 0),
            by_role: { ...latest.telemetry.by_role, [params.role]: { ...stats,
              input_tokens: stats.input_tokens + inputTokens, cached_input_tokens: stats.cached_input_tokens + cached,
              cache_write_tokens: (stats.cache_write_tokens ?? 0) + written, output_tokens: stats.output_tokens + output,
              latency_ms: stats.latency_ms + (Date.now() - start),
            } },
          },
        });
        if (usage) params.onResponse({ tokens: actual, costUsd: cost ?? 0 });
      },
    };
  };
}
