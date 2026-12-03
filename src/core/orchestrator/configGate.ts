import {
  type ConfiguredProvider,
  getAllSelectedModels,
  type ModelRef,
  type OrchestratorRole,
  type OrthogonalisConfig,
  parseModeModelBindingsConfig,
  type PlanRole,
} from '../config.js';
import type { RunMode } from './schema.js';

export interface RoleMetadata<R extends string = string> {
  role: R;
  label: string;
  required: boolean;
  tierHint: string;
  description: string;
}

export const ORCHESTRATOR_ROLES: readonly RoleMetadata<OrchestratorRole>[] = [
  {
    role: 'orchestrator',
    label: 'Orchestrator',
    required: true,
    tierHint: 'High-tier',
    description: 'Master planner, phase coordinator & escalation resolver (read-only + delegation)',
  },
  {
    role: 'plan_reviewer',
    label: 'Plan Reviewer',
    required: true,
    tierHint: 'High-tier',
    description: 'Fresh-context adversarial plan auditor (checks grounding & 3+ failure modes)',
  },
  {
    role: 'explorer',
    label: 'Explorer',
    required: true,
    tierHint: 'Low-cost fast',
    description: 'Read-only codebase cartographer returning exact file:line pointers & signatures',
  },
  {
    role: 'researcher',
    label: 'Researcher',
    required: false,
    tierHint: 'Low-cost/search',
    description: 'Optional external docs & dependency verifier (disabled/fallback if unset)',
  },
  {
    role: 'coder',
    label: 'Coder',
    required: true,
    tierHint: 'Medium-tier',
    description: 'Single-phase implementer with warm KV cache & deterministic self-check gate',
  },
  {
    role: 'verifier_medium',
    label: 'Verifier (Medium)',
    required: true,
    tierHint: 'Medium-tier',
    description: 'Independent fresh-context diff & contract auditor for standard phases',
  },
  {
    role: 'verifier_high',
    label: 'Verifier (High)',
    required: true,
    tierHint: 'High-tier',
    description: 'High-rigor auditor for sensitive paths, contracts, retries >= 2 & integration',
  },
];

export const PLAN_ROLES: readonly RoleMetadata<PlanRole>[] = [
  {
    role: 'planner',
    label: 'Planner',
    required: true,
    tierHint: 'High-tier',
    description: 'Produces concise actionable plan & verification commands',
  },
  {
    role: 'executor',
    label: 'Executor',
    required: true,
    tierHint: 'Medium-tier',
    description: 'Implements approved plan in a focused session with build/test checks',
  },
  {
    role: 'explorer',
    label: 'Explorer',
    required: false,
    tierHint: 'Low-cost fast',
    description: 'Optional bounded repo discovery pass (can be disabled for tiny edits)',
  },
  {
    role: 'verifier',
    label: 'Verifier',
    required: false,
    tierHint: 'Medium/High-tier',
    description: 'Optional fresh-context diff verifier with up to 2 local retries',
  },
];

export interface ResolvedModelBinding {
  alias: string;
  modelRef: ModelRef;
  provider: ConfiguredProvider;
}

export interface InvalidBindingDetail {
  role: string;
  alias: string;
  reason: string;
}

export type ModeConfigValidationResult =
  | {
      ok: true;
      mode: RunMode;
      resolved: Record<string, ResolvedModelBinding | null>;
      frozenAliases: Record<string, string | null>;
    }
  | {
      ok: false;
      mode: RunMode;
      missingRequired: string[];
      invalidBindings: InvalidBindingDetail[];
      notice: string;
    };

/**
 * Resolve a stored role alias against currently configured & selected models.
 * Supports canonical `providerId::modelId` keys and unambiguous `modelId` matches.
 * Never guesses or falls back to unconfigured models.
 */
export function resolveModelAlias(
  config: OrthogonalisConfig,
  alias: string | null | undefined,
): { ok: true; binding: ResolvedModelBinding } | { ok: false; reason: string } {
  const clean = typeof alias === 'string' ? alias.trim() : '';
  if (!clean) {
    return { ok: false, reason: 'No model alias assigned.' };
  }

  const allModels = getAllSelectedModels(config);
  if (allModels.length === 0) {
    return { ok: false, reason: 'No models are configured in /configure.' };
  }

  const byKey = allModels.find((m) => m.key === clean);
  const matched =
    byKey ??
    (() => {
      const byId = allModels.filter((m) => m.modelId === clean);
      return byId.length === 1 ? byId[0] : undefined;
    })();

  if (!matched) {
    const ambiguousCount = allModels.filter((m) => m.modelId === clean).length;
    if (ambiguousCount > 1) {
      return {
        ok: false,
        reason: `Alias "${clean}" matches ${ambiguousCount} providers; pick a canonical provider::model entry.`,
      };
    }
    return {
      ok: false,
      reason: `Alias "${clean}" is not in the currently configured model registry.`,
    };
  }

  const provider = config.providers.find((p) => p.id === matched.providerId);
  if (!provider) {
    return {
      ok: false,
      reason: `Provider "${matched.providerId}" for "${clean}" is missing.`,
    };
  }

  return {
    ok: true,
    binding: {
      alias: matched.key,
      modelRef: matched,
      provider,
    },
  };
}

export function getModeRolesMetadata(mode: RunMode): readonly RoleMetadata[] {
  return mode === 'orchestrator' ? ORCHESTRATOR_ROLES : PLAN_ROLES;
}

export function getModeBindingsRecord(
  config: OrthogonalisConfig,
  mode: RunMode,
): Record<string, string | null> {
  const parsed = parseModeModelBindingsConfig(config.modes);
  return mode === 'orchestrator'
    ? { ...parsed.orchestrator.models }
    : { ...parsed.plan.models };
}

/**
 * Strict pre-flight validator for `/orchestrator` and `/plan`.
 * Blocks execution if any required role is unassigned or any assigned alias fails resolution.
 */
export function validateModeModelConfig(
  config: OrthogonalisConfig,
  mode: RunMode,
): ModeConfigValidationResult {
  const roles = getModeRolesMetadata(mode);
  const bindings = getModeBindingsRecord(config, mode);

  const missingRequired: string[] = [];
  const invalidBindings: InvalidBindingDetail[] = [];
  const resolved: Record<string, ResolvedModelBinding | null> = {};
  const frozenAliases: Record<string, string | null> = {};

  for (const meta of roles) {
    const rawAlias = bindings[meta.role] ?? null;
    if (!rawAlias) {
      if (meta.required) {
        missingRequired.push(meta.role);
      }
      resolved[meta.role] = null;
      frozenAliases[meta.role] = null;
      continue;
    }

    const res = resolveModelAlias(config, rawAlias);
    if (!res.ok) {
      invalidBindings.push({
        role: meta.role,
        alias: rawAlias,
        reason: res.reason,
      });
      resolved[meta.role] = null;
      frozenAliases[meta.role] = rawAlias;
      continue;
    }

    resolved[meta.role] = res.binding;
    frozenAliases[meta.role] = res.binding.alias;
  }

  if (missingRequired.length > 0 || invalidBindings.length > 0) {
    return {
      ok: false,
      mode,
      missingRequired,
      invalidBindings,
      notice: `Cannot start /${mode}: model aliases have not been assigned for required roles. Configure them below before running.`,
    };
  }

  return {
    ok: true,
    mode,
    resolved,
    frozenAliases,
  };
}
