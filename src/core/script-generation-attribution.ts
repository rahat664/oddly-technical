import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Stable labels corresponding to operations found in the script runner and LLM
 * adapter. Editorial and payoff checks that run locally create no admission.
 * `unattributed` is reserved for a real admission whose caller cannot be
 * classified at its trusted orchestration boundary.
 */
export const SCRIPT_PROVIDER_SUBSTAGES = [
  "provider_health",
  "model_readiness",
  "hook_proposal",
  "hook_grounding",
  "script_draft",
  "script_grounding",
  "script_editorial",
  "script_repair",
  "reserve_generation",
  "other_provider_operation",
  "unattributed",
] as const;

export type ScriptProviderSubstage = (typeof SCRIPT_PROVIDER_SUBSTAGES)[number];

export interface ScriptProviderAttribution {
  substage: ScriptProviderSubstage;
  operationId?: string;
  candidateId?: string;
  hookId?: string;
  draftId?: string;
  retryOrdinal?: number;
  parentOperationId?: string;
  caller?: string;
}

const attributionContext = new AsyncLocalStorage<ScriptProviderAttribution>();

export function currentScriptProviderAttribution(): ScriptProviderAttribution {
  return attributionContext.getStore() ?? { substage: "unattributed" };
}

export function withScriptProviderAttribution<T>(
  value: ScriptProviderAttribution,
  action: () => T,
): T {
  if (!SCRIPT_PROVIDER_SUBSTAGES.includes(value.substage))
    throw new Error("script_provider_attribution_substage_invalid");
  return attributionContext.run(sanitizeScriptProviderAttribution(value), action);
}

/** Retain only bounded identifiers; prompts, responses, and arbitrary objects are never accepted. */
export function sanitizeScriptProviderAttribution(
  value: ScriptProviderAttribution,
): ScriptProviderAttribution {
  if (!SCRIPT_PROVIDER_SUBSTAGES.includes(value.substage))
    throw new Error("script_provider_attribution_substage_invalid");
  const result: ScriptProviderAttribution = { substage: value.substage };
  for (const key of ["operationId", "candidateId", "hookId", "draftId", "parentOperationId", "caller"] as const) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== "string" || raw.length > 160 || /[\r\n\0]/u.test(raw))
      throw new Error(`script_provider_attribution_${key}_invalid`);
    result[key] = raw;
  }
  if (value.retryOrdinal !== undefined) {
    if (!Number.isSafeInteger(value.retryOrdinal) || value.retryOrdinal < 1 || value.retryOrdinal > 1000)
      throw new Error("script_provider_attribution_retry_ordinal_invalid");
    result.retryOrdinal = value.retryOrdinal;
  }
  return result;
}
