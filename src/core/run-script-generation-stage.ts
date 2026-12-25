// @ts-nocheck
import { creatorVoicePromptGuidance } from "./creator-voice.js";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
var __defProp = Object.defineProperty;
var __name = (target, value) =>
  __defProp(target, "name", { value, configurable: true });
import { z } from "zod";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { saveRunningStageOutput } from "../db/stage-output.js";
import {
  advancePipelineStage,
  assertResearchValidationOutput,
  assertScriptGenerationOutput,
  failCurrentStage,
  parseStageParentBinding,
} from "../db/stages.js";
import { requestStructuredJson } from "../providers/llm/client.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import {
  GroundingReviewSchema,
  HookCandidateSchema,
  ScriptDraftSchema,
  ScriptGenerationOutputV2Schema,
} from "./script-generation-output.js";
import { SCRIPT_GENERATION_CONFIG, estimateShortDurationSeconds, getScriptDurationConfig, getScriptDurationPolicy, shortDurationPromptGuidance } from "./script-generation-config.js";
import {
  assertHookSemanticDisposition,
  classifyHookSemantics,
  embeddedOutcome,
} from "./hook-semantics.js";
import { buildEvidenceConstrainedHookProposals } from "./evidence-constrained-hook-proposals.js";
import { hasUnsupportedTechnicalPercentageScope } from "./research-quantities.js";
import { detectUnsupportedCrossClaimRelationship, detectUnsupportedSingleClaimRelation, designIntentPattern, scriptNumberTokens, scriptSectionIsFactual } from "./script-content-safety.js";
import { currentScriptGenerationExecution } from "./script-generation-context.js";
import { currentScriptProviderAttribution, withScriptProviderAttribution, type ScriptProviderSubstage } from "./script-generation-attribution.js";
import { serializeScriptGenerationError } from "./script-generation-error-diagnostics.js";
import {
  allocateScriptNarrativeClaimOwners,
  assertNarrativeSpineMatchesValidation,
  buildScriptNarrativeSpine,
  findScriptNarrativeOwnershipViolations,
} from "./script-narrative-spine.js";
const withDefaultProviderSubstage = (substage: ScriptProviderSubstage, action: () => any, identifiers: { operationId?: string; candidateId?: string; hookId?: string; draftId?: string; caller?: string } = {}) => {
  const current = currentScriptProviderAttribution();
  return withScriptProviderAttribution(current.substage === "unattributed" ? { substage, ...identifiers } : { ...current, ...identifiers }, action);
};
const reviewWithProviderSubstage = (review: any, substage: ScriptProviderSubstage, text: string, evidence: any[], ids: { candidateId?: string; hookId?: string; draftId?: string } = {}) =>
  withScriptProviderAttribution({ substage, ...ids }, () => review(text, evidence));
const HOOK_SLOTS = [
    "open_question",
    "hypothetical_scenario",
    "visual_scenario",
    "directly_grounded_fact",
  ],
  REFILL_HOOK_SLOTS = [
    "directly_grounded_fact",
    "directly_grounded_fact",
    "open_question",
    "visual_scenario",
  ];
const SCRIPT_REWORK_ELIGIBILITY_CONTRACT_VERSION = 2;
function hookDispositionForError(message) {
  if (/exactly one supporting claim ID|multiple supporting claim IDs/i.test(message))
    return "multi_claim_hook";
  if (/authorized hook claim|target claim ID|claim-scoped hook/i.test(message))
    return "wrong_claim_scope";
  if (/unsupported numeric|unsupported severity/i.test(message))
    return "unsupported_number";
  if (/embedded outcome without support/i.test(message))
    return "embedded_outcome_without_support";
  if (/unsupported factual presupposition/i.test(message))
    return "unsupported_presupposition";
  if (/hook score/i.test(message)) return "hook_score_failure";
  if (/cross-claim|unsupported relationship/i.test(message))
    return "unsupported_relationship";
  if (/design intent/i.test(message)) return "unsupported_design_intent";
  if (/discourse/i.test(message)) return "grounding_review_failed";
  if (
    /factual segment|grounding review|unknown or excluded supporting claim/i.test(
      message,
    )
  )
    return "unsupported_fact";
  return "grounding_review_failed";
}
__name(hookDispositionForError, "hookDispositionForError");
function scriptDispositionForError(message) {
  if (/expansion_claim_ownership_failure/i.test(message))
    return "expansion_claim_ownership_failure";
  if (/expansion_claim_coverage_failure/i.test(message))
    return "expansion_claim_coverage_failure";
  if (/expansion_hook_echo/i.test(message)) return "expansion_hook_echo";
  if (/wrapper_empty_after_hook_echo/i.test(message))
    return "wrapper_empty_after_hook_echo";
  if (/wrapper_empty/i.test(message)) return "wrapper_empty";
  if (/wrapper_duplicate_hook/i.test(message)) return "wrapper_duplicate_hook";
  if (/wrapper_design_intent/i.test(message)) return "wrapper_design_intent";
  if (/wrapper_relationship/i.test(message)) return "wrapper_relationship";
  if (/wrapper_number/i.test(message)) return "wrapper_number";
  if (/wrapper_generic_filler/i.test(message)) return "wrapper_generic_filler";
  if (/wrapper_abstract_filler/i.test(message))
    return "wrapper_abstract_filler";
  if (/wrapper_low_relevance/i.test(message)) return "wrapper_low_relevance";
  if (/editorial_extension_duplicate/i.test(message))
    return "editorial_extension_duplicate";
  if (/editorial_extension_generic/i.test(message))
    return "editorial_extension_generic";
  if (/editorial_extension_too_short/i.test(message))
    return "editorial_extension_too_short";
  if (/wrapper_factual_claim/i.test(message)) return "wrapper_factual_claim";
  if (/unknown or excluded supporting claim/i.test(message))
    return "unknown_claim";
  if (/unsupported numeric/i.test(message)) return "unsupported_number";
  if (/unsupported relationship|cross-claim/i.test(message))
    return "unsupported_relationship";
  if (/design intent/i.test(message)) return "unsupported_design_intent";
  if (/discourse/i.test(message)) return "discourse_grounding_failed";
  if (/narration|fullNarration|match/i.test(message))
    return "narration_mismatch";
  if (/length|word count|duration/i.test(message)) return "length_failure";
  if (/grounding review|unsupported fact|factual segment/i.test(message))
    return "atomic_entailment_failed";
  return "unsupported_fact";
}
__name(scriptDispositionForError, "scriptDispositionForError");
class HookOptimizationError extends Error {
  constructor(message, diagnostics) {
    super(message);
    this.diagnostics = diagnostics;
    this.name = "HookOptimizationError";
  }
  diagnostics;
  static {
    __name(this, "HookOptimizationError");
  }
}
class HookDecisionLedgerInvariantError extends Error {
  constructor(snapshot) {
    super("Hook decision ledger accounting invariant failed");
    this.name = "HookDecisionLedgerInvariantError";
    this.diagnostics = {
      failureClass: "hook_decision_ledger_accounting_invariant",
      hookDecisionLedgerAccounting: snapshot,
      decisions: snapshot.decisions,
      rawGenerated: snapshot.rawCandidateCount,
      structurallyValid: snapshot.parsedCandidateCount,
      unique: snapshot.uniqueCount,
      duplicates: snapshot.duplicateCount,
      eligible: snapshot.eligibleCount,
      rejected: { accounted_rejection: snapshot.rejectedUniqueCount },
      generationTelemetry: snapshot.generationTelemetry,
      eligibleHookScores: snapshot.eligibleHookScores,
    };
  }
  diagnostics;
  static {
    __name(this, "HookDecisionLedgerInvariantError");
  }
}
function assertHookDecisionLedgerConsistent(ledger, snapshot) {
  const eligibleDispositions = new Set([
    "eligible_factual",
    "eligible_rhetorical",
  ]);
  const duplicateDispositions = new Set([
    "exact_duplicate",
    "near_duplicate",
  ]);
  const inconsistent = ledger.some((decision) => {
    const isEligible = eligibleDispositions.has(decision.terminalDisposition);
    const isDuplicate = duplicateDispositions.has(
      decision.terminalDisposition,
    );
    return (
      (isDuplicate &&
        (decision.structurallyValid !== true ||
          decision.duplicate !== true ||
          decision.eligible === true)) ||
      (decision.duplicate === true && !isDuplicate) ||
      (decision.eligible === true &&
        (decision.structurallyValid !== true ||
          decision.duplicate === true ||
          !isEligible)) ||
      (isEligible && decision.eligible !== true)
    );
  });
  const structural = ledger.filter(
    (decision) => decision.structurallyValid === true,
  ).length;
  const duplicate = ledger.filter(
    (decision) =>
      decision.structurallyValid === true && decision.duplicate === true,
  ).length;
  const eligible = ledger.filter(
    (decision) =>
      decision.structurallyValid === true && decision.eligible === true,
  ).length;
  const rejectedUnique = ledger.filter(
    (decision) =>
      decision.structurallyValid === true &&
      decision.duplicate === false &&
      decision.eligible === false,
  ).length;
  if (
    inconsistent ||
    structural !== duplicate + eligible + rejectedUnique
  )
    throw new HookDecisionLedgerInvariantError(snapshot);
}
function persistHookDecisionLedgerInvariantDiagnostics(
  db,
  jobId,
  stageRunId,
  validationStageRunId,
  executionId,
  error,
) {
  const snapshot = error?.diagnostics?.hookDecisionLedgerAccounting;
  if (!snapshot || error?.name !== "HookDecisionLedgerInvariantError") return;
  const existing = db
    .prepare(
      "SELECT payload_json FROM events WHERE job_id = ? AND type = 'script_generation_hook_ledger_invariant' ORDER BY rowid DESC",
    )
    .all(jobId);
  if (
    existing.some((row) => {
      try {
        const payload = JSON.parse(row.payload_json);
        return (
          payload.scriptGenerationStageRunId === stageRunId &&
          payload.executionId === executionId
        );
      } catch {
        return false;
      }
    })
  )
    return;
  appendResearchEvent(db, jobId, "script_generation_hook_ledger_invariant", {
    executionId,
    scriptGenerationStageRunId: stageRunId,
    researchValidationStageRunId: validationStageRunId,
    errorCode: "HOOK_DECISION_LEDGER_ACCOUNTING_INVARIANT",
    message: error.message.slice(0, 240),
    snapshot,
  });
}
class ScriptOptimizationError extends Error {
  constructor(message, diagnostics) {
    super(message);
    this.diagnostics = diagnostics;
    this.name = "ScriptOptimizationError";
  }
  diagnostics;
  static {
    __name(this, "ScriptOptimizationError");
  }
}
class HookEligibilityError extends Error {
  static {
    __name(this, "HookEligibilityError");
  }
  constructor(message) {
    super(message);
    this.name = "HookEligibilityError";
  }
}
function buildScriptGenerationPrompt(input) {
  const claims = input.claims
    .map((c) =>
      [
        `CLAIM ID: ${c.claimId}`,
        `GROUP ID: ${c.groupId}`,
        `CLAIM TYPE: ${c.claimType}`,
        `IMPORTANCE: ${c.importance}`,
        "EVIDENCE:",
        c.evidence.text,
        "END EVIDENCE",
      ].join("\n"),
    )
    .join("\n\n");
  const retry = input.failure
    ? `
PREVIOUS STRUCTURAL OR GROUNDING FAILURE (fix it; do not repeat it):
${input.failure.slice(0, 1200)}
`
    : "";
  const editorial = input.editorialFeedback
    ? `
EDITORIAL FEEDBACK (non-factual; do not treat it as evidence):
${input.editorialFeedback.slice(0, 1e3)}
`
    : "";
  const exclusions = input.excludeHookTexts?.length
    ? `
DO NOT REPEAT THESE EXISTING HOOKS:
${input.excludeHookTexts.map((value) => `- ${value}`).join("\n")}
`
    : "";
  const selectedHook = input.hook
    ? `\nSELECTED HOOK (use exactly this application-owned hook):\n${input.hook.text ?? input.hook.id ?? ""}\nEND SELECTED HOOK`
    : "";
  const hookClaimIds = input.hookClaimIds ?? input.generationClaimIds ?? [];
  const selectedSpine = hookClaimIds.length
    ? `\nSELECTED HOOK CLAIM IDS (these bind only the selected hook): ${hookClaimIds.join(", ")}\n`
    : "";
  const scriptEvidenceIds =
    input.scriptEvidenceClaimIds ?? input.claims.map((claim) => claim.claimId);
  const scriptEvidenceInventory =
    input.phase === "hook" || input.phase === "hooks"
      ? ""
      : `\nSCRIPT-BODY EVIDENCE INVENTORY (the hook selection does not remove these claims): ${scriptEvidenceIds.join(", ")}\n`;
  const narrativeSpine = input.narrativeSpine
    ? (() => {
        const owners = input.claimOwnership ?? allocateScriptNarrativeClaimOwners(input.narrativeSpine);
        return `\nAUDITABLE NARRATIVE SPINE (a generation plan, not evidence):\nPlan ID: ${input.narrativeSpine.id}\nHook scope: ${input.narrativeSpine.hookScope}. ${input.narrativeSpine.hookScope === "unresolved_rhetorical" ? "The application-owned hook is rhetorical context, has no factual claim ownership, and must remain unresolved." : "The application-owned factual hook owns only its bound claim."}\n${owners.map((owner, index) => `${index + 1}. ${owner.role}: ${owner.claimId} — factual owner section: ${owner.section}`).join("\n")}\nClaim ownership is exact: put each selected claim ID in the supportingClaimIds array of exactly one section with its assigned owner. A section ID or purpose is not a claim annotation. Put a closing-owned claim in closing.supportingClaimIds, not a body qualification; do not copy it into both. Never copy a hook-owned claim into the body or closing. The application replaces the returned hook text and bindings with the selected hook before validation, so do not use a model-authored hook as a factual section. Claim IDs are annotations, not spoken words.\nRelationship policy: ${input.narrativeSpine.relationshipPolicy}. Present selected claims as separate atomic facts. No causal, explanatory, enabling, quantitative, or guarantee relationship between separate claims is authorized by this plan. Use only a neutral transition unless one cited claim itself states the relationship.\nPayoff: use claim ${input.narrativeSpine.payoff.claimId} as a distinct supported takeaway only when its owner section is closing. If the payoff claim is already owned by the hook, close with a concise non-factual resolution; do not repeat that claim. Do not repeat the opening or an earlier proposition.\nEND NARRATIVE SPINE\n`;
      })()
    : "";
  const durationGuidance = input.contentType === "short"
    ? `\nSHORTS DURATION POLICY: ${shortDurationPromptGuidance()}\n`
    : "";
  const lane =
    input.hookLane === "rhetorical"
      ? "For this hook, prefer a non-factual curiosity or hypothetical scenario. A question may have no supportingClaimIds, but it must not presuppose an unsupported mechanism, relationship, number, cause, or design intent."
      : input.hookLane === "grounded"
        ? "For this hook, use at most one directly supported factual claim; a rhetorical hook may still have no supportingClaimIds."
        : "Use a safe mix of non-factual curiosity/scenario hooks and directly supported factual hooks.";
  const slot = input.hookSlot
    ? `Requested framing slot: ${input.hookSlot}. Use this framing, but do not treat the slot label as evidence or a safety bypass.${input.hookSlot === "directly_grounded_fact" ? " Include exactly one supplied supportingClaimIds value. Choose one claim and write a tight spoken paraphrase that stays close to its evidence; do not broaden capability into purpose or a stronger outcome, add a mechanism, or say more than that claim entails. Do not add due to, because, therefore, which is why, allowing, resulting in, uses, or other causal/mechanism bridges unless the evidence contains them. Do not add half, most, almost all, or other unsupported severity quantities." : " Leave rhetorical outcomes unresolved; do not state an outcome and then ask why/how."}`
    : "";
  const output =
    input.phase === "hook" || input.phase === "hooks"
      ? "Return ONLY the generated hook candidate. Do not return body, closing, fullNarration, wordCount, bindings, metadata, or an input/context object."
      : "Return ONLY the generated script object. The top-level output fields must be exactly: hook, body, closing. Do not repeat TOPIC, CONTENT TYPE, or ALLOWED CLAIMS.";
  const expansionRules =
    input.scriptGenerationMode === "validated_claim_expansion"
       ? " Use each selected factual claim as a separate atomic factual section in its assigned owner section. Every required selected claim ID must appear exactly once in supportingClaimIds; a claim ID used as section.id does not count. Do not omit or repeat claims, combine claims, or repeat the same proposition. A claim-bound application-owned factual hook consumes only its bound claim's occurrence. An unresolved rhetorical hook has no factual claim binding and consumes no selected claim occurrence. The model-authored hook is replaced by the application; do not use it to satisfy claim coverage. Preserve qualifiers, levels, units, and numbers. Do not introduce scan, read, decode, function, work, reliability, design intent, built-to, or causal predicates unless assigned evidence contains them. The explanation, supporting detail, and closing must develop the hook rather than repeat or paraphrase it."
      : "";
  const scriptRules =
    input.phase === "hook" || input.phase === "hooks"
      ? ""
      : " TOPIC and SELECTED HOOK are editorial context, not factual evidence. A hypothetical or rhetorical hook is a question, not proof that its scenario or outcome occurs. Do not answer an unsupported damage scenario with a yes/no result, turn could/what-if wording into an asserted outcome, or preserve an unsupported severity as fact. Keep an unresolved scenario unresolved and explain only what the supplied evidence establishes. Preserve each evidence claim's subject, predicate, conditions, and qualifiers. Claims are independent unless one supplied evidence excerpt explicitly states their relationship; do not infer that one claim causes, enables, explains, or guarantees another. Cite each factual segment only with the directly applicable claim ID or IDs; editorial transitions may have none only when non-factual.";
  const shortsCompositionPlan =
    input.phase !== "hook" &&
    input.phase !== "hooks" &&
    input.contentType === "short"
      ? ` SHORTS COMPOSITION PLAN: Give each segment a different job. The hook opens the question or curiosity; the explanation states a directly supported point; add a distinct supplied claim as a qualification only when it genuinely adds information; the final payoff should connect the explanation to a supported condition or provide a concise non-factual resolution, not repeat the hook or an earlier sentence. Put the actual role in each section's purpose field (hook, explanation, qualification, payoff). Do not restate a proposition in different words to create progression. A short non-factual transition may connect ideas, but it must not smuggle in a new factual claim. ${input.scriptGenerationMode === "validated_claim_expansion" ? "Every selected spine claim is required in its assigned section. Claims outside the selected spine are out of scope." : "Do not force every available claim into the script. If the evidence cannot support a distinct segment, omit it rather than inventing a mechanism, outcome, guarantee, or technical detail."}`
      : "";
  const editorialRepair = input.editorialRepairGuidance
    ? `\nEDITORIAL REPAIR GUIDANCE (not evidence; preserve all grounding rules):\n${String(input.editorialRepairGuidance).slice(0, 1200)}\n`
    : "";
  const hookPhase = input.phase === "hook" || input.phase === "hooks";
  const hookBoundary = hookPhase
    ? input.authorizedHookClaimId
      ? "GLOBAL EDITORIAL CONTEXT (single authorized proposition; broad topic title omitted):\nCreate curiosity using only the proposition in the authorized evidence.\n\nFACTUAL EVIDENCE AUTHORIZED FOR THIS HOOK:"
      : `GLOBAL EDITORIAL CONTEXT (topic only; it is not factual evidence):\n${input.topic}\n\nFACTUAL EVIDENCE AUTHORIZED FOR THIS HOOK:`
    : `TOPIC:\n${input.topic}`;
  const hookScope = input.authorizedHookClaimId
    ? `\nFACTUAL HOOK SCOPE: This is a single-claim slot. The only authorized supportingClaimIds value is exactly "${input.authorizedHookClaimId}". Return exactly that one ID only if the hook text is actually entailed by its evidence. Do not cite, combine, or introduce another proposition. Never substitute another claim.`
    : "";
  const proposalGuidance = input.hookProposal
    ? `\nEVIDENCE-CONSTRAINED WORDING REFERENCE (style reference only; the claim evidence remains authoritative):\n${input.hookProposal}\nPreserve this reference's exact proposition. You may improve spoken phrasing only; do not add or strengthen factual content. If you cannot preserve it faithfully, return the reference wording unchanged.\n`
    : "";
  return `${hookBoundary}

CONTENT TYPE:
${input.contentType}${selectedHook}${selectedSpine}${scriptEvidenceInventory}${narrativeSpine}

${hookPhase ? "AUTHORIZED FACTUAL EVIDENCE FOR THIS HOOK:" : "ALLOWED FACTUAL CLAIMS:"}
${claims}
END ${hookPhase ? "AUTHORIZED HOOK EVIDENCE" : "ALLOWED CLAIMS"}
${exclusions}${editorial}${editorialRepair}${retry}

CREATOR STYLE GUIDANCE (style only; all supplied evidence, factual restrictions, safety rules, and editorial requirements take precedence):
${creatorVoicePromptGuidance()}
${lane}
${slot}
${hookScope}
${proposalGuidance}
${durationGuidance}${output}${scriptRules}${shortsCompositionPlan}${expansionRules} ${input.scriptGenerationMode === "validated_claim_expansion" ? "Expansion coverage is strict: represent each selected claim once across the complete script, including a claim-bound factual hook; never repeat a selected proposition to fill another section." : "For a full script request, use only the supplied eligible claims; you are not required to use every claim."}`;
}
__name(buildScriptGenerationPrompt, "buildScriptGenerationPrompt");
function editorialRepairGuidance(failures = []) {
  const reasons = new Set(failures);
  const guidance = [];
  if (reasons.has("editorial_redundancy_failure"))
    guidance.push(
      "Remove repeated propositions, including any body or closing echo of the selected hook. Do not replace repetition with a synonym paraphrase; preserve each supported fact once in its own narrative role.",
    );
  if (reasons.has("editorial_payoff_failure"))
    guidance.push(
      "Give the closing a distinct payoff function: resolve the opening using a supported qualification or a concise non-factual transition. Do not simply summarize or repeat the hook.",
    );
  if (
    reasons.has("editorial_script_score_failure") ||
    reasons.has("editorial_final_score_failure")
  )
    guidance.push(
      "Improve progression and information density by assigning different jobs to hook, explanation, qualification, and close. Do not add facts or filler to raise a score.",
    );
  if (reasons.has("editorial_duration_failure"))
    guidance.push(
      "Adjust length only as needed to enter the configured acceptable duration range; do not pad, repeat, or target the preferred range at the expense of clarity.",
    );
  return guidance.join(" ").slice(0, 1200);
}
__name(editorialRepairGuidance, "editorialRepairGuidance");
const defaultGenerate = __name(async (input) => {
  const config = loadLlmRuntimeConfig();
  const response = await withDefaultProviderSubstage("script_draft", () => requestStructuredJson(
    {
      system: `You write one concise, natural spoken English script for Oddly Technical. Every factual statement must cite one or more allowed claim IDs. Do not add facts, numbers, percentages, levels, mechanisms, history, or examples beyond the supplied evidence. Rhetorical transitions may have no citations. The response schema is strict; follow it exactly.`,
      user: buildScriptGenerationPrompt(input),
      schema: z.toJSONSchema(ScriptDraftSchema),
      maxTokens: 900,
    },
    ScriptDraftSchema,
  ), { operationId: `script-draft-${input.attempt ?? 0}`, caller: "default_generate" });
  return {
    draft: response.data,
    provider: "local_llm",
    model: config.modelAlias,
    generationTokensPerSecond:
      response.timings?.generationTokensPerSecond ?? null,
  };
}, "defaultGenerate");
function buildHookGenerationRequest(input) {
  const scoped = input.hookSlot === "directly_grounded_fact"
    ? input.authorizedHookClaimId
      ? { ...input, claims: input.claims.filter((claim) => claim.claimId === input.authorizedHookClaimId) }
      : input
    : input;
  if (input.hookSlot === "directly_grounded_fact" &&
      (!input.authorizedHookClaimId || scoped.claims.length !== 1))
    throw new Error("directly_grounded_fact requires exactly one authorized hook claim");
  return {
    system: "Generate one hook candidate only. Return exactly modelId, slot, text, supportingClaimIds. For a factual single-claim slot, cite exactly the authorized claim ID and no other ID; the text itself must be entailed by that claim. Never substitute a different claim. Do not assert scanner or decoding outcomes. Do not return body, closing, fullNarration, or any script fields. Respect the requested framing and leave rhetorical outcomes unresolved.",
    user: buildScriptGenerationPrompt({ ...scoped, phase: "hook" }),
    schema: z.toJSONSchema(HookCandidateSchema),
    maxTokens: 300,
  };
}
async function requestHookCandidate(input, transport = requestStructuredJson, model = "local_llm") {
  const response = await withDefaultProviderSubstage("hook_proposal", () => transport(
    buildHookGenerationRequest(input),
    HookCandidateSchema,
  ), { operationId: `hook-proposal-${input.attempt ?? 0}`, caller: "hook_candidate_generator" });
  return {
    hook: response.data,
    provider: "local_llm",
    model,
    generationTokensPerSecond:
      response.timings?.generationTokensPerSecond ?? null,
  };
}
const defaultGenerateHook = __name(async (input) => {
  const config = loadLlmRuntimeConfig();
  return requestHookCandidate(input, requestStructuredJson, config.modelAlias);
}, "defaultGenerateHook");
const defaultGenerateScript = __name(async (input) => {
  const config = loadLlmRuntimeConfig();
  const response = await withDefaultProviderSubstage("script_draft", () => requestStructuredJson(
    {
      system:
        input.scriptGenerationMode === "validated_claim_expansion"
          ? "Write one evidence-bounded script using the selected hook and supplied spine. Follow the spine's exact claim-to-section ownership and exact-once coverage. The application inserts the selected hook; return a schema-valid hook placeholder but do not use a model-authored hook to satisfy factual coverage. Put only the claim IDs assigned to each body or closing section in that section. Keep rhetorical hooks unbound and unresolved. Preserve each claim's evidence subject, predicate, conditions, and qualifiers. Use close spoken paraphrases. Do not add scanning outcomes, mechanisms, causal bridges, numbers, comparisons, guarantees, or relationships unless the applicable evidence explicitly states them. Separate independently supported claims with neutral transitions. Return only hook, body, and closing."
          : "Write one grounded script using the selected hook and the complete supplied set of eligible factual claims. The hook remains bound to its own listed supporting claim IDs; the script body may also use other supplied claims when they add a distinct, directly supported point. Preserve each claim's evidence subject, predicate, conditions, and qualifiers. Prefer close spoken paraphrases over stronger claims. Do not add why, mechanism, structure, resilience, scanning correctness, design purpose, implementation detail, numbers, comparisons, or causal bridges unless the applicable evidence explicitly says so. Do not combine separate claims into an unsupported relationship. Do not use designed with, designed to, built into, built-in, works by, because, based on, uses a mathematical method, resilient, or original data unless the evidence contains that concept. Do not force every claim into the script or repeat a fact simply to fill duration. Every factual segment must carry only its directly applicable supportingClaimId or IDs. Return only hook, body, and closing.",
      user: buildScriptGenerationPrompt({
        topic: input.topic,
        contentType: input.contentType,
        claims: input.claims,
        generationClaimIds: input.generationClaimIds,
        hookClaimIds: input.hookClaimIds,
        scriptEvidenceClaimIds: input.scriptEvidenceClaimIds,
        scriptGenerationMode: input.scriptGenerationMode,
        narrativeSpine: input.narrativeSpine,
        claimOwnership: input.claimOwnership,
        hook: input.hook,
        attempt: input.attempt,
        failure: input.failure,
        editorialFeedback: input.editorialFeedback,
        hookSlot: input.hookSlot ?? "directly_grounded_fact",
        phase: "script",
      }),
      schema: z.toJSONSchema(ScriptDraftSchema),
      maxTokens: 900,
    },
    ScriptDraftSchema,
  ), { operationId: `script-draft-${input.attempt ?? 0}`, candidateId: input.candidateId, hookId: input.hook?.id, caller: "script_candidate_generator" });
  return {
    draft: response.data,
    provider: "local_llm",
    model: config.modelAlias,
    generationTokensPerSecond:
      response.timings?.generationTokensPerSecond ?? null,
  };
}, "defaultGenerateScript");
const EditorialCompositionSchema = z
  .object({
    transition: z.string().max(2400).optional(),
    closing: z.string().max(2400).optional(),
  })
  .strict();
const RestatementSchema = z
  .object({ text: z.string().min(1).max(2400) })
  .strict();
function editorialOperationId(input) {
  const candidateId = input.candidateId ?? input.repairSourceCandidateId;
  if (!candidateId) return undefined;
  const phase = input.repairReason === "editorial_duration_failure" ? "duration" : "wrapper";
  return `script-editorial-${candidateId}-${phase}-${input.wrapperAttempt ?? 1}`;
}
const defaultGenerateEditorial = __name(async (input) => {
  const config = loadLlmRuntimeConfig();
  const deficit = Number(input.durationDeficitBefore ?? 0);
  const wordsPerSecond = SCRIPT_GENERATION_CONFIG.narrationWordsPerMinute / 60;
  const targetWords = Math.max(10, Math.min(20, Math.ceil(deficit * wordsPerSecond)));
  const maxWords = Math.min(targetWords + 5, 24);
  const requestedWordRange =
    deficit > 0 ? `${targetWords}-${maxWords}` : "12-25";
  const editorialAnchors = (input.editorialAnchors ?? []).filter(Boolean);
  const feedback = String(input.editorialFeedback ?? "").trim();
  const exclusions = (input.excludeEditorialTexts ?? [])
    .filter(Boolean)
    .slice(-6);
  const feedbackInstructions = /wrapper_duplicate_hook/i.test(feedback)
    ? "The previous wrapper repeated or re-asked the selected hook. Leave the hook's question and factual proposition untouched. Add a different, unresolved audience transition without paraphrasing its wording, claiming an outcome, or repeating the evidence. If no distinct safe transition exists, leave the field empty."
    : /wrapper_low_relevance/i.test(feedback)
    ? "Use at least one supplied EDITORIAL ANCHOR token verbatim; do not become more factual to achieve relevance."
    : /wrapper_abstract_filler/i.test(feedback)
      ? "Use concrete wording tied to one supplied anchor; avoid philosophical or general framing."
      : /wrapper_factual_claim/i.test(feedback)
        ? "Retain an anchor but rewrite as an unresolved editorial question or frame; do not assert an outcome, capability, mechanism, or state."
        : /(duplicate|redundancy)/i.test(feedback)
          ? "Use a different sentence structure without repeating or closely paraphrasing the rejected line."
          : /wrapper_number/i.test(feedback)
            ? "Remove all numbers completely."
            : "Follow the safety contract literally.";
  const response = await withDefaultProviderSubstage("script_editorial", () => requestStructuredJson(
    {
      system: `Do NOT output the SELECTED HOOK or any complete copy of it. Your response fields contain ONLY text that comes after the hook; the application inserts the hook separately. Do not begin transition or closing by copying the selected hook. Return only short, non-factual editorial wrapper text. Do not return a hook, fact, claim paraphrase, mechanism, cause, benefit, reliability statement, design statement, application, number, condition, or full narration. The application owns all factual content. Allowed functions are reaction, anticipation, framing, unresolved-question setup, conversational emphasis, and transition. Every sentence must avoid asserting what the subject does or can do. Prefer the requested bounded spoken-word range; either field may be empty.\n${creatorVoicePromptGuidance()}`,
      user: `${input.editorialMode === "discourse_only" ? `EDITORIAL MODE: DISCOURSE_ONLY\nSEMANTIC CLASS: ${input.editorialSemanticClass ?? "other"}\nSAFE DISCOURSE REFERENCE: ${input.editorialDiscourseReference ?? "that detail"}` : `TOPIC:\n${input.topic}\n\nSELECTED HOOK (read-only context; do not repeat, quote, or answer it):\n${input.hookText}`}\n\nEDITORIAL ANCHORS (required exact lexical anchors): ${editorialAnchors.join(", ") || "none"}\nWRAPPER ROLE: ${input.wrapperRole ?? "reaction_or_transition"}\nREQUESTED ADDITIONAL SPOKEN WORD RANGE: ${requestedWordRange} (bounded incremental guidance, not an exact target)\n${editorialAnchors.length ? "Every non-empty editorial sentence or field MUST contain at least one supplied EDITORIAL ANCHOR token verbatim. Do not invent synonyms when exact lexical relevance is required." : `No lexical anchors are required; use the safe discourse reference ${input.editorialDiscourseReference ?? "that detail"} when it helps, while keeping the text safely non-factual and concise.`}\n${exclusions.length ? `DO NOT repeat or closely paraphrase these rejected/accepted editorial lines:\n${exclusions.join("\n")}` : ""}\nSPECIFIC REPAIR INSTRUCTION: ${feedbackInstructions}\n${input.editorialMode === "discourse_only" ? "Write only audience-facing connective language. Do not mention or describe the subject, product, system, technology, mechanism, damage, recovery, design, capability, behavior, result, or evidence. Refer only to discourse concepts such as that question, that scenario, that detail, the setup, the answer, the explanation, the next part, or the conclusion." : "Use concrete spoken framing anchored to the supplied hook terms."} For expectation_frame, describe what a viewer might expect from the visible scenario without stating the real outcome. For transition_question, move toward the answer without asserting it. Do not restate the hook or evidence. Do not claim that the subject works, scans, decodes, recovers, survives, is reliable, is designed, or has a mechanism. Do not use because, due to, allowing, resulting in, or similar causal language.\n\n${input.failure ? `GENERAL REPAIR REASON:\n${String(input.failure).slice(0, 1e3)}\n` : ""}${feedback ? `PREVIOUS ATTEMPT REJECTION:\n${feedback.slice(0, 1e3)}\n` : ""}Return JSON with optional transition and closing strings. Keep every returned string editorial and non-factual; either field may be empty or omitted.`,
      schema: z.toJSONSchema(EditorialCompositionSchema),
      maxTokens: 300,
    },
    EditorialCompositionSchema,
  ), { operationId: editorialOperationId(input),
    candidateId: input.candidateId ?? input.repairSourceCandidateId, hookId: input.hookId, caller: "editorial_wrapper_generator" });
  return {
    transition: response.data.transition ?? "",
    closing: response.data.closing ?? "",
    provider: "local_llm",
    model: config.modelAlias,
    generationTokensPerSecond:
      response.timings?.generationTokensPerSecond ?? null,
  };
}, "defaultGenerateEditorial");
const defaultGenerateRestatement = __name(async (input) => {
  const config = loadLlmRuntimeConfig();
  const exclusions = (input.excludeEditorialTexts ?? [])
    .filter(Boolean)
    .slice(-6);
  const response = await withDefaultProviderSubstage("script_repair", () => requestStructuredJson(
    {
      system: `Rewrite exactly one supplied evidence claim as one concise spoken sentence. Preserve its subject, predicate, conditions, and qualifiers. Add no mechanism, cause, purpose, comparison, number, or broader outcome. Return only {text}; do not return claim IDs.\n${creatorVoicePromptGuidance()}`,
      user: `ONE CLAIM:\nCLAIM ID: ${input.claim.claimId}\nEVIDENCE: ${input.claim.evidence.text}\n\nRESTATEMENT ROLE: ${input.role ?? "clarification"}. For clarification, simplify the same supported proposition for a listener. For payoff, resolve the hook using only the same supported proposition in a concise concluding form. Do not add a new fact, mechanism, cause, purpose, number, comparison, or broader outcome. ${input.failure || input.rejectionReason ? `PREVIOUS RESTATEMENT REJECTION:\n${String(input.failure ?? input.rejectionReason).slice(0, 1e3)}\n${/progression_false/i.test(String(input.failure ?? input.rejectionReason)) ? "The previous wording was too similar; do not merely swap restore/recover/repair synonyms. Prefer a concise safe form over inventing novelty." : /redundancy/i.test(String(input.failure ?? input.rejectionReason)) ? "The previous paraphrase duplicated existing factual content; preserve the proposition and do not invent another fact." : /grounding/i.test(String(input.failure ?? input.rejectionReason)) ? "Preserve subject, predicate, and qualifiers more literally." : "Address the rejection while preserving factual safety."}` : ""}Return one tight spoken paraphrase only. ${exclusions.length ? `DO NOT repeat or closely paraphrase these previously rejected factual restatements:\n${exclusions.join("\n")}` : ""}`,
      schema: z.toJSONSchema(RestatementSchema),
      maxTokens: 180,
    },
    RestatementSchema,
  ), { operationId: input.candidateId ? `script-repair-${input.candidateId}-${input.repairOrdinal ?? input.attempt ?? 1}` : undefined,
    candidateId: input.candidateId, hookId: input.hookId, draftId: input.draftId, caller: "evidence_restatement_generator" });
  return {
    text: response.data.text,
    provider: "local_llm",
    model: config.modelAlias,
    generationTokensPerSecond:
      response.timings?.generationTokensPerSecond ?? null,
  };
}, "defaultGenerateRestatement");
const defaultReview = __name(
  async (segment, evidence) => withDefaultProviderSubstage("script_grounding", async () => {
      const response = await requestStructuredJson(
        {
          system:
            "Classify whether the script segment is fully supported by the ONE supplied exact evidence excerpt. Return supported only when that single excerpt directly entails every factual predicate and relationship in the segment. Use ONLY the supplied excerpt and ignore outside knowledge, plausibility, analogy, and shared categories. Reject inferred similarity, mechanism, causation, purpose, design intent, and relationships introduced by pronouns such as this method, this error correction, the same principle, or similar mathematics. If any detail is missing, return overclaimed or unsupported. Return only the review object.",
          user: `SCRIPT SEGMENT:
${segment}

ONE EXACT EVIDENCE EXCERPT:
CLAIM ID: ${evidence[0]?.claimId ?? "none"}
EVIDENCE: ${evidence[0]?.evidence.text ?? "none"}

Return only the review object.`,
          schema: z.toJSONSchema(GroundingReviewSchema),
          maxTokens: 250,
          singleAttempt: true,
        },
        GroundingReviewSchema,
      );
      return response.data;
    }),
  "defaultReview",
);
function wordCount(text) {
  return text.trim().split(/\s+/u).filter(Boolean).length;
}
__name(wordCount, "wordCount");
function hookTokenSimilarity(left, right) {
  const tokens = __name(
    (value) =>
      new Set(
        value
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]/gu, " ")
          .split(/\s+/u)
          .filter(Boolean),
      ),
    "tokens",
  );
  const a = tokens(left);
  const b = tokens(right);
  if (!a.size || !b.size) return 0;
  const intersection = [...a].filter((token) => b.has(token)).length;
  return intersection / (a.size + b.size - intersection);
}
__name(hookTokenSimilarity, "hookTokenSimilarity");
function hookCharacterSimilarity(left, right) {
  const a = left.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const b = right.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  if (!a.length || !b.length) return 0;
  const previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j];
      previous[j] =
        a[i - 1] === b[j - 1]
          ? diagonal + 0
          : Math.min(previous[j - 1] + 1, above + 1, diagonal + 1);
      diagonal = above;
    }
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}
__name(hookCharacterSimilarity, "hookCharacterSimilarity");
function classifyHookDuplicate(candidate, previous) {
  const normalized = candidate.trim().toLowerCase();
  const fingerprint = normalized.replace(/\s+/gu, " ").trim();
  if (previous.some((text) => text.trim().toLowerCase() === normalized || text.trim().toLowerCase().replace(/\s+/gu, " ").trim() === fingerprint)) return "exact_duplicate";
  if (previous.some((text) => hookTokenSimilarity(text, candidate) >= 0.9 || hookCharacterSimilarity(text, candidate) >= 0.975)) return "near_duplicate";
  return null;
}
__name(classifyHookDuplicate, "classifyHookDuplicate");
const numbers = scriptNumberTokens;
const factualLike = scriptSectionIsFactual;
function validateHookCandidate(hook, allowed, reviews, slot) {
  const allowedMap = new Map(allowed.map((c) => [c.claimId, c]));
  const ids = [...new Set(hook.supportingClaimIds)];
  const semanticClass = classifyHookSemantics(hook.text);
  if (slot === "directly_grounded_fact" && hook.supportingClaimIds.length !== 1)
    throw new Error(
      "directly_grounded_fact requires exactly one supporting claim ID",
    );
  for (const id of ids)
    if (!allowedMap.has(id))
      throw new Error(`unknown or excluded supporting claim: ${id}`);
  if (ids.length > 1)
    throw new Error("factual hook requires exactly one supporting claim ID");
  if (semanticClass === "factual_presupposition" && ids.length === 0)
    throw new Error(
      embeddedOutcome(hook.text)
        ? "embedded outcome without support"
        : "unsupported factual presupposition",
    );
  const relation = detectUnsupportedCrossClaimRelationship(
    hook.text,
    ids.map((id) => allowedMap.get(id)).filter(Boolean),
  );
  if (relation) throw new Error(relation);
  if (ids.length === 1) {
    const relationIssue = detectUnsupportedSingleClaimRelation(
      hook.text,
      allowedMap.get(ids[0]),
    );
    if (relationIssue) throw new Error(relationIssue);
  }
  const nums = numbers(hook.text);
  if (nums.length) {
    if (!ids.length)
      throw new Error("unsupported numeric statement without evidence");
    for (const value of nums)
      if (
        !ids.some((id) =>
          numbers(allowedMap.get(id).evidence.text).includes(value),
        )
      )
        throw new Error(`unsupported numeric value: ${value}`);
  }
  if (ids.length && hasUnsupportedTechnicalPercentageScope(hook.text, ids.map((id) => allowedMap.get(id).evidence.text)))
    throw new Error("unsupported numeric scope: cited percentage changes denominator or example scope");
  if (ids.length === 0) {
    if (
      semanticClass === "open_question" ||
      semanticClass === "open_hypothetical"
    ) {
      assertHookSemanticDisposition(
        semanticClass,
        ids.length,
        "eligible_rhetorical",
      );
      return "eligible_rhetorical";
    }
    if (semanticClass === "factual_assertion")
      throw new Error("factual segment without supporting claim");
    throw new Error("ambiguous hook factuality without support");
  }
  if (
    designIntentPattern.test(hook.text) &&
    !ids.some((id) =>
      designIntentPattern.test(allowedMap.get(id).evidence.text),
    )
  )
    throw new Error(`unsupported design intent in ${hook.id}`);
  const supported = ids.filter(
    (id) => reviews.get(`${hook.id}:${id}`)?.classification === "supported",
  );
  if (supported.length !== 1)
    throw new Error(
      `grounding review ${reviews.get(`${hook.id}:${ids[0]}`)?.classification ?? "missing"} for ${hook.id}`,
    );
  assertHookSemanticDisposition(semanticClass, ids.length, "eligible_factual");
  return "eligible_factual";
}
function assertHookClaimScope(hook, slot, authorizedClaimId) {
  if (slot !== "directly_grounded_fact") return;
  if (hook.supportingClaimIds.length !== 1)
    throw new HookEligibilityError(
      "factual claim-scoped hook requires exactly one supporting claim ID",
    );
  if (!authorizedClaimId || hook.supportingClaimIds[0] !== authorizedClaimId)
    throw new HookEligibilityError(
      `factual claim-scoped hook cited a claim other than the authorized target claim ID ${authorizedClaimId ?? "<missing>"}`,
    );
}
__name(validateHookCandidate, "validateHookCandidate");
function sectionList(draft) {
  return [draft.hook, ...draft.body, draft.closing].filter((s) =>
    s.text.trim(),
  );
}
__name(sectionList, "sectionList");
function boundedClaimOccurrenceDiagnostics(draft) {
  const allSections = sectionList(draft);
  const sections = allSections.slice(0, 10);
  const counts = new Map();
  let truncated = allSections.length > 10;
  for (const section of sections) {
    const claimIds = section.supportingClaimIds ?? [];
    if (claimIds.length > 8) truncated = true;
    for (const claimId of claimIds.slice(0, 8)) {
      const occurrence = counts.get(claimId) ?? { claimId, sectionIds: [], count: 0 };
      occurrence.count++;
      if (occurrence.sectionIds.length < 10)
        occurrence.sectionIds.push(String(section.id ?? "").slice(0, 100));
      counts.set(claimId, occurrence);
    }
  }
  if (counts.size > 20) truncated = true;
  return {
    claimOccurrences: [...counts.values()].slice(0, 20).map((item) => ({
      claimId: String(item.claimId).slice(0, 100),
      sectionIds: item.sectionIds,
      count: item.count,
    })),
    claimOccurrenceDiagnosticsTruncated: truncated,
  };
}
__name(boundedClaimOccurrenceDiagnostics, "boundedClaimOccurrenceDiagnostics");
function assemble(draft) {
  return [draft.hook.text, ...draft.body.map((s) => s.text), draft.closing.text]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}
function bindApplicationOwnedHook(generatedDraft, selectedHook) {
  return {
    ...generatedDraft,
    hook: {
      ...generatedDraft.hook,
      id: selectedHook.id,
      text: selectedHook.text,
      purpose: "hook",
      supportingClaimIds: [...selectedHook.supportingClaimIds],
    },
  };
}
__name(bindApplicationOwnedHook, "bindApplicationOwnedHook");
__name(assemble, "assemble");
function scriptSegmentCounts(draft, groundingPassed) {
  const factual = sectionList(draft).filter(
    (section) =>
      section.supportingClaimIds.length > 0 || factualLike(section.text),
  ).length;
  return {
    factualSegments: factual,
    supportedSegments: groundingPassed ? factual : 0,
    unsupportedSegments: groundingPassed ? 0 : factual,
  };
}
__name(scriptSegmentCounts, "scriptSegmentCounts");
function editorialAnchorTokens(text, context = "") {
  const excluded =
    /^(?:what|when|where|which|could|would|should|does|do|this|that|with|from|into|after|before|even|partially|only|still|code|qr|can|be|has|have|is|are|a|an|the|of|to|for|and|or|in|on|by|approx|approximately|about|around|roughly|nearly|almost|up|at|least|most|more|less|over|under|greater|fewer|restore|restores|restored|restoring|recover|recovers|recovered|recovering|repair|repairs|repaired|repairing|work|works|worked|working|scan|scans|scanned|scanning|decode|decodes|decoded|decoding|function|functions|use|uses|used|using|survive|survives|reliable|reliability|damaged|damage|missing|lost|remain|remains|stay|stays|continue|continues)$/u;
  const tokens = (String(text ?? "") + " " + String(context ?? ""))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/u)
    .filter(
      (token) =>
        token.length >= 3 && !/\d/u.test(token) && !excluded.test(token),
    );
  return [...new Set(tokens)].slice(0, 8);
}
__name(editorialAnchorTokens, "editorialAnchorTokens");
function stripExactHookEcho(text, hookText) {
  const value = String(text ?? "");
  const hook = String(hookText ?? "").trim();
  if (!value.trim() || !hook) return value;
  const tokens = hook.split(/\s+/u);
  let position = 0;
  for (const token of tokens) {
    while (position < value.length && /\s/u.test(value[position])) position++;
    if (value.slice(position, position + token.length) !== token) return value;
    position += token.length;
  }
  if (position < value.length && !/\s/u.test(value[position])) return value;
  return value.slice(position).trimStart();
}
__name(stripExactHookEcho, "stripExactHookEcho");
function editorialRelevanceIssue(
  text,
  hookText,
  strict = false,
  explicitAnchors = null,
) {
  const abstract =
    /\b(?:shift in perception|perception|ambiguity|identity|what remains|meaning|structure is no longer intact|philosophical|mystery)\b/i;
  if (abstract.test(text)) return "wrapper_abstract_filler";
  if (strict) {
    const anchors = explicitAnchors ?? editorialAnchorTokens(hookText);
    const words = editorialAnchorTokens(text);
    if (
      anchors.length &&
      words.length &&
      !anchors.some((anchor) => words.includes(anchor)) &&
      words.length >= 5
    )
      return "wrapper_low_relevance";
  }
  return null;
}
__name(editorialRelevanceIssue, "editorialRelevanceIssue");
function genericEditorialFragment(text) {
  return /^(?:how does that happen|what remains|here(?:\s+is|'s)\s+the\s+interesting\s+part|keep that question in mind|let(?:'s|\s+us)\s+look closer|lets look closer|think about that|take a closer look|notice this detail)(?:[.!?])?$/iu.test(
    text.trim(),
  );
}
__name(genericEditorialFragment, "genericEditorialFragment");
function editorialRedundancyDetected(texts) {
  for (let i = 0; i < texts.length; i++)
    for (let j = i + 1; j < texts.length; j++) {
      const left = texts[i].trim(),
        right = texts[j].trim();
      if (
        left.toLowerCase() === right.toLowerCase() ||
        hookTokenSimilarity(left, right) >= 0.8
      )
        return true;
      const a = new Set(
          left
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s]/gu, " ")
            .split(/\s+/u)
            .filter(Boolean),
        ),
        b = new Set(
          right
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s]/gu, " ")
            .split(/\s+/u)
            .filter(Boolean),
        );
      const overlap =
        [...a].filter((token) => b.has(token)).length /
        Math.max(1, Math.min(a.size, b.size));
      if (overlap >= 0.65) return true;
    }
  return false;
}
__name(editorialRedundancyDetected, "editorialRedundancyDetected");
function assertUniqueScriptSectionIds(draft) {
  const sections = [draft.hook, ...draft.body, draft.closing].filter(
    (section) => section.text.trim(),
  );
  const ids = sections.map((section) => section.id);
  if (new Set(ids).size !== ids.length)
    throw new Error("INTERNAL_DUPLICATE_SCRIPT_SECTION_ID");
}
__name(assertUniqueScriptSectionIds, "assertUniqueScriptSectionIds");
function appendDurationEditorialSections(
  source,
  additions,
  explicitAnchors = null,
) {
  const existing = [source.hook, ...source.body, source.closing].filter(
    (section) => section.text.trim(),
  );
  const existingEditorial = existing.filter(
    (section) =>
      section.supportingClaimIds.length === 0 && section.id !== "section-hook",
  );
  const seenIds = new Set(existing.map((section) => section.id));
  const seenTexts = existingEditorial.map((section) => section.text);
  const accepted = [];
  let extensionIndex = 1;
  for (const section of additions.filter(
    (item) =>
      item.id !== "section-hook" &&
      item.purpose !== "validated factual nucleus" &&
      item.text.trim(),
  )) {
    const text = ensureEditorialSentenceBoundary(section.text);
    const deterministicProvenance =
      section.source === "application_owned_deterministic_editorial";
    const relevanceIssue = deterministicProvenance
      ? null
      : editorialRelevanceIssue(text, source.hook.text, true, explicitAnchors);
    if (relevanceIssue) throw new Error(relevanceIssue);
    if (genericEditorialFragment(text))
      throw new Error("editorial_extension_generic");
    if (wordCount(text) < 5) throw new Error("editorial_extension_too_short");
    if (editorialRedundancyDetected([...seenTexts, text]))
      throw new Error("editorial_extension_duplicate");
    let id;
    do {
      id = "section-editorial-extension-" + extensionIndex++;
    } while (seenIds.has(id));
    seenIds.add(id);
    seenTexts.push(text);
    accepted.push({
      id,
      text,
      purpose: section.purpose,
      supportingClaimIds: [],
    });
  }
  return {
    hook: source.hook,
    body: [...source.body, ...accepted],
    closing: source.closing,
  };
}
__name(appendDurationEditorialSections, "appendDurationEditorialSections");
function buildDeterministicEditorialExtensions({
  safeAnchors = [],
  existingEditorialTexts = [],
  durationDeficitSeconds = 0,
  maxWords = 20,
  discourseReference = null,
}) {
  const anchors = [
    ...new Set(
      (safeAnchors ?? []).map((value) => String(value).trim()).filter(Boolean),
    ),
  ];
  if (durationDeficitSeconds <= 0) return [];
  const boundedMax = Math.max(5, Number(maxWords) || 24);
  const desiredWords = Math.max(
    5,
    Math.min(boundedMax, Math.ceil(Number(durationDeficitSeconds) * 2.5)),
  );
  const neutralAnchorVocabulary = new Set([
    "codeword",
    "codewords",
    "data",
    "piece",
    "pieces",
    "gap",
    "gaps",
    "block",
    "blocks",
    "symbol",
    "symbols",
    "byte",
    "bytes",
    "bit",
    "bits",
    "module",
    "modules",
    "error",
    "errors",
    "reed",
    "solomon",
  ]);
  const noun = anchors
    .map((value) => value.toLowerCase())
    .find((value) => neutralAnchorVocabulary.has(value));
  const reference =
    discourseReference ?? (noun ? `that detail about ${noun}` : "that detail");
  const templates = [
    {
      role: "attention_frame",
      text: `Keep ${reference} in mind for what follows.`,
    },
    {
      role: "transition_frame",
      text: `Keep ${reference} in focus as the next part begins.`,
    },
    {
      role: "payoff_setup",
      text: `Keep ${reference} in view as the explanation moves toward its answer.`,
    },
    {
      role: "transition_frame",
      text: `Hold ${reference} in mind while the next part of the explanation comes into focus.`,
    },
    {
      role: "payoff_setup",
      text: `Stay with ${reference} for a moment as the explanation sets up the conclusion.`,
    },
  ];
  const seen = (existingEditorialTexts ?? []).map((text) =>
    String(text).trim().toLowerCase(),
  );
  const choices = [];
  for (let index = 0; index < templates.length; index++) {
    const template = templates[index],
      text = template.text;
    const count = wordCount(text);
    if (count < 5 || count > boundedMax) continue;
    if (
      seen.includes(text.toLowerCase()) ||
      editorialRedundancyDetected([...(existingEditorialTexts ?? []), text])
    )
      continue;
    choices.push({ index, text, count, purpose: template.role });
  }
  choices.sort(
    (left, right) =>
      Math.abs(left.count - desiredWords) -
        Math.abs(right.count - desiredWords) || left.index - right.index,
  );
  const choice = choices[0];
  return choice
    ? [
        {
          id: `deterministic-editorial-${choice.index + 1}`,
          text: choice.text,
          purpose: choice.purpose,
          supportingClaimIds: [],
          source: "application_owned_deterministic_editorial",
        },
      ]
    : [];
}
__name(
  buildDeterministicEditorialExtensions,
  "buildDeterministicEditorialExtensions",
);
function applyDeterministicEditorialDurationRepair({
  draft,
  safeEditorialAnchors,
  existingEditorialTexts = [],
  durationBefore,
  config = SCRIPT_GENERATION_CONFIG,
  discourseReference = null,
}) {
  let currentDraft = draft;
  let measuredDuration = calculateScriptQuality(
    assemble(draft),
  ).estimatedDurationSeconds;
  let currentDuration = Number(durationBefore ?? measuredDuration);
  let deficit = Math.max(
    0,
    config.minimumShortDurationSeconds - currentDuration,
  );
  const result = {
    draft: currentDraft,
    attempted: false,
    accepted: 0,
    role: null,
    text: [],
    durationBefore: currentDuration,
    durationAfter: currentDuration,
    remainingDeficit: deficit,
    rejectionReason: null,
    rawValidationError: null,
    diagnostics: [],
  };
  if (
    !deficit ||
    deficit > config.maxDeterministicEditorialRepairDeficitSeconds
  )
    return result;
  result.attempted = true;
  for (let attempt = 0; attempt < 3 && deficit > 0; attempt++) {
    const additions = buildDeterministicEditorialExtensions({
      safeAnchors: safeEditorialAnchors,
      existingEditorialTexts: [...existingEditorialTexts, ...result.text],
      durationDeficitSeconds: deficit,
      maxWords: 24,
      discourseReference,
    });
    if (!additions.length) {
      result.rejectionReason = "no_safe_extension";
      break;
    }
    try {
      const next = appendDurationEditorialSections(
        currentDraft,
        additions,
        safeEditorialAnchors,
      );
      const nextDuration = calculateScriptQuality(
        assemble(next),
      ).estimatedDurationSeconds;
      if (
        nextDuration <= measuredDuration ||
        assemble(next) === assemble(currentDraft)
      ) {
        result.rejectionReason = "no_material_change";
        result.diagnostics.push({
          attempt: attempt + 1,
          status: "rejected",
          reason: result.rejectionReason,
          text: additions[0]?.text ?? "",
        });
        break;
      }
      currentDraft = next;
      result.draft = next;
      result.accepted++;
      result.role = additions[0].purpose;
      result.text.push(...additions.map((item) => item.text));
      deficit = Math.max(0, config.minimumShortDurationSeconds - nextDuration);
      currentDuration = nextDuration;
      measuredDuration = nextDuration;
      result.durationAfter = nextDuration;
      result.remainingDeficit = deficit;
      result.diagnostics.push({
        attempt: attempt + 1,
        status: "accepted",
        role: additions[0].purpose,
        text: additions[0].text,
        durationBefore:
          result.diagnostics.at(-1)?.durationAfter ?? result.durationBefore,
        durationAfter: nextDuration,
        remainingDeficit: deficit,
      });
    } catch (error) {
      result.rawValidationError =
        error instanceof Error ? error.message : String(error);
      result.rejectionReason = "repair_validation_rejected";
      result.diagnostics.push({
        attempt: attempt + 1,
        status: "rejected",
        reason: result.rejectionReason,
        rawValidationError: result.rawValidationError,
        text: additions[0]?.text ?? "",
      });
      break;
    }
  }
  return result;
}
__name(
  applyDeterministicEditorialDurationRepair,
  "applyDeterministicEditorialDurationRepair",
);
function serializeRestatementAttemptDiagnostic(item, candidate) {
  return {
    role: item.role,
    attempt: item.attempt,
    text: item.text,
    atomicGrounding: item.atomicGrounding ?? "not_checked",
    lockedSimilarity:
      item.lockedSimilarity ??
      hookTokenSimilarity(item.text, candidate.lockedFact?.text ?? ""),
    previousSimilarity: item.previousSimilarity ?? null,
    progression: item.progression ?? false,
    redundancyResult:
      item.redundancyResult ??
      (item.rejectionReason === "restatement_excluded"
        ? "rejected_exclusion"
        : "not_checked"),
    accepted: item.accepted === true,
    rejectionReason: item.rejectionReason ?? null,
  };
}
__name(
  serializeRestatementAttemptDiagnostic,
  "serializeRestatementAttemptDiagnostic",
);
function applicationOwnedSectionIds(draft) {
  const canonicalSection = __name((section, id) => {
    const supportingClaimIds = [...(section.supportingClaimIds ?? [])];
    const rawText = String(section.text ?? "");
    return {
      id,
      text:
        id !== "section-hook" && supportingClaimIds.length === 0
          ? ensureEditorialSentenceBoundary(rawText)
          : rawText,
      purpose: String(section.purpose ?? "editorial"),
      supportingClaimIds,
    };
  }, "canonicalSection");
  const result = {
    hook: canonicalSection(draft.hook, "section-hook"),
    body: draft.body.map((section, index) =>
      canonicalSection(
        section,
        section.id === "section-fact" ||
          section.id.startsWith("section-editorial-")
          ? section.id
          : "section-body-" + (index + 1),
      ),
    ),
    closing: canonicalSection(draft.closing, "section-closing"),
  };
  assertUniqueScriptSectionIds(result);
  return result;
}
__name(applicationOwnedSectionIds, "applicationOwnedSectionIds");
function lockedFactForClaim(claim, hook, reviewResult) {
  if (reviewResult.classification !== "supported") return null;
  const text =
    hook.supportingClaimIds.length === 1 ? hook.text : claim.evidence.text;
  return {
    text,
    generationClaimId: claim.claimId,
    normalizedText: text.toLowerCase().replace(/\s+/gu, " ").trim(),
    evidenceFingerprint: claim.evidence.text
      .toLowerCase()
      .replace(/\s+/gu, " ")
      .trim(),
    atomicValidationPassed: true,
    review: reviewResult,
  };
}
__name(lockedFactForClaim, "lockedFactForClaim");
function editorialCompositionTexts(composition) {
  return [composition?.transition, composition?.closing]
    .map((value) => String(value ?? "").trim())
    .filter(Boolean);
}
__name(editorialCompositionTexts, "editorialCompositionTexts");
function ensureEditorialSentenceBoundary(text) {
  const value = String(text ?? "").trim();
  if (!value) return "";
  const suffixMatch = value.match(/[\u0022\u201d\u2019\u00bb\)\]]+$/u);
  const suffix = suffixMatch ? suffixMatch[0] : "";
  const core = suffix ? value.slice(0, -suffix.length) : value;
  if (/[.!?]$/u.test(core)) return core + suffix;
  return core + "." + suffix;
}
__name(ensureEditorialSentenceBoundary, "ensureEditorialSentenceBoundary");
function assembleLockedFactCandidate(hook, claim, lockedFact, composition) {
  const rawParts = [
    ...(composition.transition
      ? [
          {
            text: composition.transition,
            purpose: "transition",
            editorial: true,
          },
        ]
      : []),
    ...(composition.body ?? []),
    ...(composition.closing
      ? [{ text: composition.closing, purpose: "closing", editorial: true }]
      : []),
  ];
  const cleaned = rawParts
    .map((section) => ({
      text: (section.editorial
        ? ensureEditorialSentenceBoundary
        : (value) => String(value ?? "").trim())(
        String(section.text ?? "").replace(/\{\{FACT_1\}\}/g, " "),
      ),
      purpose: String(section.purpose ?? "editorial"),
    }))
    .filter((section) => section.text.length > 0);
  if (
    editorialRedundancyDetected([
      hook.text,
      ...cleaned.map((section) => section.text),
    ])
  )
    throw new Error("wrapper_duplicate_hook");
  for (const section of cleaned) {
    if (genericEditorialFragment(section.text))
      throw new Error("wrapper_generic_filler");
    if (section.text.trim() === hook.text.trim())
      throw new Error("wrapper_duplicate_hook");
    if (
      factualLike(section.text) ||
      /\b(?:remain|remains|stay|stays|continue|continues|hold|holds|can|could|will|does|do)\b[^.!?]{0,80}\b(?:accessible|available|readable|meaning|function(?:s|ing)?|works?|scans?|decodes?|recovers?|retains?)\b/i.test(
        section.text,
      )
    )
      throw new Error("wrapper_factual_claim");
    if (designIntentPattern.test(section.text))
      throw new Error("wrapper_design_intent");
    if (
      discourseRelationshipPattern.test(section.text) ||
      /\b(?:because|comes from|based on|uses?\s+(?:a|an)\s+(?:method|system|code)|works?\s+like)\b/i.test(
        section.text,
      )
    )
      throw new Error("wrapper_relationship");
    if (/\b\d+(?:\.\d+)?%?\b/.test(section.text))
      throw new Error("wrapper_number");
    const relevanceIssue = editorialRelevanceIssue(section.text, hook.text);
    if (relevanceIssue) throw new Error(relevanceIssue);
  }
  const sections = [];
  sections.push({
    id: "section-hook",
    text: hook.text,
    purpose: hook.purpose,
    supportingClaimIds: [...hook.supportingClaimIds],
  });
  if (hook.supportingClaimIds.length === 0)
    sections.push({
      id: "section-fact",
      text: lockedFact.text,
      purpose: "validated factual nucleus",
      supportingClaimIds: [lockedFact.generationClaimId],
    });
  for (let i = 0; i < cleaned.length; i++)
    sections.push({
      id: `section-editorial-${i + 1}`,
      text: cleaned[i].text,
      purpose: cleaned[i].purpose,
      supportingClaimIds: [],
    });
  if (!sections.slice(1).length)
    sections.push({
      id: "section-editorial-1",
      text: "",
      purpose: "editorial wrapper",
      supportingClaimIds: [],
    });
  const body = sections.slice(1, -1);
  const closing = sections[sections.length - 1];
  return {
    hook: sections[0],
    body: body.length ? body : [closing],
    closing: body.length
      ? closing
      : {
          id: "section-closing",
          text: "",
          purpose: "editorial closing",
          supportingClaimIds: [],
        },
  };
}
__name(assembleLockedFactCandidate, "assembleLockedFactCandidate");
function assertCanonicalScriptOutputSections(output) {
  const expected = ["id", "purpose", "supportingClaimIds", "text"];
  const drafts = [
    output?.content,
    ...(output?.optimization?.scriptCandidates ?? []).map(
      (candidate) => candidate.content,
    ),
  ].filter(Boolean);
  for (const draft of drafts) {
    for (const section of [draft.hook, ...(draft.body ?? []), draft.closing]) {
      if (!section) continue;
      const keys = Object.keys(section).sort();
      if (
        keys.length !== expected.length ||
        keys.some((key, index) => key !== expected[index])
      )
        throw new Error("INTERNAL_NON_CANONICAL_SCRIPT_SECTION");
      if (
        section.id !== "section-hook" &&
        section.supportingClaimIds.length === 0 &&
        section.text.trim() &&
        ensureEditorialSentenceBoundary(section.text.trim()) !==
          section.text.trim()
      )
        throw new Error("INTERNAL_EDITORIAL_SECTION_BOUNDARY");
    }
  }
}
__name(
  assertCanonicalScriptOutputSections,
  "assertCanonicalScriptOutputSections",
);
function persistValidatedScriptOutput(db, jobId, stageId, output) {
  assertCanonicalScriptOutputSections(output);
  const parsed = ScriptGenerationOutputV2Schema.parse(output);
  assertScriptGenerationOutput(db, jobId, JSON.stringify(parsed), stageId);
  saveRunningStageOutput(db, jobId, "script_generation", parsed);
  return parsed;
}
__name(persistValidatedScriptOutput, "persistValidatedScriptOutput");
const discourseReferencePattern =
  /\b(?:this method|this system|this process|this technique|this technology|this mechanism|this error correction|the same method|the same principle|similar method|similar principle|similarly|likewise|in the same way|that is why|because of this)\b/i;
const discourseRelationshipPattern =
  /\b(?:similar|similarly|same|like|alike|based on|works? like|uses?|used|relies on|powered by|implements?|causes?|because|therefore|designed|built|created|intended|purpose|principle|mathemat(?:ic|ical)|ensure|integrity)\b/i;
function deterministicHookPenalty(text) {
  const normalized = text
    .toLowerCase()
    .replace(/[.!?,']/gu, "")
    .trim();
  const penalties = [];
  if (
    /^(did you know|you might think|have you ever wondered|in this video|today were going to|today we are going to|youve probably seen|you have probably seen|chances are youve seen)\b/u.test(
      normalized,
    )
  )
    penalties.push("generic_creator_opener");
  if (wordCount(text) > 18) penalties.push("excessive_length");
  return penalties;
}
__name(deterministicHookPenalty, "deterministicHookPenalty");
function calculateHookScore(text) {
  const penalties = deterministicHookPenalty(text);
  const count = wordCount(text);
  const question = /\?\s*$/.test(text.trim());
  const dimensions = {
    immediate_attention: question ? 7 : 6,
    curiosity_gap: question ? 8 : 5,
    clarity: count <= 18 ? 8 : 7,
    payoff_alignment: question ? 7 : 6,
    spoken_naturalness: 7,
    brevity_efficiency: count <= 14 ? 9 : count <= 22 ? 8 : 6,
  };
  const base =
    (dimensions.immediate_attention * 25 +
      dimensions.curiosity_gap * 20 +
      dimensions.clarity * 20 +
      dimensions.payoff_alignment * 15 +
      dimensions.spoken_naturalness * 10 +
      dimensions.brevity_efficiency * 10) /
    10;
  return { dimensions, penalties, finalScore: base - penalties.length * 8 };
}
__name(calculateHookScore, "calculateHookScore");
function calculateScriptQuality(text) {
  const sentences = text
    .split(/[.!?]+/u)
    .map((v) => v.trim())
    .filter(Boolean);
  const avg = sentences.length
    ? wordCount(text) / sentences.length
    : wordCount(text);
  const penalties = [];
  if (avg > 24) penalties.push("excessive_sentence_length");
  if (/\b(in this video|lets dive in|today were going to)\b/i.test(text))
    penalties.push("unnecessary_meta_language");
  const tokenSet = __name(
    (value) =>
      new Set(
        value
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]/gu, " ")
          .split(/\s+/u)
          .filter(Boolean),
      ),
    "tokenSet",
  );
  let redundant = false;
  for (let i = 0; i < sentences.length && !redundant; i++)
    for (let j = i + 1; j < sentences.length; j++) {
      const a = tokenSet(sentences[i]);
      const b = tokenSet(sentences[j]);
      const overlap =
        [...a].filter((token) => b.has(token)).length /
        Math.max(1, Math.min(a.size, b.size));
      if (overlap >= 0.65) {
        redundant = true;
        break;
      }
    }
  if (redundant) penalties.push("redundant_restatement");
  const dimensions = {
    retention_progression: 6,
    information_density: 6,
    clarity: avg <= 18 ? 8 : 5,
    pacing: avg <= 18 ? 8 : 5,
    payoff_strength: 6,
    spoken_naturalness: 6,
  };
  const weighted =
    (dimensions.retention_progression * 25 +
      dimensions.information_density * 20 +
      dimensions.clarity * 15 +
      dimensions.pacing * 15 +
      dimensions.payoff_strength * 15 +
      dimensions.spoken_naturalness * 10) /
    10;
  return {
    dimensions,
    penalties,
    finalScore: weighted - penalties.length * 8,
    estimatedDurationSeconds: estimateShortDurationSeconds(wordCount(text)),
  };
}
__name(calculateScriptQuality, "calculateScriptQuality");
function editorialFailureReasons(hookScore, quality, draft, mode = null, durationPolicy = getScriptDurationPolicy("short")) {
  const reasons = [];
  if (hookScore.finalScore < SCRIPT_GENERATION_CONFIG.minimumHookEditorialScore)
    reasons.push("editorial_hook_score_failure");
  if (quality.finalScore < SCRIPT_GENERATION_CONFIG.minimumScriptQualityScore)
    reasons.push("editorial_script_score_failure");
  const finalScore = (hookScore.finalScore + quality.finalScore) / 2;
  if (finalScore < SCRIPT_GENERATION_CONFIG.minimumFinalEditorialScore)
    reasons.push("editorial_final_score_failure");
  const duration = estimateShortDurationSeconds(wordCount(assemble(draft)));
  if (
    duration < durationPolicy.minimumSeconds ||
    duration > durationPolicy.maximumSeconds
  )
    reasons.push("editorial_duration_failure");
  if (
    quality.penalties.includes("redundant_restatement") ||
    editorialRedundancyDetected(
      sectionList(draft)
        .filter(
          (section) =>
            section.supportingClaimIds.length === 0 &&
            section.id !== "section-hook",
        )
        .map((section) => section.text),
    )
  )
    reasons.push("editorial_redundancy_failure");
  const tail = sectionList(draft)
    .slice(1)
    .filter((section) => section.text.trim());
  const expansionFactualPayoffSatisfied =
    mode === "validated_claim_expansion" &&
    tail.some(
      (section) =>
        section.text.trim().length > 0 && section.supportingClaimIds.length > 0,
    );
  const earlierClaimIds = new Set(
    sectionList(draft)
      .slice(0, -1)
      .flatMap((section) => section.supportingClaimIds ?? []),
  );
  const closing = draft.closing;
  const distinctGroundedClosingPayoff = Boolean(
    closing?.text?.trim() &&
      /^(?:payoff|takeaway|conclusion)$/iu.test(
        String(closing.purpose ?? "").trim(),
      ) &&
      (closing.supportingClaimIds ?? []).some(
        (claimId) => !earlierClaimIds.has(claimId),
      ),
  );
  const hasPayoff =
    mode === "validated_claim_expansion"
      ? expansionFactualPayoffSatisfied
      : distinctGroundedClosingPayoff ||
        tail.some(
          (section) =>
            section.text.trim().length > 0 &&
            !/^keep that question in mind\.?$/i.test(section.text.trim()) &&
            (section.supportingClaimIds.length === 0 ||
              section.purpose === "validated factual restatement"),
        );
  if (!hasPayoff) reasons.push("editorial_payoff_failure");
  if (mode === "validated_claim_expansion") {
    const attentionPatterns = [
      /\b(?:hold|keep|stay)\b[^.!?]{0,80}\b(?:in mind|in focus|with)\b/i,
      /\b(?:next part|what follows|question lingers|anticipation|setup unfolds)\b/i,
    ];
    const attentionFrameCount = sectionList(draft).filter(
      (section) =>
        section.supportingClaimIds.length === 0 &&
        attentionPatterns.some((pattern) => pattern.test(section.text)),
    ).length;
    if (attentionFrameCount > 1)
      reasons.push("editorial_attention_filler_failure");
  }
  return [...new Set(reasons)];
}
__name(editorialFailureReasons, "editorialFailureReasons");
function validateScriptDraft(
  draft,
  allowed,
  reviews,
  enforceFinalLength = true,
) {
  const allowedMap = new Map(allowed.map((c) => [c.claimId, c]));
  const used = new Set();
  const normalizedSections = new Map();
  for (const section of sectionList(draft)) {
    const ids = [...new Set(section.supportingClaimIds)];
    for (const id of ids) {
      if (!allowedMap.has(id))
        throw new Error(`unknown or excluded supporting claim: ${id}`);
      used.add(id);
    }
    const relationshipIssue = detectUnsupportedCrossClaimRelationship(
      section.text,
      ids.map((id) => allowedMap.get(id)).filter(Boolean),
    );
    if (relationshipIssue) throw new Error(`${relationshipIssue} in section ${section.id}`);
    if (ids.length === 1) {
      const relationIssue = detectUnsupportedSingleClaimRelation(
        section.text,
        allowedMap.get(ids[0]),
      );
      if (relationIssue) throw new Error(`${relationIssue} in section ${section.id}`);
    }
    const nums = numbers(section.text);
    if (nums.length) {
      if (!ids.length)
        throw new Error("unsupported numeric statement without evidence");
      for (const n of nums) {
        if (
          !ids.some((id) =>
            numbers(allowedMap.get(id).evidence.text).includes(n),
          )
        )
          throw new Error(`unsupported numeric value: ${n}`);
      }
    }
    if (ids.length && hasUnsupportedTechnicalPercentageScope(section.text, ids.map((id) => allowedMap.get(id).evidence.text)))
      throw new Error("unsupported numeric scope: cited percentage changes denominator or example scope");
    if (!ids.length && factualLike(section.text))
      throw new Error("factual segment without supporting claim");
    if (
      ids.length &&
      designIntentPattern.test(section.text) &&
      !ids.some((id) =>
        designIntentPattern.test(allowedMap.get(id).evidence.text),
      )
    )
      throw new Error(`unsupported design intent in ${section.id}`);
    if (ids.length) {
      const supported = ids.filter(
        (id) =>
          reviews.get(`${section.id}:${id}`)?.classification === "supported",
      );
      if (supported.length !== 1)
        throw new Error(
          supported.length > 1
            ? `factual segment requires cross-claim synthesis: ${section.id}`
            : `grounding review ${reviews.get(`${section.id}:${ids[0]}`)?.classification ?? "missing"} for ${section.id}`,
        );
      normalizedSections.set(section.id, supported);
    }
  }
  const narration = assemble(draft);
  const count = wordCount(narration);
  if (
    count > SCRIPT_GENERATION_CONFIG.maxShortWords ||
    (enforceFinalLength && count < SCRIPT_GENERATION_CONFIG.minShortWords)
  )
    throw new Error(`script word count ${count} is outside configured bounds`);
  const normalized = {
    ...draft,
    hook: {
      ...draft.hook,
      supportingClaimIds: normalizedSections.get(draft.hook.id) ?? [],
    },
    body: draft.body.map((section) => ({
      ...section,
      supportingClaimIds: normalizedSections.get(section.id) ?? [],
    })),
    closing: {
      ...draft.closing,
      supportingClaimIds: normalizedSections.get(draft.closing.id) ?? [],
    },
  };
  return {
    narration: assemble(normalized),
    count,
    usedClaimIds: [
      ...new Set(
        sectionList(normalized).flatMap(
          (section) => section.supportingClaimIds,
        ),
      ),
    ].sort(),
    draft: normalized,
  };
}
__name(validateScriptDraft, "validateScriptDraft");
async function validateScriptDiscourse(draft, allowed, review) {
  const allowedMap = new Map(allowed.map((claim) => [claim.claimId, claim]));
  const priorFactual = [];
  for (const section of sectionList(draft)) {
    const claimIds = [...new Set(section.supportingClaimIds)];
    if (!claimIds.length) continue;
    if (discourseReferencePattern.test(section.text)) {
      const previous = priorFactual.at(-1);
      if (!previous)
        throw new Error(`unresolved discourse reference in ${section.id}`);
      const currentSet = new Set(claimIds);
      const previousSet = new Set(previous.claimIds);
      const differs =
        [...currentSet].some((id) => !previousSet.has(id)) ||
        [...previousSet].some((id) => !currentSet.has(id));
      if (differs && discourseRelationshipPattern.test(section.text))
        throw new Error(
          `unsupported cross-segment discourse relationship in ${section.id}`,
        );
      const contextualized = `PREVIOUS FACTUAL SEGMENT:
${previous.text}

CURRENT FACTUAL SEGMENT:
${section.text}

Evaluate the current segment after resolving its reference to the previous segment.`;
      const result = await review(
        contextualized,
        [allowedMap.get(claimIds[0])].filter(Boolean),
      );
      if (result.classification !== "supported")
        throw new Error(
          `discourse grounding review ${result.classification} for ${section.id}`,
        );
    }
    priorFactual.push({ text: section.text, claimIds });
  }
}
__name(validateScriptDiscourse, "validateScriptDiscourse");
function selectValidatedExpansionClaims(allowed, hookText, feedback = "") {
  const claims = [...(allowed ?? [])]
    .filter((claim) => claim && claim.claimId)
    .map((claim) => ({
      ...claim,
      __role: (() => {
        const text = String(
          claim.claim ?? claim.text ?? claim.evidence?.text ?? "",
        ).toLowerCase();
        if (/reed[ -]?solomon|original data|code added/.test(text))
          return "mechanism";
        if (/(?:\d+(?:\.\d+)?\s*%|percent|level\\s+[lmqh])/.test(text))
          return "bounded_level_evidence";
        if (
          /restore|restored|error correction capability|dirty|damaged/.test(
            text,
          )
        )
          return "restoration_capability";
        if (/tradeoff|raising this level|size/.test(text)) return "tradeoff";
        return "other";
      })(),
    }))
    .sort(
      (a, b) =>
        (b.importance ?? 0) - (a.importance ?? 0) ||
        a.claimId.localeCompare(b.claimId),
    );
  const byRole = new Map();
  for (const claim of claims)
    if (!byRole.has(claim.__role)) byRole.set(claim.__role, claim);
  const requested =
    /mechanism|reed[ -]?solomon|bounded|correction[- ]level|percentage|percent/i.test(
      String(feedback),
    );
  const selected = [];
  for (const role of requested
    ? ["restoration_capability", "mechanism", "bounded_level_evidence"]
    : [
        "restoration_capability",
        "mechanism",
        "bounded_level_evidence",
        "tradeoff",
        "other",
      ]) {
    const claim = byRole.get(role);
    if (
      claim &&
      !selected.some((item) => item.claimId === claim.claimId) &&
      !selected.some(
        (item) =>
          item.groupId && claim.groupId && item.groupId === claim.groupId,
      )
    )
      selected.push(claim);
    if (selected.length >= 3) break;
  }
  for (const claim of claims) {
    if (selected.length >= 3) break;
    if (
      selected.some((item) => item.claimId === claim.claimId) ||
      selected.some(
        (item) =>
          item.groupId && claim.groupId && item.groupId === claim.groupId,
      )
    )
      continue;
    selected.push(claim);
  }
  return selected.map(({ __role, ...claim }) => claim);
}
__name(selectValidatedExpansionClaims, "selectValidatedExpansionClaims");
function buildFrozenExpansionClaimIds(requiredIds = [], optionalIds = []) {
  return [...new Set([...(requiredIds ?? []), ...(optionalIds ?? [])])];
}
function resolveReworkTargets(sections = [], approvalNotes = [], claims = []) {
  const normalize = (text) =>
    String(text ?? "")
      .toLowerCase()
      .replace(/\s+/gu, " ")
      .trim();
  const notes = (approvalNotes ?? []).filter(Boolean);
  const quotedEditorialTexts = [
    ...new Set(
      notes.flatMap((note) =>
        [...String(note).matchAll(/["?]([^"?]{3,240})["?]/gu)]
          .map((match) => match[1].trim())
          .filter(Boolean),
      ),
    ),
  ];
  const targets = [];
  for (const section of sections ?? []) {
    const claimId = section.supportingClaimIds?.[0];
    if (!claimId) continue;
    const normalized = normalize(section.text);
    const exact = quotedEditorialTexts.find(
      (quoted) => normalize(quoted) === normalized,
    );
    if (exact) {
      targets.push({
        claimId,
        targetSource: "inherited_prior_rejection",
        targetSourceApprovalId: null,
        targetSourceAttempt: null,
        targetReason: "quoted_prior_rejection",
        quotedText: exact,
      });
      continue;
    }
    const tradeoffReference = notes.some((note) =>
      /final\s+tradeoff\s+sentence|tradeoff\s+sentence/i.test(String(note)),
    );
    const claim = claims.find((item) => item.claimId === claimId);
    const claimText = String(
      claim?.evidence?.text ?? claim?.claim ?? claim?.text ?? "",
    );
    if (
      tradeoffReference &&
      /tradeoff|raising this level|increases? the amount|size/i.test(claimText)
    ) {
      targets.push({
        claimId,
        targetSource: "current_structural_reference",
        targetSourceApprovalId: null,
        targetSourceAttempt: null,
        targetReason: "final_tradeoff_sentence",
        quotedText: null,
      });
    }
  }
  return {
    quotedEditorialTexts,
    targetClaimIds: [...new Set(targets.map((item) => item.claimId))],
    targetProvenance: targets,
  };
}
function deriveScriptReworkMode(previousCandidate, approvalNote) {
  if (previousCandidate?.generationMode === "validated_claim_expansion")
    return "validated_claim_expansion";
  return /\b(?:additional|complementary|validated claim|substantive information|factual expansion)\b/i.test(
    approvalNote ?? "",
  )
    ? "validated_claim_expansion"
    : "editorial_script_rework";
}
function validatePreviousExpansionLineage(candidate, allowed) {
  const required = [...(candidate?.requiredExpansionClaimIds ?? [])];
  const optional = [...(candidate?.acceptedOptionalExpansionClaimIds ?? [])];
  const generated = [...(candidate?.generationClaimIds ?? [])];
  const expected = [...new Set([...required, ...optional])];
  const sections = [
    ...(candidate?.content?.body ?? []),
    candidate?.content?.closing,
  ].filter(Boolean);
  const used = [
    ...new Set(sections.flatMap((section) => section.supportingClaimIds ?? [])),
  ];
  const same = (a, b) =>
    [...new Set(a)].sort().join(",") === [...new Set(b)].sort().join(",");
  if (
    !required.length ||
    !same(generated, expected) ||
    !same(used, expected) ||
    expected.some(
      (id) => !(allowed ?? []).some((claim) => claim.claimId === id),
    )
  )
    throw new Error("previous script lineage claim binding is invalid");
  return {
    required,
    optional,
    generationClaimIds: expected,
    usedClaimIds: used,
  };
}
function boundValidation(db, jobId, scriptStageId) {
  const script = db
    .prepare(
      "SELECT rowid,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation' AND status='running'",
    )
    .get(scriptStageId, jobId);
  if (!script) throw new Error("Script generation stage state changed");
  const parentBinding = parseStageParentBinding(script.input_json);
  const explicit = parentBinding?.parentResearchValidationStageRunId;
  if (explicit) {
    const row = db
      .prepare(
        "SELECT id,output_json,rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'",
      )
      .get(explicit, jobId);
    if (!row || row.rowid >= script.rowid)
      throw new Error("Bound research validation stage run is invalid");
    if (parentBinding?.parentResearchValidationOutputSha256) {
      const actualHash = createHash("sha256").update(row.output_json ?? "", "utf8").digest("hex");
      if (actualHash !== parentBinding.parentResearchValidationOutputSha256)
        throw new Error("Bound research validation output hash is invalid");
    }
    const validation = assertResearchValidationOutput(
      db,
      jobId,
      row.output_json,
      row.id,
    );
    return {
      row,
      validation,
      editorialFeedback: null,
      previousScriptOutput: null,
      previousScriptGenerationStageRunId: null,
      reworkMode: null,
      reworkQuotedEditorialTexts: [],
      reworkExcludedEditorialTexts: [],
    };
  }
  const previousScript = db
    .prepare(
      "SELECT id,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1",
    )
    .get(jobId, script.rowid);
  if (previousScript) {
    const prior = assertScriptGenerationOutput(
      db,
      jobId,
      previousScript.output_json,
      previousScript.id,
    );
    const row2 = db
      .prepare(
        "SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'",
      )
      .get(prior.bindings.researchValidationStageRunId, jobId);
    if (!row2)
      throw new Error("Original research validation stage run is missing");
    const validation2 = assertResearchValidationOutput(
      db,
      jobId,
      row2.output_json,
      row2.id,
    );
    const approvalRows = db
      .prepare(
        "SELECT a.id,note,s.rowid AS stage_rowid FROM approvals a JOIN stage_runs s ON s.id=a.stage_run_id WHERE a.job_id=? AND a.stage='script_approval' AND s.status='completed' AND s.rowid<? ORDER BY s.rowid ASC",
      )
      .all(jobId, script.rowid);
    const approval = approvalRows[approvalRows.length - 1] ?? null;
    const approvalNote = approval?.note?.trim().slice(0, 1e3) || null;
    if (!approval)
      return {
        row: row2,
        validation: validation2,
        editorialFeedback: null,
        previousScriptOutput: null,
        previousScriptGenerationStageRunId: null,
        reworkMode: null,
        reworkQuotedEditorialTexts: [],
        reworkExcludedEditorialTexts: [],
      };
    const previousEditorialTexts = prior.content
      ? [...(prior.content.body ?? []), prior.content.closing]
          .filter(
            (section) => section && section.supportingClaimIds?.length === 0,
          )
          .map((section) => String(section.text ?? "").trim())
          .filter(Boolean)
      : [];
    const priorFactualSections = prior.content
      ? [...(prior.content.body ?? [])].filter(
          (section) => section && section.supportingClaimIds?.length > 0,
        )
      : [];
    const targetResolution = resolveReworkTargets(
      priorFactualSections,
      approvalRows.map((item) =>
        String(item.note ?? "")
          .trim()
          .slice(0, 1e3),
      ),
      validation2.scriptEvidence.claims,
    );
    const quotedEditorialTexts = targetResolution.quotedEditorialTexts;
    [...(approvalNote ?? "").matchAll(/["�]([^"�]{3,240})["�]/gu)]
      .map((match) => match[1].trim())
      .filter(Boolean);
    const previousSelectedCandidate =
      prior.optimization?.scriptCandidates?.find(
        (candidate) =>
          candidate.id === prior.optimization?.selectedScriptCandidateId,
      ) ??
      prior.optimization?.scriptCandidates?.[0] ??
      null;
    const previousMode = previousSelectedCandidate?.generationMode ?? null;
    const derivedReworkMode = deriveScriptReworkMode(
      previousSelectedCandidate,
      approvalNote,
    );
    return {
      row: row2,
      validation: validation2,
      editorialFeedback: approvalNote,
      previousScriptOutput: prior,
      previousScriptGenerationStageRunId: previousScript.id,
      previousSelectedScriptCandidateId:
        prior.optimization?.selectedScriptCandidateId ?? null,
      previousHookCandidateId:
        previousSelectedCandidate?.hookCandidateId ?? null,
      previousGenerationMode: previousMode,
      previousGenerationClaimIds: [
        ...(previousSelectedCandidate?.generationClaimIds ?? []),
      ],
      previousRequiredExpansionClaimIds: [
        ...(previousSelectedCandidate?.requiredExpansionClaimIds ?? []),
      ],
      previousAcceptedOptionalExpansionClaimIds: [
        ...(previousSelectedCandidate?.acceptedOptionalExpansionClaimIds ?? []),
      ],
      reworkMode: derivedReworkMode,
      reworkQuotedEditorialTexts: [...quotedEditorialTexts],
      reworkTargetedClaimIds: targetResolution.targetClaimIds,
      reworkTargetProvenance: targetResolution.targetProvenance,
      reworkExcludedEditorialTexts: [
        ...previousEditorialTexts,
        ...quotedEditorialTexts,
      ],
    };
  }
  const row = db
    .prepare(
      "SELECT id,output_json FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1",
    )
    .get(jobId, script.rowid);
  if (!row)
    throw new Error("Completed research validation stage run is missing");
  const validation = assertResearchValidationOutput(
    db,
    jobId,
    row.output_json,
    row.id,
  );
  return {
    row,
    validation,
    editorialFeedback: null,
    previousScriptOutput: null,
    previousScriptGenerationStageRunId: null,
    reworkMode: null,
    reworkQuotedEditorialTexts: [],
    reworkExcludedEditorialTexts: [],
  };
}
__name(boundValidation, "boundValidation");
function persistScriptReworkEligibility(
  db,
  jobId,
  scriptGenerationStageRunId,
  researchValidationStageRunId,
  diagnostics,
) {
  const rows = db
    .prepare(
      "SELECT id,payload_json FROM events WHERE job_id=? AND type='script_generation_rework_eligible' ORDER BY id",
    )
    .all(jobId);
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json);
      if (
        payload.scriptGenerationStageRunId === scriptGenerationStageRunId &&
        payload.failureClass === diagnostics.failureClass &&
        payload.eligibilityContractVersion ===
          SCRIPT_REWORK_ELIGIBILITY_CONTRACT_VERSION
      )
        return row.id;
    } catch {}
  }
  const bestGroundedCandidates = Array.isArray(
    diagnostics.bestGroundedCandidates,
  )
    ? diagnostics.bestGroundedCandidates
    : [];
  const reserve = diagnostics.reserveExhaustion ?? {};
  appendResearchEvent(db, jobId, "script_generation_rework_eligible", {
    jobId,
    scriptGenerationStageRunId,
    researchValidationStageRunId,
    executionId: diagnostics.executionId ?? randomUUID(),
    eligibilityContractVersion: SCRIPT_REWORK_ELIGIBILITY_CONTRACT_VERSION,
    factualReserveExhausted: true,
    failureClass: diagnostics.failureClass,
    requiredDurationMinimum: diagnostics.requiredDurationMin,
    effectiveFactualClaimCount: diagnostics.effectiveFactualClaimCount,
    availableValidatedClaimCount: reserve.availableValidatedClaimCount ?? 0,
    attemptedDistinctFactualClaimCount:
      reserve.attemptedDistinctFactualClaimCount ?? 0,
    unattemptedDistinctFactualClaimCount: 0,
    reserveAttemptCount: reserve.reserveAttemptCount ?? 0,
    reserveAcceptedCandidateCount: reserve.reserveAcceptedCandidateCount ?? 0,
    reserveExhaustion: reserve,
    requiredGroundedLineageCount:
      SCRIPT_GENERATION_CONFIG.minimumGroundedScripts,
    groundedLineageCount: diagnostics.groundedScripts ?? 0,
    editoriallyEligibleLineageCount:
      diagnostics.editoriallyEligibleScriptCount ?? 0,
    bestGroundedDurations: bestGroundedCandidates.map((candidate) => ({
      hookId: candidate.hookId,
      duration: candidate.duration,
    })),
    nonDurationFailureCount: bestGroundedCandidates.filter(
      (candidate) =>
        Array.isArray(candidate.editorialFailures) &&
        candidate.editorialFailures.some(
          (failure) => failure !== "editorial_duration_failure",
        ),
    ).length,
    repairExhausted: diagnostics.repairExhaustion?.attempted === true,
  });
  return null;
}
function assessFactualReserveExhaustion(
  allowed,
  scriptCandidates,
  eligiblePool,
) {
  const attempted = new Set(
    (scriptCandidates ?? []).flatMap(
      (candidate) => candidate.generationClaimIds ?? [],
    ),
  );
  const distinct = [];
  const seen = [];
  for (const claim of allowed ?? []) {
    const text = String(claim.evidence?.text ?? claim.claimId);
    const normalized = text.toLowerCase().replace(/\s+/gu, " ").trim();
    if (seen.some((value) => value === normalized)) continue;
    seen.push(normalized);
    distinct.push(claim);
  }
  const reserveHookByClaim = new Map();
  for (const hook of eligiblePool ?? []) {
    const ids = [...(hook.draft?.hook?.supportingClaimIds ?? [])];
    if (
      ids.length === 1 &&
      !attempted.has(ids[0]) &&
      !reserveHookByClaim.has(ids[0])
    )
      reserveHookByClaim.set(ids[0], hook);
  }
  const opportunities = distinct
    .filter((claim) => !attempted.has(claim.claimId))
    .map((claim) => {
      const hook = reserveHookByClaim.get(claim.claimId);
      return {
        claimId: claim.claimId,
        hookId: hook?.id ?? null,
        status: hook ? "ELIGIBLE_NOT_PRIMARY" : "UNAVAILABLE_NO_ELIGIBLE_HOOK",
        scriptAttempted: false,
      };
    });
  return {
    availableValidatedClaimCount: distinct.length,
    availableValidatedClaimIds: distinct.map((claim) => claim.claimId),
    attemptedDistinctClaimIds: [
      ...new Set(
        [...attempted].filter((id) =>
          distinct.some((claim) => claim.claimId === id),
        ),
      ),
    ],
    attemptedDistinctFactualClaimCount: new Set(
      [...attempted].filter((id) =>
        distinct.some((claim) => claim.claimId === id),
      ),
    ).size,
    unattemptedDistinctClaimIds: opportunities.map((item) => item.claimId),
    unattemptedDistinctFactualClaimCount: opportunities.length,
    reserveAttemptCount: 0,
    reserveAcceptedCandidateCount: 0,
    factualReserveExhausted: opportunities.length === 0,
    opportunities,
  };
}

function assessFactualReserveTrigger(
  candidates,
  scriptLedger,
  requiredEditoriallyEligibleCount = SCRIPT_GENERATION_CONFIG.minimumGroundedScripts,
  unattemptedDistinctFactualClaimCount = 0,
  opportunities = null,
  hookGenerationPermitted = true,
) {
  const editoriallyEligiblePrimaryCount = candidates.filter(
    (candidate) => candidate.editoriallyEligible,
  ).length;
  const rejectedGroundedCandidates = candidates.filter(
    (candidate) => !candidate.editoriallyEligible,
  );
  const durationOnlyRejectedCandidates = rejectedGroundedCandidates.filter(
    (candidate) =>
      candidate.editorialFailureReasons.length === 1 &&
      candidate.editorialFailureReasons[0] === "editorial_duration_failure",
  );
  const editorialShortfall = Math.max(
    0,
    requiredEditoriallyEligibleCount - editoriallyEligiblePrimaryCount,
  );
  const primaryDurationRepairExhausted = scriptLedger.some(
    (decision) => decision.repairReason === "editorial_duration_failure",
  );
  const viableReserveOpportunities = Array.isArray(opportunities)
    ? opportunities.filter(
        (item) =>
          item.status === "ELIGIBLE_NOT_PRIMARY" ||
          (!item.scriptAttempted && hookGenerationPermitted && item.claimId),
      )
    : null;
  const viableReserveOpportunityCount = viableReserveOpportunities
    ? viableReserveOpportunities.length
    : unattemptedDistinctFactualClaimCount > 0 &&
        rejectedGroundedCandidates.length > 0
      ? 1
      : 0;
  const reserveTrigger =
    editorialShortfall > 0 &&
    unattemptedDistinctFactualClaimCount > 0 &&
    viableReserveOpportunityCount > 0;
  const reserveTriggerReason = reserveTrigger
    ? "editorial_shortfall_with_unused_validated_claims"
    : editorialShortfall <= 0
      ? "no_editorial_shortfall"
      : unattemptedDistinctFactualClaimCount <= 0
        ? "no_unused_validated_claims"
        : "no_viable_reserve_opportunity";
  return {
    editoriallyEligiblePrimaryCount,
    requiredEditoriallyEligibleCount,
    editorialShortfall,
    rejectedGroundedCandidates: rejectedGroundedCandidates.length,
    durationOnlyRejectedCandidates: durationOnlyRejectedCandidates.length,
    primaryDurationRepairExhausted,
    unusedValidatedClaimCount: unattemptedDistinctFactualClaimCount,
    viableReserveOpportunityCount,
    reserveTrigger,
    reserveTriggerReason,
  };
}
async function runFactualReserveAttempts({
  assessment,
  allowed,
  researchValidationStageRunId,
  eligiblePool,
  finalShortlist,
  candidates,
  scriptLedger,
  generateHook,
  generateEditorial,
  generateRestatement,
  review,
  topic,
  contentType,
  requiredEditoriallyEligibleCount,
}) {
  const result = {
    ...assessment,
    opportunities: assessment.opportunities.map((item) => ({ ...item })),
    reserveAttemptCount: 0,
    reserveAcceptedCandidateCount: 0,
  };
  const durationPolicy = getScriptDurationPolicy(contentType);
  const durationConfig = getScriptDurationConfig(contentType);
  const maxWrapperRepairs = 2;
  const claimFor = (id) => allowed.find((item) => item.claimId === id);
  const normalize = (value) =>
    String(value ?? "")
      .toLowerCase()
      .replace(/\s+/gu, " ")
      .trim();
  for (const opportunity of result.opportunities) {
    if (
      candidates.filter((candidate) => candidate.editoriallyEligible).length >=
      requiredEditoriallyEligibleCount
    )
      break;
    let hook = eligiblePool.find(
      (candidate) => candidate.id === opportunity.hookId,
    );
    const claim = claimFor(opportunity.claimId);
    if (!hook && typeof generateHook === "function" && claim) {
      opportunity.hookGenerationAttempted = true;
      try {
        const generatedHook = await withScriptProviderAttribution({ substage: "reserve_generation", caller: "factual_reserve_hook" }, () => generateHook({
          topic,
          contentType,
          claims: [claim],
          attempt: result.reserveAttemptCount + 1,
          failure:
            "Generate one directly grounded factual hook for this validated claim only.",
          editorialFeedback: null,
          requestedHookCount: 1,
          excludeHookTexts: [],
          hookLane: "grounded",
          hookSlot: "directly_grounded_fact",
          authorizedHookClaimId: opportunity.claimId,
          hookProposal: claim.evidence?.text ?? null,
        }));
        const parsedHook = HookCandidateSchema.safeParse(generatedHook?.hook);
        if (!parsedHook.success)
          throw new Error("reserve hook structural validation failed");
        const hookId = `reserve-hook-${opportunity.claimId}`;
        const draft = generatedHook.draft ?? {
          hook: {
            id: hookId,
            text: parsedHook.data.text,
            purpose: "hook",
            supportingClaimIds: parsedHook.data.supportingClaimIds,
          },
          body: [],
          closing: {
            id: `${hookId}-closing`,
            text: "",
            purpose: "closing",
            supportingClaimIds: [],
          },
        };
        draft.hook = {
          ...draft.hook,
          id: hookId,
          text: parsedHook.data.text,
          supportingClaimIds: parsedHook.data.supportingClaimIds,
        };
        const hookReviews = new Map();
        for (const claimId of [...new Set(draft.hook.supportingClaimIds)])
          hookReviews.set(
            `${hookId}:${claimId}`,
            await reviewWithProviderSubstage(review, "hook_grounding", draft.hook.text, [claimFor(claimId)].filter(Boolean), { hookId }),
          );
        const disposition = validateHookCandidate(
          draft.hook,
          allowed,
          hookReviews,
          "directly_grounded_fact",
        );
        if (disposition !== "eligible_factual")
          throw new Error(`reserve hook ${disposition}`);
        hook = {
          id: hookId,
          draft,
          provider: generatedHook.provider,
          model: generatedHook.model,
          rate: generatedHook.generationTokensPerSecond,
          hookScore: calculateHookScore(draft.hook.text),
          hookOnly: true,
          hookReviews,
          validatedHookFact: {
            text: draft.hook.text,
            claimId: opportunity.claimId,
            normalizedText: normalize(draft.hook.text),
            evidenceFingerprint: normalize(claim.evidence.text),
            validatedFactKey: `${normalize(draft.hook.text)}|${opportunity.claimId}|${normalize(claim.evidence.text)}`,
            atomicValidationPassed: true,
          },
        };
        opportunity.hookId = hookId;
        opportunity.status = "ELIGIBLE_RESERVE_HOOK";
        eligiblePool.push(hook);
      } catch (error) {
        opportunity.status = "HOOK_REJECTED";
        opportunity.error =
          error instanceof Error ? error.message : String(error);
        opportunity.diagnosticClass = "hook_generation_failure";
        continue;
      }
    }
    if (!hook) {
      opportunity.status = "UNAVAILABLE_NO_ELIGIBLE_HOOK";
      opportunity.diagnosticClass = "hook_unavailable";
      continue;
    }
    const safeEditorialAnchors = editorialAnchorTokens(
      hook.draft.hook.text,
      `${topic ?? ""} ${claim?.evidence?.text ?? ""}`,
    );
    if (!claim) {
      opportunity.status = "UNAVAILABLE_NO_CLAIM";
      opportunity.diagnosticClass = "claim_unavailable";
      continue;
    }
    const hookClaimIds = [...new Set(hook.draft?.hook?.supportingClaimIds ?? [])];
    if (
      hookClaimIds.some((claimId) => claimId !== opportunity.claimId) ||
      (hook.validatedHookFact?.claimId &&
        hook.validatedHookFact.claimId !== opportunity.claimId)
    ) {
      opportunity.status = "RESERVE_HOOK_CLAIM_MISMATCH";
      opportunity.diagnosticClass = "reserve_lineage_mismatch";
      opportunity.error = "Reserve hook claim scope does not match its validated opportunity";
      continue;
    }
    let narrativeSpine = null;
    if (researchValidationStageRunId) {
      narrativeSpine = buildScriptNarrativeSpine({
        researchValidationStageRunId,
        hookCandidateId: hook.id,
        hookClaimIds,
        claims: allowed,
        selectedClaimIds: [opportunity.claimId],
        includeIndependentFact: false,
      });
      assertNarrativeSpineMatchesValidation(
        narrativeSpine,
        allowed,
        researchValidationStageRunId,
      );
    }
    if (typeof generateEditorial !== "function") {
      opportunity.status = "UNAVAILABLE_NO_RESERVE_GENERATOR";
      opportunity.diagnosticClass = "wrapper_generation_failure";
      continue;
    }
    result.reserveAttemptCount++;
    opportunity.scriptAttempted = true;
    opportunity.status = "SCRIPT_ATTEMPTED";
    let locked;
    let wrapperAttemptDiagnostics = [];
    let restatementAttemptDiagnostics = [];
    let restatementDiagnostics = [];
    let wrapperFallbackUsed = false;
    let acceptedWrapper = { transition: "", closing: "" };
    let draft;
    let restatementAttempts = 0;
    let durationRepairAttempts = 0;
    let durationRepairDiagnostics = [];
    let durationRepairAccepted = 0;
    let durationRepairFeedback = null;
    let deterministicDurationRepairAttempted = false;
    let deterministicDurationRepairAccepted = 0;
    let deterministicDurationRepairRole = null;
    let deterministicDurationRepairText = [];
    let deterministicDurationRepairRejectionReason = null;
    let deterministicDurationRepairDurationBefore = null;
    let deterministicDurationRepairDurationAfter = null;
    let deterministicDurationRepairRemainingDeficit = null;
    try {
      const factReview =
        hook.validatedHookFact?.claimId === opportunity.claimId
          ? (hook.hookReviews?.get(`${hook.id}:${opportunity.claimId}`) ??
            (await reviewWithProviderSubstage(review, "hook_grounding", hook.draft.hook.text, [claim], { hookId: hook.id })))
          : await reviewWithProviderSubstage(review, "hook_grounding", hook.draft.hook.text, [claim], { hookId: hook.id });
      if (factReview.classification !== "supported")
        throw new Error(
          `reserve factual grounding ${factReview.classification}`,
        );
      locked = hook.validatedHookFact
        ? { ...hook.validatedHookFact, review: factReview }
        : lockedFactForClaim(claim, hook.draft.hook, factReview);
      if (!locked) throw new Error("reserve locked fact grounding failed");
      for (
        let wrapperAttempt = 1;
        wrapperAttempt <= maxWrapperRepairs + 1;
        wrapperAttempt++
      ) {
        try {
          const composition = await generateEditorial({
            topic,
            contentType,
            attempt: result.reserveAttemptCount,
            wrapperAttempt,
            candidateId: `reserve-script-${opportunity.claimId}`,
            hookId: hook.id,
            failure: null,
            repairReason: null,
            repairSourceCandidateId: null,
            repairSourceDuration: null,
            durationDeficitBefore: 0,
            editorialFeedback: null,
            hookText: hook.draft.hook.text,
            editorialAnchors: safeEditorialAnchors,
            wrapperRole:
              wrapperAttempt === 1
                ? "reaction_or_transition"
                : "replacement_transition",
            factPlaceholder: null,
          });
          const assembled = assembleLockedFactCandidate(
            hook.draft.hook,
            claim,
            locked,
            composition,
          );
          draft = assembled;
          acceptedWrapper = {
            transition: String(composition.transition ?? ""),
            closing: String(composition.closing ?? ""),
          };
          if (composition.provider) hook.provider = composition.provider;
          if (composition.model) hook.model = composition.model;
          if (composition.generationTokensPerSecond)
            hook.rate = composition.generationTokensPerSecond;
          wrapperAttemptDiagnostics.push({
            wrapperAttempt,
            status: "accepted",
            disposition: null,
            raw:
              String(composition.transition ?? "") +
              " " +
              String(composition.closing ?? "").trim(),
          });
          break;
        } catch (error) {
          // A programming error is not an editorial rejection. Let it reach
          // the stage boundary with its original stack and cause.
          if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError) {
            throw error;
          }
          const message =
            error instanceof Error ? error.message : String(error);
          wrapperAttemptDiagnostics.push({
            wrapperAttempt,
            status: "rejected",
            disposition: scriptDispositionForError(message),
            error: message,
          });
          if (wrapperAttempt === maxWrapperRepairs + 1) {
            acceptedWrapper = { transition: "", closing: "" };
            wrapperFallbackUsed = true;
            draft = assembleLockedFactCandidate(
              hook.draft.hook,
              claim,
              locked,
              acceptedWrapper,
            );
          }
        }
      }
      if (!draft) throw new Error("reserve wrapper assembly failed");
      let restatementCount = 0;
      let restatementFeedback = null;
      while (
        estimateShortDurationSeconds(wordCount(assemble(draft))) <
          durationPolicy.minimumSeconds &&
        restatementCount < SCRIPT_GENERATION_CONFIG.maxGroundedRestatements &&
        restatementAttempts <
          SCRIPT_GENERATION_CONFIG.maxGroundedRestatements * 2
      ) {
        restatementAttempts++;
        if (typeof generateRestatement !== "function") break;
        const restatementRole = restatementCount === 0 ? "clarification" : "payoff";
        let restatement;
        try {
          restatement = await generateRestatement({
            claim,
            claims: [claim],
            candidateId: `reserve-script-${opportunity.claimId}`,
            draftId: `reserve-script-${opportunity.claimId}`,
            repairOrdinal: restatementAttempts,
            generationClaimId: opportunity.claimId,
            existingFact: locked.text,
            attempt: result.reserveAttemptCount,
            restatementIndex: restatementCount,
            role: restatementRole,
            failure: restatementFeedback,
            rejectionReason: restatementFeedback,
          });
        } catch (error) {
          restatementAttemptDiagnostics.push({
            role: restatementRole,
            attempt: restatementAttempts,
            accepted: false,
            rejectionReason: "restatement_generation_failure",
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        const text = String(restatement?.text ?? "").trim();
        if (!text) {
          restatementFeedback =
            "Previous restatement was empty. Provide a distinct safe editorial progression or leave the fact unchanged.";
          restatementAttemptDiagnostics.push({
            role: restatementRole,
            attempt: restatementAttempts,
            accepted: false,
            rejectionReason: "restatement_empty",
          });
          continue;
        }
        const previousRestatement = [...draft.body]
          .reverse()
          .find(
            (section) => section.purpose === "validated factual restatement",
          );
        const previousSimilarity = previousRestatement
          ? hookTokenSimilarity(text, previousRestatement.text)
          : null;
        if (previousSimilarity !== null && previousSimilarity >= 0.65) {
          restatementFeedback =
            "Previous restatement repeated the factual wording. Do not repeat the atomic fact; try a distinct safe progression.";
          restatementAttemptDiagnostics.push({
            role: restatementRole,
            attempt: restatementAttempts,
            text,
            accepted: false,
            rejectionReason: "progression_false",
            previousSimilarity,
          });
          continue;
        }
        let restatementReview;
        try {
          restatementReview = await review(text, [claim]);
        } catch (error) {
          restatementFeedback =
            "Previous restatement review failed. Keep the single factual claim and avoid unsupported wording.";
          restatementAttemptDiagnostics.push({
            role: restatementRole,
            attempt: restatementAttempts,
            text,
            accepted: false,
            rejectionReason: "restatement_review_failure",
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        if (restatementReview.classification !== "supported") {
          restatementFeedback =
            "Previous restatement failed atomic grounding. Do not add predicates, mechanisms, outcomes, or relationships.";
          restatementAttemptDiagnostics.push({
            role: restatementRole,
            attempt: restatementAttempts,
            text,
            accepted: false,
            rejectionReason: `restatement_grounding_${restatementReview.classification}`,
            atomicGrounding: "rejected",
          });
          continue;
        }
        const tentative = {
          ...draft,
          body: [
            ...draft.body,
            {
              id: `section-restatement-${restatementCount + 1}`,
              text,
              purpose: "validated factual restatement",
              supportingClaimIds: [opportunity.claimId],
            },
          ],
        };
        if (
          calculateScriptQuality(assemble(tentative)).penalties.includes(
            "redundant_restatement",
          )
        ) {
          restatementFeedback =
            "Previous restatement was redundant. Use a distinct, non-repetitive grounded progression or omit it.";
          restatementAttemptDiagnostics.push({
            role: restatementRole,
            attempt: restatementAttempts,
            text,
            accepted: false,
            rejectionReason: "redundancy",
          });
          continue;
        }
        restatementAttemptDiagnostics.push({
          role: restatementRole,
          attempt: restatementAttempts,
          text,
          accepted: true,
          atomicGrounding: "pass",
          previousSimilarity,
        });
        restatementDiagnostics.push({
          text,
          role: restatementCount === 0 ? "clarification" : "payoff",
          atomicValidationPassed: true,
          materiallyAddsProgression: true,
        });
        draft = tentative;
        restatementCount++;
        restatementFeedback = null;
      }
      const preRepairNarration = assemble(draft);
      const preRepairQuality = calculateScriptQuality(preRepairNarration);
      const preRepairWordCount = wordCount(preRepairNarration);
      const preRepairFailures = editorialFailureReasons(
        hook.hookScore,
        preRepairQuality,
        draft,
        hook.reworkMode,
        durationPolicy,
      );
      const durationOnlyBeforeRepair =
        preRepairFailures.includes("editorial_duration_failure") &&
        preRepairFailures.every(
          (reason) =>
            reason === "editorial_duration_failure" ||
            reason === "editorial_payoff_failure",
        );
      if (durationOnlyBeforeRepair && typeof generateEditorial === "function") {
        const repairSourceCandidateId = `reserve-script-${opportunity.claimId}`;
        let repairSourceDuration = preRepairQuality.estimatedDurationSeconds;
        let durationDeficitBefore = Math.max(
          0,
          durationPolicy.minimumSeconds -
            repairSourceDuration,
        );
        const durationRepairExclusions = [
          ...wrapperAttemptDiagnostics.map((item) => item.raw),
          ...restatementAttemptDiagnostics.map((item) => item.text),
        ]
          .filter(Boolean)
          .slice(-6);
        for (
          let repairAttempt = 1;
          repairAttempt <= maxWrapperRepairs + 1 && durationDeficitBefore > 0;
          repairAttempt++
        ) {
          durationRepairAttempts++;
          let composition;
          try {
            composition = await generateEditorial({
              topic,
              contentType,
              attempt: result.reserveAttemptCount,
              wrapperAttempt: repairAttempt,
              candidateId: repairSourceCandidateId,
              hookId: hook.id,
              failure: "editorial_duration_failure",
              repairReason: "editorial_duration_failure",
              repairSourceCandidateId,
              repairSourceDuration,
              durationDeficitBefore,
              editorialFeedback: durationRepairFeedback,
              excludeEditorialTexts: durationRepairExclusions.slice(-6),
              hookText: hook.draft.hook.text,
              editorialAnchors: safeEditorialAnchors,
              wrapperRole:
                repairAttempt === 1
                  ? "expectation_frame"
                  : "transition_question",
              factPlaceholder: null,
            });
            const composed = assembleLockedFactCandidate(
              hook.draft.hook,
              claim,
              locked,
              composition,
            );
            const additions = sectionList(composed).filter(
              (section) =>
                section.id !== composed.hook.id &&
                section.supportingClaimIds.length === 0,
            );
            const repairText = additions
              .map((section) => section.text)
              .join(" ")
              .trim();
            const repairedDraft = appendDurationEditorialSections(
              draft,
              additions,
              safeEditorialAnchors,
            );
            const repairedNarration = assemble(repairedDraft);
            const repairedQuality = calculateScriptQuality(repairedNarration);
            const previousDuration = repairSourceDuration;
            const repairedDeficit = Math.max(
              0,
              durationPolicy.minimumSeconds -
                repairedQuality.estimatedDurationSeconds,
            );
            if (
              repairedNarration === assemble(draft) ||
              repairedQuality.estimatedDurationSeconds <= repairSourceDuration
            ) {
              durationRepairDiagnostics.push({
                attempt: repairAttempt,
                status: "rejected",
                reason: "editorial_repair_no_change",
                durationDeficitBefore,
                repairSourceDuration,
                text: repairText,
              });
              if (repairText) durationRepairExclusions.push(repairText);
              durationRepairFeedback =
                "Previous duration repair produced no material change. Add only safe non-factual editorial framing.";
              continue;
            }
            draft = repairedDraft;
            durationRepairAccepted++;
            repairSourceDuration = repairedQuality.estimatedDurationSeconds;
            durationDeficitBefore = repairedDeficit;
            durationRepairDiagnostics.push({
              attempt: repairAttempt,
              status: "accepted",
              durationDeficitBefore: Math.max(
                0,
                durationPolicy.minimumSeconds -
                  previousDuration,
              ),
              durationAfter: repairedQuality.estimatedDurationSeconds,
              remainingDeficit: repairedDeficit,
              text: repairText,
            });
            if (repairText) durationRepairExclusions.push(repairText);
            durationRepairFeedback = null;
          } catch (repairError) {
            const message =
              repairError instanceof Error
                ? repairError.message
                : String(repairError);
            durationRepairDiagnostics.push({
              attempt: repairAttempt,
              status: "rejected",
              reason: scriptDispositionForError(message),
              error: message,
              durationDeficitBefore,
              text: composition
                ? editorialCompositionTexts(composition).join(" ")
                : "",
            });
            if (composition)
              durationRepairExclusions.push(
                editorialCompositionTexts(composition).join(" "),
              );
            durationRepairFeedback = `Previous duration repair was rejected (${scriptDispositionForError(message)}). Add safe non-factual editorial framing only.`;
          }
        }
      }
      let deterministicRepairDeficit = Math.max(
        0,
        durationPolicy.minimumSeconds -
          calculateScriptQuality(assemble(draft)).estimatedDurationSeconds,
      );
      if (
        durationOnlyBeforeRepair &&
        deterministicRepairDeficit > 0 &&
        deterministicRepairDeficit <=
          SCRIPT_GENERATION_CONFIG.maxDeterministicEditorialRepairDeficitSeconds
      ) {
        deterministicDurationRepairAttempted = true;
        deterministicDurationRepairDurationBefore = calculateScriptQuality(
          assemble(draft),
        ).estimatedDurationSeconds;
        for (
          let deterministicAttempt = 0;
          deterministicAttempt < 3 && deterministicRepairDeficit > 0;
          deterministicAttempt++
        ) {
          const existingEditorialTexts = [...sectionList(draft)]
            .filter((section) => section.supportingClaimIds.length === 0)
            .map((section) => section.text);
          const additions = buildDeterministicEditorialExtensions({
            safeAnchors: safeEditorialAnchors,
            existingEditorialTexts,
            durationDeficitSeconds: deterministicRepairDeficit,
            maxWords: 24,
          });
          if (!additions.length) {
            deterministicDurationRepairRejectionReason = "no_safe_extension";
            break;
          }
          const before = calculateScriptQuality(
            assemble(draft),
          ).estimatedDurationSeconds;
          try {
            if (additions.some((item) => factualLike(item.text))) {
              deterministicDurationRepairRejectionReason =
                "deterministic_factual_text";
              durationRepairDiagnostics.push({
                kind: "deterministic",
                attempt: deterministicAttempt + 1,
                status: "rejected",
                reason: deterministicDurationRepairRejectionReason,
                text: additions[0]?.text ?? "",
              });
              break;
            }
            const repairedDraft = appendDurationEditorialSections(
              draft,
              additions,
              safeEditorialAnchors,
            );
            const after = calculateScriptQuality(
              assemble(repairedDraft),
            ).estimatedDurationSeconds;
            if (
              after <= before ||
              assemble(repairedDraft) === assemble(draft)
            ) {
              deterministicDurationRepairRejectionReason = "no_material_change";
              break;
            }
            draft = repairedDraft;
            deterministicDurationRepairAccepted++;
            deterministicDurationRepairRole = additions[0].purpose;
            deterministicDurationRepairText.push(
              ...additions.map((item) => item.text),
            );
            deterministicDurationRepairDurationAfter = after;
            deterministicRepairDeficit = Math.max(
              0,
              durationPolicy.minimumSeconds - after,
            );
            deterministicDurationRepairRemainingDeficit =
              deterministicRepairDeficit;
            durationRepairDiagnostics.push({
              kind: "deterministic",
              attempt: deterministicAttempt + 1,
              status: "accepted",
              role: additions[0].purpose,
              text: additions[0].text,
              durationBefore: before,
              durationAfter: after,
              remainingDeficit: deterministicRepairDeficit,
            });
          } catch (error) {
            deterministicDurationRepairRejectionReason =
              scriptDispositionForError(
                error instanceof Error ? error.message : String(error),
              );
            durationRepairDiagnostics.push({
              kind: "deterministic",
              attempt: deterministicAttempt + 1,
              status: "rejected",
              reason: deterministicDurationRepairRejectionReason,
              text: additions[0]?.text ?? "",
            });
            break;
          }
        }
      }
      const reviews = new Map(hook.hookReviews ?? new Map());
      for (const section of sectionList(draft))
        for (const claimId of [...new Set(section.supportingClaimIds)]) {
          const cached =
            hook.validatedHookFact &&
            section.text === hook.validatedHookFact.text &&
            claimId === hook.validatedHookFact.claimId;
          const restatementCached = restatementAttemptDiagnostics.find(
            (item) => item.accepted && item.text === section.text,
          );
          reviews.set(
            `${section.id}:${claimId}`,
            cached
              ? {
                  classification: "supported",
                  reasoning: "application validated factual hook",
                }
              : restatementCached
                ? {
                    classification: "supported",
                    reasoning: "accepted reserve restatement",
                  }
                : await review(
                    section.text,
                    [claimFor(claimId)].filter(Boolean),
                  ),
          );
        }
      const discourseReview = hook.validatedHookFact
        ? async (segment, evidence) =>
            segment === hook.validatedHookFact.text
              ? {
                  classification: "supported",
                  reasoning: "application validated factual hook",
                }
              : review(segment, evidence)
        : review;
      const checked = validateScriptDraft(draft, allowed, reviews, false);
      await validateScriptDiscourse(checked.draft, allowed, discourseReview);
      const finalChecked = validateScriptDraft(checked.draft, allowed, reviews);
      await validateScriptDiscourse(
        finalChecked.draft,
        allowed,
        discourseReview,
      );
      const persistedDraft = applicationOwnedSectionIds(finalChecked.draft);
      const quality = calculateScriptQuality(finalChecked.narration);
      const failures = editorialFailureReasons(
        hook.hookScore,
        quality,
        finalChecked.draft,
        hook.reworkMode,
        durationPolicy,
      );
      const candidateRecord = {
        id: hook.id,
        candidateId: `reserve-script-${opportunity.claimId}`,
        ...(narrativeSpine ? { narrativeSpine } : {}),
        draft: persistedDraft,
        checked: { ...finalChecked, draft: persistedDraft },
        generationClaimIds: [opportunity.claimId],
        scriptEvidenceClaimIds: [opportunity.claimId],
        lockedFact: locked,
        provider: hook.provider,
        model: hook.model,
        rate: hook.rate,
        hookScore: hook.hookScore,
        quality,
        editoriallyEligible: failures.length === 0,
        editorialFailureReasons: failures,
        payoffEvaluation: {
          mode: "locked_fact_editorial",
          evaluated: true,
          finalHasPayoff: !failures.includes("editorial_payoff_failure"),
        },
        restatementCount,
        restatementAttempts,
        restatementDiagnostics,
        restatementAttemptDiagnostics,
        durationRepairAttempts,
        durationRepairAccepted,
        durationRepairDiagnostics,
        deterministicDurationRepairAttempted,
        deterministicDurationRepairAccepted,
        deterministicDurationRepairRole,
        deterministicDurationRepairText,
        deterministicDurationRepairDurationBefore,
        deterministicDurationRepairDurationAfter,
        deterministicDurationRepairRemainingDeficit,
        deterministicDurationRepairRejectionReason,
        addedEditorialWordCount: Math.max(
          0,
          wordCount(finalChecked.narration) - preRepairWordCount,
        ),
        durationBeforeRepair: preRepairQuality.estimatedDurationSeconds,
        durationAfterRepair: quality.estimatedDurationSeconds,
        rawWrapper:
          String(acceptedWrapper.transition) +
          " " +
          String(acceptedWrapper.closing).trim(),
        acceptedWrapper,
        wrapperFallbackUsed,
        wrapperAttemptDiagnostics,
      };
      candidates.push(candidateRecord);
      finalShortlist.push(hook);
      const wrapperGenerationFailure =
        wrapperFallbackUsed &&
        wrapperAttemptDiagnostics.length > 0 &&
        wrapperAttemptDiagnostics.every((item) => item.status === "rejected");
      opportunity.duration = quality.estimatedDurationSeconds;
      opportunity.editorialFailureReasons = failures;
      opportunity.wrapperAttempts = wrapperAttemptDiagnostics;
      opportunity.wrapperGenerationFailure = wrapperGenerationFailure;
      opportunity.wrapperFallbackUsed = wrapperFallbackUsed;
      opportunity.restatementAttempts = restatementAttempts;
      opportunity.restatementAttemptDiagnostics = restatementAttemptDiagnostics;
      opportunity.durationRepairAttempts = durationRepairAttempts;
      opportunity.durationRepairAccepted = durationRepairAccepted;
      opportunity.durationRepairDiagnostics = durationRepairDiagnostics;
      opportunity.deterministicDurationRepairAttempted =
        deterministicDurationRepairAttempted;
      opportunity.deterministicDurationRepairAccepted =
        deterministicDurationRepairAccepted;
      opportunity.deterministicDurationRepairRole =
        deterministicDurationRepairRole;
      opportunity.deterministicDurationRepairText =
        deterministicDurationRepairText;
      opportunity.deterministicDurationRepairDurationBefore =
        deterministicDurationRepairDurationBefore;
      opportunity.deterministicDurationRepairDurationAfter =
        deterministicDurationRepairDurationAfter;
      opportunity.deterministicDurationRepairRemainingDeficit =
        deterministicDurationRepairRemainingDeficit;
      opportunity.deterministicDurationRepairRejectionReason =
        deterministicDurationRepairRejectionReason;
      if (!failures.length) {
        opportunity.status = "SCRIPT_ELIGIBLE";
        result.reserveAcceptedCandidateCount++;
      } else
        opportunity.status =
          !wrapperGenerationFailure &&
          failures.every((reason) => reason === "editorial_duration_failure")
            ? "SCRIPT_FAILED_DURATION"
            : "SCRIPT_FAILED_EDITORIAL";
      const segmentCounts = scriptSegmentCounts(finalChecked.draft, true);
      scriptLedger.push({
        ...(narrativeSpine ? { narrativeSpine } : {}),
        generationClaimIds: [opportunity.claimId],
        scriptEvidenceClaimIds: [opportunity.claimId],
        generationMode: "locked_fact_editorial",
        hookCandidateId: hook.id,
        hookText: hook.draft.hook.text,
        lockedFactClaimId: opportunity.claimId,
        lockedFactValidated: true,
        lockedFactText: locked.text,
        finalSections: sectionList(finalChecked.draft).map((section) => ({
          id: section.id,
          text: section.text,
          supportingClaimIds: section.supportingClaimIds,
        })),
        selectedExpansionClaimIds: [],
        generatedSectionBindings: [],
        groundingFailure: null,
        candidateId: candidateRecord.candidateId,
        candidateAttempt: 1,
        qualityScores: quality.dimensions,
        qualityFinalScore: quality.finalScore,
        estimatedDurationSeconds: quality.estimatedDurationSeconds,
        hookScore: hook.hookScore?.finalScore ?? null,
        finalEditorialScore:
          typeof hook.hookScore?.finalScore === "number"
            ? (hook.hookScore.finalScore + quality.finalScore) / 2
            : null,
        scoreThresholds: {
          minimumHookEditorialScore:
            SCRIPT_GENERATION_CONFIG.minimumHookEditorialScore,
          minimumScriptQualityScore:
            SCRIPT_GENERATION_CONFIG.minimumScriptQualityScore,
          minimumFinalEditorialScore:
            SCRIPT_GENERATION_CONFIG.minimumFinalEditorialScore,
        },
        editoriallyEligible: failures.length === 0,
        editorialFailureReasons: [...failures],
        durationPassed: !failures.includes("editorial_duration_failure"),
        payoffEvaluation: {
          mode: "locked_fact_editorial",
          evaluated: true,
          finalHasPayoff: !failures.includes("editorial_payoff_failure"),
        },
        componentAttempts: wrapperAttemptDiagnostics.length,
        wrapperAttempts: wrapperAttemptDiagnostics,
        wrapperFallbackUsed,
        restatementAttempts,
        restatementCount,
        restatementDiagnostics,
        restatementAttemptDiagnostics,
        durationRepairAttempts,
        durationRepairAccepted,
        durationRepairDiagnostics,
        deterministicDurationRepairAttempted,
        deterministicDurationRepairAccepted,
        deterministicDurationRepairRole,
        deterministicDurationRepairText,
        deterministicDurationRepairDurationBefore,
        deterministicDurationRepairDurationAfter,
        deterministicDurationRepairRemainingDeficit,
        deterministicDurationRepairRejectionReason,
        repairReason:
          durationRepairAttempts > 0 ? "editorial_duration_failure" : null,
        addedEditorialWordCount: Math.max(
          0,
          wordCount(finalChecked.narration) - preRepairWordCount,
        ),
        durationBeforeRepair: preRepairQuality.estimatedDurationSeconds,
        durationAfterRepair: quality.estimatedDurationSeconds,
        candidateCreated: true,
        structurallyValid: true,
        assemblyExecuted: true,
        assemblyState: "PASS",
        groundingPassed: true,
        groundingState: "PASS",
        finalGroundingExecuted: true,
        factualSegments: segmentCounts.factualSegments,
        supportedSegments: segmentCounts.supportedSegments,
        unsupportedSegments: 0,
        terminalDisposition: "eligible_grounded",
        editorialDisposition: failures[0] ?? "editorially_eligible",
        editorialFailureReasons: failures,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const scriptReason = scriptDispositionForError(message);
      const isWrapper = /^wrapper_/.test(scriptReason);
      const finalDuration = estimateShortDurationSeconds(
        wordCount(
          assemble(
            draft ?? {
              hook: { text: "", supportingClaimIds: [] },
              body: [],
              closing: { text: "", supportingClaimIds: [] },
            },
          ),
        ),
      );
      const intermediateUnderDuration =
        /script word count .* outside configured bounds/i.test(message) &&
        finalDuration < durationPolicy.minimumSeconds;
      opportunity.status = isWrapper
        ? "SCRIPT_FAILED_EDITORIAL"
        : intermediateUnderDuration
          ? "SCRIPT_FAILED_DURATION"
          : "SCRIPT_FAILED_GROUNDING";
      opportunity.error = message;
      opportunity.diagnosticClass = isWrapper
        ? "wrapper_editorial_failure"
        : intermediateUnderDuration
          ? "under_duration_editorial_failure"
          : "factual_grounding_failure";
      opportunity.wrapperAttempts = wrapperAttemptDiagnostics;
      opportunity.restatementAttempts = restatementAttempts;
      opportunity.restatementAttemptDiagnostics = restatementAttemptDiagnostics;
      opportunity.durationRepairAttempts = durationRepairAttempts;
      opportunity.durationRepairAccepted = durationRepairAccepted;
      opportunity.durationRepairDiagnostics = durationRepairDiagnostics;
      scriptLedger.push({
        ...(narrativeSpine ? { narrativeSpine } : {}),
        generationClaimIds: [opportunity.claimId],
        scriptEvidenceClaimIds: [opportunity.claimId],
        generationMode: "locked_fact_editorial",
        hookCandidateId: hook.id,
        lockedFactClaimId: opportunity.claimId,
        candidateId: `reserve-script-${opportunity.claimId}`,
        candidateAttempt: 1,
        candidateCreated: false,
        structurallyValid: false,
        assemblyExecuted: Boolean(draft),
        groundingPassed: false,
        finalGroundingExecuted: false,
        wrapperAttempts: wrapperAttemptDiagnostics,
        wrapperFallbackUsed,
        restatementAttempts,
        restatementAttemptDiagnostics,
        terminalDisposition: isWrapper
          ? "wrapper_editorial_failure"
          : intermediateUnderDuration
            ? "editorial_duration_failure"
            : "factual_grounding_failed",
        errorMessage: message,
        failure: message,
        selectedExpansionClaimIds: [],
        generatedSectionBindings: [],
        groundingFailure:
          !isWrapper && !intermediateUnderDuration ? message : null,
      });
    }
  }
  const safeStatuses = new Set([
    "SCRIPT_FAILED_DURATION",
    "SCRIPT_FAILED_EDITORIAL",
    "SCRIPT_ELIGIBLE",
  ]);
  const reserveAttemptedClaimIds = result.opportunities
    .filter((item) => safeStatuses.has(item.status))
    .map((item) => item.claimId);
  result.attemptedDistinctClaimIds = [
    ...new Set([
      ...(result.attemptedDistinctClaimIds ?? []),
      ...reserveAttemptedClaimIds,
    ]),
  ];
  result.attemptedDistinctFactualClaimCount =
    result.attemptedDistinctClaimIds.length;
  result.unattemptedDistinctClaimIds = result.opportunities
    .filter((item) => !safeStatuses.has(item.status))
    .map((item) => item.claimId);
  result.unattemptedDistinctFactualClaimCount =
    result.unattemptedDistinctClaimIds.length;
  result.factualReserveExhausted =
    result.reserveAcceptedCandidateCount === 0 &&
    result.unattemptedDistinctFactualClaimCount === 0 &&
    result.opportunities.every(
      (item) => item.status === "SCRIPT_FAILED_DURATION",
    );
  return result;
}

function finalizeCandidateDraft(
  draft,
  requiredExpansionClaimIds = [],
  acceptedOptionalExpansionClaimIds = [],
  generationMode,
) {
  const canonicalDraft = applicationOwnedSectionIds(draft);
  const finalNarration = assemble(canonicalDraft);
  const finalWordCount = wordCount(finalNarration);
  const factualSectionClaimIds = [
    ...new Set(
      sectionList(canonicalDraft).flatMap(
        (section) => section.supportingClaimIds ?? [],
      ),
    ),
  ];
  const mode =
    generationMode ??
    (requiredExpansionClaimIds.length ||
    acceptedOptionalExpansionClaimIds.length
      ? "validated_claim_expansion"
      : undefined);
  const required =
    mode === "validated_claim_expansion"
      ? [...requiredExpansionClaimIds]
      : undefined;
  const optional =
    mode === "validated_claim_expansion"
      ? [...acceptedOptionalExpansionClaimIds]
      : undefined;
  const generationClaimIds =
    mode === "validated_claim_expansion"
      ? [...new Set([...(required ?? []), ...(optional ?? [])])]
      : factualSectionClaimIds;
  return {
    draft: canonicalDraft,
    narration: finalNarration,
    wordCount: finalWordCount,
    factualSectionClaimIds,
    generationClaimIds,
    requiredExpansionClaimIds: required,
    acceptedOptionalExpansionClaimIds: optional,
  };
}
function buildExpansionRepairFeedback({ candidateId, draftOrdinal, spine, draft, reason, message }) {
  const owners = allocateScriptNarrativeClaimOwners(spine);
  const sections = sectionList(draft);
  const context = `Candidate ${candidateId}, draft ${draftOrdinal}, spine ${spine.id}; selected claim scope: ${spine.selectedClaimIds.join(", ")}. `;
  const locations = (claimId) => sections
    .filter((section) => section.supportingClaimIds.includes(claimId))
    .map((section) => section === draft.hook ? "hook" : section === draft.closing ? "closing" : `body/${section.purpose || section.id}`);
  if (reason === "expansion_claim_coverage_failure") {
    const missing = owners.filter((owner) => locations(owner.claimId).length === 0);
    const repeated = owners.filter((owner) => locations(owner.claimId).length > 1);
    return `${context}${[
      ...missing.map((owner) => `Missing annotation ${owner.claimId}; required owner ${owner.section}. A section ID is not a supportingClaimIds annotation. If that section already states the supported proposition, bind it once there; otherwise write one supported proposition there.`),
      ...repeated.map((owner) => `Duplicate ${owner.claimId} in ${locations(owner.claimId).join(" and ")}; required owner ${owner.section}. Keep one grounded proposition in its owner section and remove the repeated factual sentence from the other section. Do not merely hide its claim ID.`),
    ].join(" ")} Preserve every selected claim, its evidence scope, and the hook. Do not invent replacement facts or relationships.`.slice(0, 1200);
  }
  if (reason === "expansion_claim_ownership_failure") {
    const violations = findScriptNarrativeOwnershipViolations(draft, spine);
    return `${context}${violations.map((item) => `${item.claimId}: expected ${item.expectedSection}, observed ${item.actualSections.join(" and ") || "missing"}.`).join(" ")} Move the supported proposition and its annotation together into the planned section; do not leave a duplicate factual sentence behind or invent replacement facts.`.slice(0, 1200);
  }
  if (reason === "unsupported_relationship" || reason === "unsupported_design_intent") {
    const offending = sections.find((section) => message.endsWith(`in section ${section.id}`) || message.endsWith(`in ${section.id}`));
    return `${context}${offending ? `Rejected ${offending.purpose || offending.id} (${offending.supportingClaimIds.join(", ")}): ${offending.text.slice(0, 180)}. ` : ""}${message.slice(0, 400)}. Rewrite only the offending proposition within its cited evidence. Remove unsupported causal links, implementation claims, or design intent without inventing another fact.`.slice(0, 1200);
  }
  return null;
}
async function runScriptGenerationStage(db, jobId, deps = {}) {
  const job = getJobById(db, jobId);
  if (
    !job ||
    job.status !== "running" ||
    job.current_stage !== "script_generation"
  )
    throw new Error("Job must be running at script_generation");
  const durationPolicy = getScriptDurationPolicy(job.content_type);
  const durationConfig = getScriptDurationConfig(job.content_type);
  const runs = db
    .prepare(
      "SELECT id,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running' ORDER BY rowid DESC",
    )
    .all(jobId);
  if (runs.length !== 1)
    throw new Error(
      runs.length
        ? "Multiple active script_generation stage runs"
        : "No active script_generation stage run",
    );
  const stage = runs[0];
  const executionId = randomUUID();
  let optimizedCandidateValidationDiagnostics = null;
  let optimizedCandidateSnapshotDiagnostics = null;
  let optionalExpansionOutcomeDiagnostics = null;
  let reworkDiagnostics = null;
  let previousSelected = null;
  let boundContext = null;
  let failingDraftDiagnostics = null;
  let failingSegmentDiagnostics = null;
  let sectionValidationDiagnostics = [];
  let wordingDiffDiagnostics = [];
  try {
    if (stage.output_json) {
      try {
        const output = assertScriptGenerationOutput(
          db,
          jobId,
          stage.output_json,
          stage.id,
        );
        return {
          status: "completed",
          output,
          job: advancePipelineStage(db, jobId),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failedJob = failCurrentStage(
          db,
          jobId,
          `Persisted script_generation output is invalid: ${message}`,
        );
        return { status: "failed", error: message, job: failedJob };
      }
    }
    const bound = boundValidation(db, jobId, stage.id);
    boundContext = bound;
    const { validation } = bound;
    const allowed = validation.scriptEvidence.claims;
    previousSelected =
      bound.previousScriptOutput?.optimization?.scriptCandidates?.find(
        (candidate) =>
          candidate.id ===
          bound.previousScriptOutput?.optimization?.selectedScriptCandidateId,
      ) ??
      bound.previousScriptOutput?.optimization?.scriptCandidates?.[0] ??
      null;
    reworkDiagnostics = {
      previousScriptStageRunId:
        bound.previousScriptGenerationStageRunId ?? null,
      currentScriptStageRunId: stage.id,
      previousSelectedScriptCandidateId:
        bound.previousScriptOutput?.optimization?.selectedScriptCandidateId ??
        null,
      previousGenerationMode: previousSelected?.generationMode ?? null,
      previousGenerationClaimIds: [
        ...(previousSelected?.generationClaimIds ?? []),
      ],
      previousRequiredExpansionClaimIds: [
        ...(previousSelected?.requiredExpansionClaimIds ?? []),
      ],
      previousAcceptedOptionalExpansionClaimIds: [
        ...(previousSelected?.acceptedOptionalExpansionClaimIds ?? []),
      ],
      derivedReworkMode: bound.reworkMode ?? null,
      reworkModeReason: bound.reworkMode
        ? "bound_previous_script_approval_rejection"
        : "initial_script_generation",
      rejectionNote: bound.editorialFeedback ?? null,
    };
    const generate = deps.generate;
    const generateHookBase =
      deps.generateHook ??
      (generate
        ? async (input) => {
            const value = await generate(input);
            const generatedDraft = value?.draft;
            const generatedHook = generatedDraft?.hook;
            return {
              hook: {
                modelId: generatedHook?.id,
                slot: input.hookSlot ?? "open_question",
                text: generatedHook?.text,
                supportingClaimIds: generatedHook?.supportingClaimIds,
              },
              draft: generatedDraft,
              provider: value?.provider,
              model: value?.model,
              generationTokensPerSecond: value?.generationTokensPerSecond,
            };
          }
        : defaultGenerateHook);
    const generateHook = (input) => withDefaultProviderSubstage("hook_proposal", () => generateHookBase(input));
    const generateScriptBase = deps.generateScript ?? defaultGenerateScript;
    const generateScript = (input) => withDefaultProviderSubstage("script_draft", () => generateScriptBase(input));
    const generateEditorialBase =
      deps.generateEditorial ?? defaultGenerateEditorial;
    const generateEditorial = (input) => withDefaultProviderSubstage("script_editorial", () => generateEditorialBase(input));
    const generateRestatementBase =
      deps.generateRestatement ?? defaultGenerateRestatement;
    const generateRestatement = (input) => withDefaultProviderSubstage("script_repair", () => generateRestatementBase(input));
    const reviewBase = deps.review ?? defaultReview;
    const review = (text, evidence) => withDefaultProviderSubstage("script_grounding", () => reviewBase(text, evidence));
    let failure = null;
    let final;
    const maxAttempts =
      deps.maxAttempts ?? SCRIPT_GENERATION_CONFIG.maxAttempts;
    let reworkLineageReuse = {
      reworkMode: bound.reworkMode,
      attempted:
        bound.reworkMode === "editorial_script_rework" ||
        bound.reworkMode === "validated_claim_expansion",
      reused: false,
      previousScriptGenerationStageRunId:
        bound.previousScriptGenerationStageRunId ?? null,
      previousSelectedScriptCandidateId:
        bound.previousScriptOutput?.optimization?.selectedScriptCandidateId ??
        null,
      previousHookCandidateId: null,
      generationClaimIds: [],
      fallbackToHookOptimization: false,
      rejectionReason: null,
      mutableDraftDiscarded: false,
      reusedHookCount: 0,
      freshHookGenerationCount: 0,
      reusedGenerationClaimIds: [],
      selectedValidatedClaimIds: [],
      availableScriptSafeClaimIds:
        bound.reworkMode === "validated_claim_expansion"
          ? allowed.map((claim) => claim.claimId)
          : [],
      reusedLockedFact: [],
      excludedEditorialTextCount: 0,
      excludedRestatementTextCount: 0,
      factualReserveSkipped: false,
      reserveSkipReason: null,
    };
    if (!deps.generate || deps.optimize) {
      const candidates = [];
      const eligiblePool = [];
      const ledger = [];
      const scriptLedger = [];
      const narrativePlansByCandidateId = new Map();
      const seenHooks = new Set();
      const seenModelIds = new Set();
      const seenHookFingerprints = new Set();
      const seenHookTexts = [];
      const attemptedProposalClaimIds = new Set();
      let rawHookCount = 0;
      let structurallyValidHookCount = 0;
      let newStructurallyValidCount = 0;
      let uniqueHookCount = 0;
      let duplicateCount = 0;
      let duplicateStreak = 0;
      let lastFailureReason = null;
      const rejectionReasons = new Set();
      const generationTelemetry = [];
      const rejected = {};
      const reject = __name((reason) => {
        rejected[reason] = (rejected[reason] ?? 0) + 1;
        rejectionReasons.add(reason);
        lastFailureReason = reason;
      }, "reject");
      const record = __name((decision) => ledger.push(decision), "record");
      const recordScript = __name(
        (decision) => scriptLedger.push({
          ...decision,
          ...(narrativePlansByCandidateId.has(decision.candidateId)
            ? {
                narrativeSpine: narrativePlansByCandidateId.get(decision.candidateId),
                claimOwnership: allocateScriptNarrativeClaimOwners(
                  narrativePlansByCandidateId.get(decision.candidateId),
                ),
              }
            : {}),
        }),
        "recordScript",
      );
      let scriptDraftFailures = 0;
      const diagnostics = __name(() => {
        const structuralDecisions = ledger.filter(
          (d) => d.structurallyValid === true,
        );
        const structural = structuralDecisions.length;
        const duplicate = structuralDecisions.filter(
          (d) => d.duplicate === true,
        ).length;
        const unique = structural - duplicate;
        const eligible = structuralDecisions.filter(
          (d) => d.eligible === true,
        ).length;
        const rejectedUnique = ledger.filter(
          (d) =>
            d.structurallyValid === true &&
            d.duplicate === false &&
            d.eligible === false,
        );
        const duplicateDispositions = new Set([
          "exact_duplicate",
          "near_duplicate",
        ]);
        const eligibleDispositions = new Set([
          "eligible_factual",
          "eligible_rhetorical",
        ]);
        const inconsistentDecisions = ledger.filter((d) => {
          const isDuplicateDisposition = duplicateDispositions.has(
            d.terminalDisposition,
          );
          const isEligibleDisposition = eligibleDispositions.has(
            d.terminalDisposition,
          );
          return (
            (isDuplicateDisposition &&
              (d.structurallyValid !== true ||
                d.duplicate !== true ||
                d.eligible === true)) ||
            (d.duplicate === true && !isDuplicateDisposition) ||
            (d.eligible === true &&
              (d.structurallyValid !== true ||
                d.duplicate === true ||
                !isEligibleDisposition)) ||
            (isEligibleDisposition && d.eligible !== true)
          );
        });
        const rejectedCounts = {};
        for (const d of rejectedUnique)
          rejectedCounts[d.terminalDisposition] =
            (rejectedCounts[d.terminalDisposition] ?? 0) + 1;
        if (
          inconsistentDecisions.length > 0 ||
          structural !== duplicate + eligible + rejectedUnique.length
        ) {
          const compactDecision = (d) => ({
            candidateId: d.candidateId ?? null,
            candidateText:
              typeof d.text === "string" ? d.text.slice(0, 600) : null,
            hookClaimIds: Array.isArray(d.hookClaimIds)
              ? d.hookClaimIds.slice(0, 16)
              : [],
            score: d.score ?? null,
            claimIdsSupplied: allowed.map((claim) => claim.claimId).slice(0, 32),
            claimIdsActuallyCited: Array.isArray(d.hookClaimIds)
              ? d.hookClaimIds.slice(0, 16)
              : [],
            slot: d.slot ?? d.requestedSlot ?? null,
            round: d.round ?? d.generationRound ?? null,
            structurallyValid: d.structurallyValid === true,
            duplicate: d.duplicate === true,
            eligible: d.eligible === true,
            terminalDisposition: d.terminalDisposition ?? null,
            rejectionReason:
              typeof d.rejectionReason === "string"
                ? d.rejectionReason.slice(0, 240)
                : null,
          });
          const snapshot = {
            version: 1,
            expected: {
              structuralCandidatesPartitionedIntoDuplicateEligibleRejected: structural,
              duplicateFlagMatchesDisposition: true,
              eligibleFlagMatchesDisposition: true,
            },
            actual: {
              decisionCount: ledger.length,
              rawCandidateCount: rawHookCount,
              parsedCandidateCount: structural,
              duplicateCount: duplicate,
              uniqueCount: unique,
              eligibleCount: eligible,
              rejectedUniqueCount: rejectedUnique.length,
              inconsistentDecisionCount: inconsistentDecisions.length,
              unparsedDecisionCount: ledger.filter(
                (d) => d.structurallyValid !== true,
              ).length,
            },
            rawCandidateCount: rawHookCount,
            parsedCandidateCount: structural,
            duplicateCount: duplicate,
            uniqueCount: unique,
            eligibleCount: eligible,
            rejectedUniqueCount: rejectedUnique.length,
            pendingUnresolvedCandidateCount: Math.max(
              0,
              rawHookCount - ledger.length,
            ),
            decisions: ledger.slice(-24).map(compactDecision),
            eligibleHookScores: eligiblePool.slice(-24).map((hook) => ({
              candidateId: hook.id,
              finalScore: hook.hookScore?.finalScore ?? null,
              dimensions: hook.hookScore?.dimensions ?? null,
              penalties: hook.hookScore?.penalties ?? [],
            })),
            inconsistentCandidateIds: inconsistentDecisions
              .slice(0, 24)
              .map((decision) => decision.candidateId ?? null),
            generationTelemetry: generationTelemetry.slice(-12).map((item) => ({
              round: item.round ?? null,
              generationReason: item.generationReason ?? null,
              requestedSlot: item.requestedSlot ?? null,
              requestedCount: item.requestedCount ?? null,
              existingEligible: item.existingEligible ?? null,
              authorizedClaimId: item.authorizedClaimId ?? null,
              refillTriggerReason: item.refillTriggerReason ?? null,
              rejectionCategories: (item.rejectionCategories ?? []).slice(0, 24),
            })),
          };
          assertHookDecisionLedgerConsistent(ledger, snapshot);
        }
        const grounded = scriptLedger.filter(
          (d) => d.terminalDisposition === "eligible_grounded",
        ).length;
        const scriptStructural = scriptLedger.filter(
          (d) => d.structurallyValid,
        ).length;
        const scriptRejected = scriptLedger.filter(
          (d) =>
            d.structurallyValid &&
            d.terminalDisposition !== "eligible_grounded",
        ).length;
        if (scriptStructural !== grounded + scriptRejected)
          throw new Error("Script decision ledger accounting invariant failed");
        const reusedLineage = (d) => d.reusedLineage === true;
        const freshHookCount = ledger.filter((d) => !reusedLineage(d)).length;
        const reusedHookCount = ledger.filter(reusedLineage).length;
        return {
          rawGenerated: freshHookCount,
          freshHooksGenerated: freshHookCount,
          reusedHooks: reusedHookCount,
          totalHookCandidateCount: ledger.length,
          structurallyValid: structural,
          newStructurallyValid: unique,
          unique,
          eligible,
          duplicates: duplicate,
          rejected: rejectedCounts,
          decisions: [...ledger],
          scriptDraftFailures,
          scriptDraftsAttempted: scriptLedger.length,
          assembledCandidateAttempts: scriptLedger.filter(
            (d) => d.candidateCreated !== false && d.assemblyExecuted === true,
          ).length,
          componentRepairAttempts: scriptLedger.filter(
            (d) => d.candidateCreated === false,
          ).length,
          structurallyValidScriptDrafts: scriptStructural,
          groundedScripts: grounded,
          rejectedScriptDrafts: scriptRejected,
          scriptDecisions: [...scriptLedger],
          generationTelemetry: [...generationTelemetry],
          initialGenerated: generationTelemetry.filter(
            (item) => item.generationReason === "initial",
          ).length,
          initialEligible: ledger.filter(
            (d) => d.generationReason === "initial" && d.eligible,
          ).length,
          refillGenerated: generationTelemetry.filter(
            (item) => item.generationReason !== "initial",
          ).length,
          refillEligible: ledger.filter(
            (d) => d.generationReason !== "initial" && d.eligible,
          ).length,
          eligibilityYield: unique ? eligible / unique : 0,
          slotMetrics: Object.fromEntries(
            [...new Set(ledger.map((d) => d.slot))].map((slot) => [
              slot,
              {
                generated: ledger.filter((d) => d.slot === slot).length,
                eligible: ledger.filter((d) => d.slot === slot && d.eligible)
                  .length,
                rejected: ledger.filter((d) => d.slot === slot && !d.eligible)
                  .length,
              },
            ]),
          ),
          eligibleHookScores: eligiblePool.map((hook) => ({
            candidateId: hook.id,
            finalScore: hook.hookScore?.finalScore ?? null,
            dimensions: hook.hookScore?.dimensions ?? null,
            penalties: hook.hookScore?.penalties ?? [],
          })),
          hookDecisionLedgerSummary: {
            decisionCount: ledger.length,
            rawCandidateCount: rawHookCount,
            parsedCandidateCount: structural,
            duplicateCount: duplicate,
            uniqueCount: unique,
            eligibleCount: eligible,
            rejectedUniqueCount: rejectedUnique.length,
            unparsedCandidateCount: ledger.filter((d) => d.structurallyValid !== true).length,
            unresolvedCandidateCount: Math.max(0, rawHookCount - ledger.length),
            structuralPartitionPassed: structural === duplicate + eligible + rejectedUnique.length,
            allCandidatesAccounted: ledger.length === rawHookCount,
            dispositionFlagsConsistent: inconsistentDecisions.length === 0,
          },
        };
      }, "diagnostics");
      let reusedLineageHooks = [];
      if (reworkLineageReuse.attempted) {
        try {
          const previous = bound.previousScriptOutput;
          const scripts = Array.isArray(
            previous?.optimization?.scriptCandidates,
          )
            ? previous.optimization.scriptCandidates.filter(
                (candidate) =>
                  candidate && candidate.editoriallyEligible !== false,
              )
            : [];
          if (scripts.length < SCRIPT_GENERATION_CONFIG.hookShortlistCount)
            throw new Error(
              "previous script lineage has too few eligible candidates",
            );
          for (const script of scripts) {
            const hookId = String(script.hookCandidateId ?? "");
            const expansionLineage =
              bound.reworkMode === "validated_claim_expansion";
            const expansionBinding = expansionLineage
              ? validatePreviousExpansionLineage(script, allowed)
              : null;
            const requiredIds = expansionBinding?.required ?? [
              ...(script.requiredExpansionClaimIds ?? []),
            ];
            const optionalIds = expansionBinding?.optional ?? [
              ...(script.acceptedOptionalExpansionClaimIds ?? []),
            ];
            const ids = expansionLineage
              ? [
                  ...(expansionBinding?.generationClaimIds ??
                    buildFrozenExpansionClaimIds(
                      requiredIds.length
                        ? requiredIds
                        : (script.generationClaimIds ?? []),
                      optionalIds,
                    )),
                ]
              : [...(script.generationClaimIds ?? [])];
            const previousSectionsForBinding = [
              ...(script.content?.body ?? []),
              script.content?.closing,
            ].filter(Boolean);
            const sectionClaimIds = [
              ...new Set(
                previousSectionsForBinding.flatMap(
                  (section) => section.supportingClaimIds ?? [],
                ),
              ),
            ];
            if (
              !hookId ||
              (!expansionLineage && ids.length !== 1) ||
              (expansionLineage &&
                (requiredIds.length === 0 ||
                  ids.length < requiredIds.length ||
                  ids.some(
                    (id) => !allowed.some((claim) => claim.claimId === id),
                  ) ||
                  [...new Set(sectionClaimIds)].sort().join(",") !==
                    [...new Set(ids)].sort().join(","))) ||
              (!expansionLineage &&
                !allowed.some((claim) => claim.claimId === ids[0]))
            )
              throw new Error(
                "previous script lineage claim binding is invalid",
              );
            const persistedLockedFact = script.lockedFact;
            if (
              !expansionLineage &&
              (!persistedLockedFact ||
                persistedLockedFact.generationClaimId !== ids[0] ||
                !String(persistedLockedFact.text ?? "").trim())
            )
              throw new Error(
                "previous script locked factual nucleus is invalid",
              );
            const previousHook = script.content?.hook;
            const hookResult =
              ScriptDraftSchema.shape.hook.safeParse(previousHook);
            if (!hookResult.success)
              throw new Error("previous script lineage hook is invalid");
            const validatedPreviousHook = hookResult.data;
            const previousContentSections = [
              ...(script.content?.body ?? []),
            ].filter(
              (section) => section && section.supportingClaimIds?.length > 0,
            );
            const minimalDraft = {
              hook: validatedPreviousHook,
              body:
                bound.reworkMode === "validated_claim_expansion"
                  ? previousContentSections.map((section) => ({
                      ...section,
                      supportingClaimIds: [
                        ...(section.supportingClaimIds ?? []),
                      ],
                    }))
                  : [],
              closing: {
                id: "section-closing",
                text: "",
                purpose: "editorial closing",
                supportingClaimIds: [],
              },
            };
            const hookMeta = (previous.optimization.hookCandidates ?? []).find(
              (item) => item.id === hookId,
            );
            const hookClaimIds = [
              ...(validatedPreviousHook.supportingClaimIds ?? []),
            ];
            if (
              !expansionLineage &&
              (hookClaimIds.length > 1 ||
                hookClaimIds.some((id) => id !== ids[0]))
            )
              throw new Error("previous script hook claim binding is invalid");
            const previousSections = [
              ...(script.content?.body ?? []),
              script.content?.closing,
            ].filter(Boolean);
            const previousRestatements = previousSections
              .filter(
                (section) =>
                  section.supportingClaimIds?.length === 1 &&
                  section.supportingClaimIds[0] === ids[0] &&
                  String(section.text ?? "").trim() !==
                    String(persistedLockedFact.text).trim(),
              )
              .map((section) => String(section.text ?? "").trim())
              .filter(Boolean);
            const hook = {
              id: hookId,
              draft: minimalDraft,
              hookScore: hookMeta
                ? {
                    dimensions: hookMeta.dimensionScores ?? {},
                    penalties: hookMeta.penalties ?? [],
                    finalScore: hookMeta.finalScore ?? 0,
                  }
                : calculateHookScore(validatedPreviousHook.text),
              hookReviews: new Map(),
              hookOnly: true,
              reworkLineage: true,
              reusedGenerationClaimIds: ids,
              reworkMode: bound.reworkMode,
              reworkExpansionClaimIds: expansionLineage ? requiredIds : ids,
              reworkFrozenExpansionClaimIds: expansionLineage ? ids : ids,
              reworkAcceptedOptionalExpansionClaimIds: expansionLineage
                ? optionalIds
                : [],
              reusedLockedFact: {
                text: String(
                  persistedLockedFact?.text ??
                    allowed.find((claim) => claim.claimId === ids[0])?.evidence
                      ?.text ??
                    "",
                ),
                generationClaimId: ids[0],
                normalizedText: String(persistedLockedFact.text)
                  .toLowerCase()
                  .replace(/\s+/gu, " ")
                  .trim(),
                evidenceFingerprint: (
                  allowed.find((claim) => claim.claimId === ids[0])?.evidence
                    ?.text ??
                  persistedLockedFact?.text ??
                  ""
                )
                  .toLowerCase()
                  .replace(/\s+/gu, " ")
                  .trim(),
                validatedFactKey: ids[0] + "|" + hookId,
                atomicValidationPassed: true,
              },
              reworkExcludedRestatementTexts: previousRestatements,
              reworkPreviousFactualSections: previousContentSections,
              reworkTargetedClaimIds: [...(bound.reworkTargetedClaimIds ?? [])],
              reworkTargetProvenance: [...(bound.reworkTargetProvenance ?? [])],
              provider: previous.generation?.provider ?? "rework",
              model: previous.generation?.model ?? "rework",
              rate: previous.generation?.generationTokensPerSecond ?? null,
              reusedFromScriptCandidateId: script.hookCandidateId,
              previousMutableSectionCount: previousSections.length,
            };
            reusedLineageHooks.push(hook);
            eligiblePool.push(hook);
            ledger.push({
              candidateId: hookId,
              structurallyValid: true,
              duplicate: false,
              eligible: true,
              terminalDisposition:
                hookClaimIds.length === 1
                  ? "eligible_factual"
                  : "eligible_rhetorical",
              slot: "reused_editorial_rework",
              generationReason:
                bound.reworkMode === "validated_claim_expansion"
                  ? "validated_claim_expansion_reuse"
                  : "editorial_script_rework",
              reusedLineage: true,
              reworkMode: bound.reworkMode,
              selectedExpansionClaimIds:
                bound.reworkMode === "validated_claim_expansion"
                  ? (hook.reworkExpansionClaimIds ?? [])
                  : [],
              generatedSectionBindings: [],
              groundingFailure: null,
              hookClaimIds,
            });
          }
          if (
            reusedLineageHooks.length <
            SCRIPT_GENERATION_CONFIG.hookShortlistCount
          )
            throw new Error(
              "previous script lineage did not provide enough hooks",
            );
          reworkLineageReuse.reused = true;
          reworkLineageReuse.mutableDraftDiscarded = true;
          reworkLineageReuse.reusedHookCount = reusedLineageHooks.length;
          reworkLineageReuse.freshHookGenerationCount = 0;
          reworkLineageReuse.previousHookCandidateId = reusedLineageHooks[0].id;
          reworkLineageReuse.generationClaimIds =
            bound.reworkMode === "validated_claim_expansion"
              ? [
                  ...new Set(
                    reusedLineageHooks.flatMap(
                      (hook) => hook.reusedGenerationClaimIds ?? [],
                    ),
                  ),
                ]
              : reusedLineageHooks.map(
                  (hook) => hook.reusedGenerationClaimIds[0],
                );
          reworkLineageReuse.reworkMode = bound.reworkMode;
          reworkLineageReuse.reusedGenerationClaimIds = [
            ...reworkLineageReuse.generationClaimIds,
          ];
          reworkLineageReuse.availableScriptSafeClaimIds = allowed.map(
            (claim) => claim.claimId,
          );
          reworkLineageReuse.selectedValidatedClaimIds = [
            ...new Set(
              reusedLineageHooks.flatMap((hook) =>
                bound.reworkMode === "validated_claim_expansion"
                  ? (hook.reusedGenerationClaimIds ?? [])
                  : (hook.reworkExpansionClaimIds ??
                    hook.reusedGenerationClaimIds ??
                    []),
              ),
            ),
          ];
          reworkLineageReuse.reusedLockedFact = reusedLineageHooks.map(
            (hook) => hook.reusedLockedFact.text,
          );
          reworkLineageReuse.excludedRestatementTextCount =
            reusedLineageHooks.reduce(
              (n, hook) => n + hook.reworkExcludedRestatementTexts.length,
              0,
            );
          reworkLineageReuse.excludedEditorialTextCount =
            bound.reworkExcludedEditorialTexts?.length ?? 0;
        } catch (error) {
          reworkLineageReuse.rejectionReason =
            error instanceof Error ? error.message : String(error);
          if (bound.reworkMode === "validated_claim_expansion") {
            const lineageFailure =
              /previous script lineage|previous script locked|previous script hook|previous script lineage did not provide/i.test(
                reworkLineageReuse.rejectionReason,
              );
            reworkLineageReuse.fallbackToHookOptimization = false;
            reworkLineageReuse.factualReserveSkipped = true;
            reworkLineageReuse.reserveSkipReason = lineageFailure
              ? "validated_claim_expansion_lineage_invalid"
              : "validated_claim_expansion_rework_preparation_failure";
            throw new Error(
              `${lineageFailure ? "Validated expansion rework lineage invalid" : "validated expansion rework preparation failure"}: ${reworkLineageReuse.rejectionReason}`,
            );
          }
          reworkLineageReuse.fallbackToHookOptimization = true;
          reusedLineageHooks = [];
          eligiblePool.length = 0;
          ledger.length = 0;
        }
      }
      const maxHookCalls = reworkLineageReuse.reused
        ? 0
        : Math.min(
            SCRIPT_GENERATION_CONFIG.hookCandidateCount *
              SCRIPT_GENERATION_CONFIG.maxHookRounds,
            SCRIPT_GENERATION_CONFIG.maxScriptDraftAttempts,
          );
      for (
        let index = 0;
        index < maxHookCalls &&
        (index < HOOK_SLOTS.length ||
          eligiblePool.length < SCRIPT_GENERATION_CONFIG.minimumEligibleHooks);
        index++
      ) {
        rawHookCount++;
        const refill = index >= HOOK_SLOTS.length;
        const refillIndex = index - HOOK_SLOTS.length;
        const generationReason = refill ? "refill" : "initial";
        const hookSlot = refill
          ? REFILL_HOOK_SLOTS[refillIndex % REFILL_HOOK_SLOTS.length]
          : HOOK_SLOTS[index];
        const hookLane =
          hookSlot === "directly_grounded_fact" ? "grounded" : "rhetorical";
        const representedFactualClaimIds = new Set(
          eligiblePool
            .filter((candidate) => candidate.draft.hook.supportingClaimIds.length === 1)
            .map((candidate) => candidate.draft.hook.supportingClaimIds[0]),
        );
        const unattemptedProposals = hookSlot === "directly_grounded_fact"
          ? buildEvidenceConstrainedHookProposals(allowed, {
              attemptedClaimIds: attemptedProposalClaimIds,
              representedClaimIds: representedFactualClaimIds,
            })
          : [];
        const allProposals = hookSlot === "directly_grounded_fact"
          ? buildEvidenceConstrainedHookProposals(allowed)
          : [];
        const selectedProposal = refill ? (unattemptedProposals[0] ?? null) : null;
        const authorizedHookClaim = hookSlot === "directly_grounded_fact"
          ? allowed.find((claim) => claim.claimId === (selectedProposal?.claimId ?? unattemptedProposals[0]?.claimId ?? allProposals[0]?.claimId))
          : undefined;
        if (selectedProposal) attemptedProposalClaimIds.add(selectedProposal.claimId);
        const hookClaims = authorizedHookClaim ? [authorizedHookClaim] : [];
        let generated;
        let hookResult;
        let candidateSource = "model_generated";
        let candidateHookScore = null;
        let currentRefillFeedback = null;
        try {
          const requestedHookCount = refill
            ? Math.max(
                1,
                SCRIPT_GENERATION_CONFIG.minimumEligibleHooks -
                  eligiblePool.length,
              )
            : 1;
          const refillFeedback = refill
            ? `Refill reason(s): ${job.content_type === "short" && eligiblePool.length >= SCRIPT_GENERATION_CONFIG.minimumEligibleHooks && eligiblePool.filter((h) => h.draft.hook.supportingClaimIds.length === 0).length < 2 ? "rhetorical_primary_pool_below_target" : "eligible_pool_below_minimum"}${[...rejectionReasons].length ? `; prior rejections: ${[...rejectionReasons].join(", ")}` : ""}. Generate exactly one fresh hook for the ${hookSlot} slot. ${hookSlot === "directly_grounded_fact" ? `This slot is explicitly scoped to claim ${authorizedHookClaim?.claimId ?? "<none>"}; only that one claim's supplied evidence is authorized. Return exactly that ID in supportingClaimIds, and only if the text is actually entailed by it. Never cite or combine another claim. Do not add mechanisms, causes, scanning or decoding outcomes, physical-damage examples, percentages, or severity quantities absent from that claim.` : "Keep this rhetorical and answer-free: ask about the supplied topic without asserting an outcome or presupposing a mechanism, cause, scan/decode result, physical-damage example, or quantity. Leave the outcome unresolved; do not ask why/how an outcome happens."} Use materially different wording from every excluded hook.`
            : null;
          currentRefillFeedback = refillFeedback;
          generationTelemetry.push({
            round: index + 1,
            generationReason,
            requestedSlot: hookSlot,
            requestedCount: requestedHookCount,
            existingEligible: eligiblePool.length,
            missingEligible: Math.max(
              0,
              SCRIPT_GENERATION_CONFIG.minimumEligibleHooks -
                eligiblePool.length,
            ),
            seenExclusions: seenHookTexts.length,
            rejectionCategories: [...rejectionReasons],
            refillTriggerReason: refill ? lastFailureReason : null,
            refillFeedback,
            rhetoricalFirst: refill,
            requestedDirectFact: hookSlot === "directly_grounded_fact",
            authorizedClaimId: authorizedHookClaim?.claimId ?? null,
          });
          if (selectedProposal && authorizedHookClaim) {
            candidateSource = "evidence_constrained_proposal";
            hookResult = {
              hook: {
                modelId: selectedProposal.proposalId,
                slot: hookSlot,
                text: selectedProposal.text,
                supportingClaimIds: [selectedProposal.claimId],
              },
              provider: "application",
              model: "validated_claim_evidence",
              generationTokensPerSecond: null,
            };
          } else {
            const fallbackProposal = authorizedHookClaim
              ? allProposals.find((proposal) => proposal.claimId === authorizedHookClaim.claimId)
              : null;
            hookResult = await generateHook({
              topic: job.topic,
              contentType: job.content_type,
              claims: hookClaims,
              authorizedHookClaimId: authorizedHookClaim?.claimId,
              hookProposal: fallbackProposal?.text ?? null,
              attempt: index + 1,
              failure: refillFeedback,
              editorialFeedback: null,
              requestedHookCount,
              excludeHookTexts: seenHookTexts,
              hookLane,
              hookSlot,
            });
          }
          const hookResultParsed = HookCandidateSchema.safeParse(
            hookResult.hook,
          );
          if (!hookResultParsed.success) {
            reject("structural_invalid");
            record({
              candidateId: `raw-${index + 1}`,
              round: index + 1,
              slot: hookSlot,
              generationRound: index + 1,
              generationReason,
              requestedSlot: hookSlot,
              authorizedClaimId: authorizedHookClaim?.claimId ?? null,
              refillTriggerReason: refill ? lastFailureReason : null,
              refillFeedback: currentRefillFeedback,
              structurallyValid: false,
              duplicate: false,
              eligible: false,
              terminalDisposition: "structural_invalid",
              rejectionReason: hookResultParsed.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`).join("; ").slice(0, 240),
              candidateSource,
              proposalClaimId: selectedProposal?.claimId ?? null,
            });
            continue;
          }
          structurallyValidHookCount++;
          const hookCandidate = hookResultParsed.data;
          const applicationHookId = `hook-${index + 1}`;
          const legacyDraft = hookResult.draft;
          const draft = legacyDraft ?? {
            hook: {
              id: applicationHookId,
              text: hookCandidate.text,
              purpose: "hook",
              supportingClaimIds: hookCandidate.supportingClaimIds,
            },
            body: [
              {
                id: `${applicationHookId}-body`,
                text: "",
                purpose: "body",
                supportingClaimIds: [],
              },
            ],
            closing: {
              id: `${applicationHookId}-closing`,
              text: "",
              purpose: "closing",
              supportingClaimIds: [],
            },
          };
          draft.hook = {
            ...draft.hook,
            id: applicationHookId,
            text: hookCandidate.text,
            supportingClaimIds: hookCandidate.supportingClaimIds,
          };
          const preliminaryHookText = draft.hook.text.trim().toLowerCase();
          const fingerprint = preliminaryHookText.replace(/\s+/gu, " ").trim();
          const duplicateDisposition = classifyHookDuplicate(draft.hook.text, seenHookTexts);
          const textAlreadySeen = duplicateDisposition === "exact_duplicate";
          const modelIdCollision = seenModelIds.has(hookCandidate.modelId);
          const duplicate = textAlreadySeen;
          const nearDuplicate = duplicateDisposition === "near_duplicate";
          if (!textAlreadySeen) {
            newStructurallyValidCount++;
            seenHookFingerprints.add(fingerprint);
            seenHooks.add(preliminaryHookText);
            seenHookTexts.push(draft.hook.text);
          }
          seenModelIds.add(hookCandidate.modelId);
          if (duplicate || nearDuplicate) {
            duplicateCount++;
            duplicateStreak++;
            const disposition = nearDuplicate
              ? "near_duplicate"
              : "exact_duplicate";
            reject(disposition);
            record({
              candidateId: `hook-${index + 1}`,
              round: index + 1,
              slot: hookSlot,
              generationRound: index + 1,
              generationReason,
              requestedSlot: hookSlot,
              authorizedClaimId: authorizedHookClaim?.claimId ?? null,
              refillTriggerReason: refill ? lastFailureReason : null,
              refillFeedback: currentRefillFeedback,
              structurallyValid: true,
              duplicate: true,
              eligible: false,
              terminalDisposition: disposition,
              rejectionReason: disposition,
              candidateSource,
              proposalClaimId: selectedProposal?.claimId ?? null,
              modelId: draft.hook.id,
              modelIdCollision,
              text: draft.hook.text,
            });
            continue;
          }
          duplicateStreak = 0;
          uniqueHookCount++;
          assertHookClaimScope(
            hookCandidate,
            hookSlot,
            authorizedHookClaim?.claimId,
          );
          const hookReviews = new Map();
          for (const claimId of [...new Set(draft.hook.supportingClaimIds)])
            hookReviews.set(
              `${draft.hook.id}:${claimId}`,
              await reviewWithProviderSubstage(review, "hook_grounding",
                draft.hook.text,
                [allowed.find((c) => c.claimId === claimId)].filter(Boolean),
                { hookId: draft.hook.id },
              ),
            );
          let hookDisposition;
          try {
            hookDisposition = validateHookCandidate(
              draft.hook,
              allowed,
              hookReviews,
              hookSlot,
            );
          } catch (error) {
            throw new HookEligibilityError(
              error instanceof Error ? error.message : String(error),
            );
          }
          candidateHookScore = calculateHookScore(draft.hook.text);
          eligiblePool.push({
            id: applicationHookId,
            draft,
            provider: hookResult.provider,
            model: hookResult.model,
            rate: hookResult.generationTokensPerSecond,
            candidateSource,
            proposalClaimId: selectedProposal?.claimId ?? null,
            hookScore: candidateHookScore,
            hookReviews,
            hookOnly: !legacyDraft,
            validatedHookFact:
              hookDisposition === "eligible_factual"
                ? {
                    text: draft.hook.text,
                    claimId: draft.hook.supportingClaimIds[0],
                    normalizedText: draft.hook.text
                      .toLowerCase()
                      .replace(/\s+/gu, " ")
                      .trim(),
                    evidenceFingerprint: (
                      allowed.find(
                        (c) => c.claimId === draft.hook.supportingClaimIds[0],
                      )?.evidence.text ?? ""
                    )
                      .toLowerCase()
                      .replace(/\s+/gu, " ")
                      .trim(),
                    validatedFactKey: `${draft.hook.text.toLowerCase().replace(/\s+/gu, " ").trim()}|${draft.hook.supportingClaimIds[0]}|${bound.researchValidationStageRunId}|${(allowed.find((c) => c.claimId === draft.hook.supportingClaimIds[0])?.evidence.text ?? "").toLowerCase().replace(/\s+/gu, " ").trim()}`,
                    atomicValidationPassed: true,
                  }
                : null,
          });
          record({
            candidateId: applicationHookId,
            round: index + 1,
            slot: hookSlot,
            generationRound: index + 1,
            generationReason,
            requestedSlot: hookSlot,
            authorizedClaimId: authorizedHookClaim?.claimId ?? null,
            refillTriggerReason: refill ? lastFailureReason : null,
            refillFeedback: currentRefillFeedback,
            structurallyValid: true,
            duplicate: false,
            eligible: true,
            terminalDisposition: hookDisposition,
            rejectionReason: null,
            score: candidateHookScore,
            candidateSource,
            proposalClaimId: selectedProposal?.claimId ?? null,
            modelId: hookCandidate.modelId,
            modelIdCollision,
            hookClaimIds: [...draft.hook.supportingClaimIds],
            semanticClass: classifyHookSemantics(draft.hook.text),
            text: draft.hook.text,
          });
        } catch (error) {
          // A programming error is not a failed grounding judgment. Let it
          // reach the stage boundary so its original name, stack, and cause
          // can be durably recorded instead of being flattened into a normal
          // candidate rejection during replenishment.
          if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError) {
            throw error;
          }
          const message =
            error instanceof Error ? error.message : String(error);
          const candidate = hookResult?.hook;
          const hookFailure = error instanceof HookEligibilityError;
          const disposition = hookFailure
            ? hookDispositionForError(message)
            : "grounding_review_failed";
          reject(disposition);
          record({
            candidateId: `hook-${index + 1}`,
            round: index + 1,
            slot: hookSlot,
            generationRound: index + 1,
            generationReason,
            requestedSlot: hookSlot,
            authorizedClaimId: authorizedHookClaim?.claimId ?? null,
            refillTriggerReason: refill ? lastFailureReason : null,
            refillFeedback: currentRefillFeedback,
            structurallyValid: Boolean(candidate),
            duplicate: false,
            eligible: false,
            terminalDisposition: disposition,
            rejectionReason: message.slice(0, 240),
            score: candidateHookScore,
            candidateSource,
            proposalClaimId: selectedProposal?.claimId ?? null,
            ...(candidate
              ? {
                  modelId: candidate.modelId,
                  hookClaimIds: [...candidate.supportingClaimIds],
                  semanticClass: classifyHookSemantics(candidate.text),
                  text: candidate.text,
                }
              : {}),
          });
        }
      }
      const hookMetrics = diagnostics();
      if (
        hookMetrics.eligible < SCRIPT_GENERATION_CONFIG.minimumEligibleHooks
      ) {
        throw new HookOptimizationError(
          `Insufficient eligible hooks after bounded replenishment: ${hookMetrics.eligible}/${SCRIPT_GENERATION_CONFIG.minimumEligibleHooks}`,
          {
            ...hookMetrics,
            scriptDraftsAttempted: 0,
            structurallyValidScriptDrafts: 0,
            groundedScripts: 0,
            rejectedScriptDrafts: 0,
            scriptDecisions: [],
          },
        );
      }
      const preferRhetorical =
        job.content_type === "short" &&
        eligiblePool.filter((h) => h.draft.hook.supportingClaimIds.length === 0)
          .length >= 2;
      const orderedHooks = eligiblePool.sort(
        (a, b) =>
          (preferRhetorical
            ? (a.draft.hook.supportingClaimIds.length ? 1 : 0) -
              (b.draft.hook.supportingClaimIds.length ? 1 : 0)
            : 0) ||
          b.hookScore.finalScore - a.hookScore.finalScore ||
          a.id.localeCompare(b.id),
      );
      if (orderedHooks.length < SCRIPT_GENERATION_CONFIG.hookShortlistCount)
        throw new HookOptimizationError(
          "Hook shortlist invariant failed",
          hookMetrics,
        );
      let replacementAttempts = 0;
      const finalShortlist = orderedHooks
        .slice(0, SCRIPT_GENERATION_CONFIG.hookShortlistCount)
        .map((h) => ({ ...h }));
      if (
        finalShortlist.length !== SCRIPT_GENERATION_CONFIG.hookShortlistCount ||
        finalShortlist.some(
          (h) =>
            !ledger.some(
              (d) =>
                d.candidateId === h.id &&
                d.eligible &&
                ["eligible_rhetorical", "eligible_factual"].includes(
                  d.terminalDisposition,
                ),
            ),
        )
      )
        throw new HookOptimizationError(
          "INTERNAL_SHORTLIST_LINEAGE_INVARIANT",
          hookMetrics,
        );
      hookMetrics.shortlistedHookIds = finalShortlist.map((h) => h.id);
      for (const hook of finalShortlist) {
        const hookCandidateId = hook.id;
        const hookClaimIds = [...hook.draft.hook.supportingClaimIds];
        const reworkExpansionMode = hook.reworkMode === "validated_claim_expansion";
        const reworkClaimIds = reworkExpansionMode
          ? [
              ...new Set(
                hook.reworkFrozenExpansionClaimIds ??
                  hook.reworkExpansionClaimIds ??
                  [],
              ),
            ]
          : hook.reusedGenerationClaimIds?.length
            ? [...hook.reusedGenerationClaimIds]
            : undefined;
        const fullScriptGeneration = Boolean(
          deps.generateScript || (!deps.generate && !deps.generateHook),
        );
        const narrativeSpine = buildScriptNarrativeSpine({
          researchValidationStageRunId: bound.row.id,
          hookCandidateId,
          hookClaimIds,
          claims: allowed,
          ...(reworkClaimIds ? { selectedClaimIds: reworkClaimIds } : {}),
          includeIndependentFact: fullScriptGeneration,
        });
        assertNarrativeSpineMatchesValidation(
          narrativeSpine,
          allowed,
          bound.row.id,
        );
        const spineIds = [...narrativeSpine.selectedClaimIds];
        const claimOwnership = allocateScriptNarrativeClaimOwners(narrativeSpine);
        const expansionMode =
          reworkExpansionMode ||
          (fullScriptGeneration && spineIds.length > 1);
        if (!spineIds.length)
          throw new Error("Script factual spine invariant failed: no selected claims");
        const claimsById = new Map(allowed.map((claim) => [claim.claimId, claim]));
        const generationClaims = spineIds.map((claimId) => claimsById.get(claimId));
        if (generationClaims.some((claim) => !claim))
          throw new Error(
            "Script factual spine claim is not in the bound validation output",
          );
        const orderedGenerationClaims = generationClaims as typeof allowed;
        // Each independent candidate receives only its selected factual spine.
        // The complete validation remains bound to the stage, while a draft
        // cannot opportunistically combine unrelated claims from the full set.
        const scriptEvidenceClaims = orderedGenerationClaims;
        const claimValidationSet = orderedGenerationClaims;
        const repairLimit = hook.hookOnly
          ? (deps.maxAttempts ?? SCRIPT_GENERATION_CONFIG.maxAttempts)
          : 1;
        let scriptFailure = null;
        let hookSucceeded = false;
        let bestGroundedCandidate = null;
        let reworkBaselineDuration = null;
        let reworkDiscourseReference = null;
        for (
          let scriptAttempt = 1;
          scriptAttempt <= repairLimit && !hookSucceeded;
          scriptAttempt++
        ) {
          const repairFailures =
            bestGroundedCandidate?.editorialFailureReasons ?? [];
          const durationRepair =
            repairFailures.includes("editorial_duration_failure") &&
            repairFailures.every(
              (reason) =>
                reason === "editorial_duration_failure" ||
                reason === "editorial_payoff_failure",
            );
          const editorialRepair = Boolean(
            bestGroundedCandidate && repairFailures.length > 0,
          );
          const repairReason = editorialRepair
            ? repairFailures.includes("editorial_redundancy_failure")
              ? "editorial_redundancy_failure"
              : repairFailures.includes("editorial_payoff_failure")
                ? "editorial_payoff_failure"
                : repairFailures.includes("editorial_script_score_failure")
                  ? "editorial_script_score_failure"
                  : repairFailures.includes("editorial_final_score_failure")
                    ? "editorial_final_score_failure"
                    : "editorial_duration_failure"
            : null;
          const repairGuidance = editorialRepair
            ? editorialRepairGuidance(repairFailures)
            : null;
          const repairSourceCandidateId = editorialRepair
            ? (bestGroundedCandidate.candidateId ?? bestGroundedCandidate.id)
            : null;
          const repairSourceDraft = editorialRepair
            ? bestGroundedCandidate.draft
            : null;
          const repairSourceDuration = editorialRepair
            ? calculateScriptQuality(assemble(repairSourceDraft))
                .estimatedDurationSeconds
            : null;
          let durationDeficitBefore = durationRepair
            ? Math.max(
                0,
                durationPolicy.minimumSeconds -
                  (repairSourceDuration ?? 0),
              )
            : 0;
          let draft = durationRepair ? bestGroundedCandidate.draft : hook.draft;
          let parsedModelDraftForDiagnostics = null;
          let draftDiagnosticSource = durationRepair
            ? "prior_grounded_candidate"
            : "application_hook_skeleton";
          let rawWrapperText = "";
          let acceptedWrapper = { transition: "", closing: "" };
          let wrapperFallbackUsed = false;
          let assemblyExecuted = false;
          let scriptAssemblyMode =
            fullScriptGeneration || expansionMode
              ? "generated_multi_claim"
              : "application_locked_fact";
          let wrapperParseStatus = "unknown";
          let wrapperValidationStatus = "unknown";
          let wrapperDisposition = null;
          let wrapperAttemptDiagnostics = [];
          const scriptCandidateId = `script-${hookCandidateId}-attempt-${scriptAttempt}`;
          narrativePlansByCandidateId.set(scriptCandidateId, narrativeSpine);
          const generationClaim = orderedGenerationClaims[0];
          let lockedForCandidate = {
            text: generationClaim.evidence.text,
            generationClaimId: generationClaim.claimId,
            validatedFactKey: `${generationClaim.evidence.text.toLowerCase().replace(/\s+/gu, " ").trim()}|${generationClaim.claimId}|${bound.researchValidationStageRunId}|${generationClaim.evidence.text.toLowerCase().replace(/\s+/gu, " ").trim()}`,
          };
          try {
            if (hook.hookOnly) {
              if (expansionMode && durationRepair) {
                scriptAssemblyMode = "expansion_duration_repair";
              } else if (expansionMode && hook.reworkLineage) {
                scriptAssemblyMode = "generated_multi_claim";
                const priorSlots =
                  hook.reworkPreviousFactualSections ??
                  draft.body.filter(
                    (section) => section.supportingClaimIds?.length > 0,
                  );
                const rewritten = [];
                const wordingDiagnostics = [];
                for (const section of priorSlots) {
                  const claimId = section.supportingClaimIds?.[0];
                  const claim = orderedGenerationClaims.find(
                    (item) => item.claimId === claimId,
                  );
                  if (!claim)
                    throw new Error(
                      `expansion claim slot missing expected=${spineIds.join(",")} registered=${orderedGenerationClaims.map((item) => item.claimId).join(",")} missing=${spineIds.filter((id) => !orderedGenerationClaims.some((item) => item.claimId === id)).join(",")} extra=${orderedGenerationClaims
                        .filter((item) => !spineIds.includes(item.claimId))
                        .map((item) => item.claimId)
                        .join(",")}`,
                    );
                  const targeted = (hook.reworkTargetedClaimIds ?? []).includes(
                    claimId,
                  );
                  let text = section.text;
                  let changed = false;
                  let groundingClassification = "preserved";
                  if (targeted) {
                    let accepted = false;
                    for (let attempt = 1; attempt <= 3; attempt++) {
                      const generatedRestatement = await generateRestatement({
                        claim,
                        claims: [claim],
                        candidateId: scriptCandidateId,
                        hookId: hookCandidateId,
                        draftId: scriptCandidateId,
                        generationClaimId: claimId,
                        role: "expansion_fact",
                        attempt: scriptAttempt,
                        restatementIndex: attempt,
                        failure:
                          attempt === 1
                            ? bound.editorialFeedback
                            : "The previous wording was explicitly rejected. Produce a different natural-English paraphrase while preserving exactly the same supported claim.",
                        rejectionReason: "wording_rewrite_required",
                        excludeEditorialTexts: [
                          section.text,
                          ...(bound.reworkExcludedEditorialTexts ?? []),
                        ]
                          .filter(Boolean)
                          .slice(-8),
                      });
                      const candidateText = String(
                        generatedRestatement?.text ?? "",
                      ).trim();
                      if (
                        !candidateText ||
                        candidateText
                          .toLowerCase()
                          .replace(/\s+/gu, " ")
                          .trim() ===
                          String(section.text)
                            .toLowerCase()
                            .replace(/\s+/gu, " ")
                            .trim()
                      )
                        continue;
                      const slotReview = await review(candidateText, [claim]);
                      if (slotReview.classification === "supported") {
                        text = candidateText;
                        changed = true;
                        accepted = true;
                        groundingClassification = "supported";
                        break;
                      }
                    }
                    if (!accepted)
                      throw new Error("rejected_wording_unchanged");
                  }
                  rewritten.push({
                    ...section,
                    text,
                    supportingClaimIds: [claimId],
                  });
                  wordingDiagnostics.push({
                    claimId,
                    previousText: section.text,
                    currentText: text,
                    targetedByRejection: targeted,
                    targetSource:
                      (hook.reworkTargetProvenance ?? []).find(
                        (item) => item.claimId === claimId,
                      )?.targetSource ?? null,
                    targetSourceApprovalId:
                      (hook.reworkTargetProvenance ?? []).find(
                        (item) => item.claimId === claimId,
                      )?.targetSourceApprovalId ?? null,
                    targetSourceAttempt:
                      (hook.reworkTargetProvenance ?? []).find(
                        (item) => item.claimId === claimId,
                      )?.targetSourceAttempt ?? null,
                    targetReason:
                      (hook.reworkTargetProvenance ?? []).find(
                        (item) => item.claimId === claimId,
                      )?.targetReason ?? null,
                    changed,
                    groundingPassed:
                      groundingClassification === "supported" ||
                      groundingClassification === "preserved",
                  });
                }
                draft = {
                  hook: draft.hook,
                  body: rewritten,
                  closing: {
                    id: "section-expansion-closing",
                    text: "",
                    purpose: "closing",
                    supportingClaimIds: [],
                  },
                };
                hook.wordingDiagnostics = wordingDiagnostics;
                hook.expansionSlotDiagnostics = wordingDiagnostics;
              } else if (expansionMode && !fullScriptGeneration) {
                const expansionSlotDiagnostics = [];
                const expansionSections = [];
                for (
                  let slotIndex = 0;
                  slotIndex < spineIds.length;
                  slotIndex++
                ) {
                  const claim = orderedGenerationClaims.find(
                    (item) => item.claimId === spineIds[slotIndex],
                  );
                  if (!claim) throw new Error("expansion claim slot missing");
                  let generatedText = "";
                  let groundingClassification = "fallback_exact_evidence";
                  let retryCount = 0;
                  let usedExactEvidenceFallback = true;
                  for (let attempt = 1; attempt <= 2; attempt++) {
                    retryCount = attempt;
                    try {
                      const generatedRestatement = await generateRestatement({
                        claim,
                        claims: [claim],
                        candidateId: scriptCandidateId,
                        hookId: hookCandidateId,
                        draftId: scriptCandidateId,
                        generationClaimId: claim.claimId,
                        role: "expansion_fact",
                        attempt: scriptAttempt,
                        restatementIndex: slotIndex,
                        failure:
                          attempt > 1
                            ? "Rewrite only this evidence claim as one close spoken sentence. Preserve subject, predicate, conditions, numbers, units, levels, and qualifiers. Do not add read, scan, decode, work, function, design, cause, or broader outcome predicates."
                            : null,
                        rejectionReason: null,
                      });
                      const candidateText = String(
                        generatedRestatement?.text ?? "",
                      ).trim();
                      if (!candidateText) continue;
                      const slotReview = await review(candidateText, [claim]);
                      if (slotReview.classification === "supported") {
                        generatedText = candidateText;
                        groundingClassification = slotReview.classification;
                        usedExactEvidenceFallback = false;
                        break;
                      }
                    } catch (error) {
                      if (attempt === 2)
                        groundingClassification = "fallback_exact_evidence";
                    }
                  }
                  if (!generatedText) generatedText = claim.evidence.text;
                  const section = {
                    id: `section-expansion-fact-${slotIndex + 1}`,
                    text: generatedText,
                    purpose: "validated factual expansion",
                    supportingClaimIds: [claim.claimId],
                  };
                  expansionSections.push(section);
                  expansionSlotDiagnostics.push({
                    slotIndex: slotIndex + 1,
                    claimId: claim.claimId,
                    generatedText,
                    finalText: generatedText,
                    usedExactEvidenceFallback,
                    groundingClassification,
                    retryCount,
                  });
                }
                draft = {
                  hook: draft.hook,
                  body: expansionSections,
                  closing: {
                    id: "section-expansion-closing",
                    text: "",
                    purpose: "closing",
                    supportingClaimIds: [],
                  },
                };
                hook.expansionSlotDiagnostics = expansionSlotDiagnostics;
              } else if (
                deps.generateScript || (!deps.generate && !deps.generateHook)
              ) {
                const generatedScript = await generateScript({
                  topic: job.topic,
                  contentType: job.content_type,
                  claims: scriptEvidenceClaims,
                  attempt: scriptAttempt,
                  candidateId: scriptCandidateId,
                  failure: scriptFailure,
                  editorialFeedback: null,
                  editorialRepairGuidance: repairGuidance,
                  hook: draft.hook,
                  generationClaimIds: spineIds,
                  hookClaimIds,
                  scriptEvidenceClaimIds: scriptEvidenceClaims.map(
                    (claim) => claim.claimId,
                  ),
                  claimOwnership,
                  scriptGenerationMode: expansionMode
                    ? "validated_claim_expansion"
                    : "application_locked_fact",
                  requiredExpansionClaimIds: expansionMode ? [...spineIds] : [],
                  narrativeSpine,
                });
                const parsed = ScriptDraftSchema.safeParse(
                  generatedScript.draft,
                );
                if (!parsed.success)
                  throw new Error("script draft structural validation failed");
                // Keep the schema-validated model draft available to failure
                // diagnostics even when the next structural gate rejects it.
                // Previously coverage failures captured the earlier hook-only
                // skeleton because this assignment happened only after coverage.
                draft = parsed.data;
                parsedModelDraftForDiagnostics = parsed.data;
                draftDiagnosticSource = "parsed_model_output";
                if (expansionMode) {
                  // The selected hook is application-owned and replaces the
                  // model's hook later. Coverage must count the hook that will
                  // actually be used, not a model-authored placeholder.
                  let expansionDraft = bindApplicationOwnedHook(
                    parsed.data,
                    hook.draft.hook,
                  );
                  draft = expansionDraft;
                  draftDiagnosticSource = "parsed_model_output_with_application_bound_hook";
                  const initialSections = [
                    expansionDraft.hook,
                    ...expansionDraft.body,
                    expansionDraft.closing,
                  ];
                  const initialFactual = initialSections.filter(
                    (section) => section.supportingClaimIds.length === 1,
                  );
                  const initialUsed = [
                    ...new Set(
                      initialFactual.flatMap(
                        (section) => section.supportingClaimIds,
                      ),
                    ),
                  ];
                  const duplicateClaimIds = spineIds.filter(
                    (id) =>
                      initialFactual.filter(
                        (section) => section.supportingClaimIds[0] === id,
                      ).length > 1,
                  );
                  const hookNorm = String(expansionDraft.hook.text ?? "")
                    .toLowerCase()
                    .replace(/\\s+/gu, " ")
                    .trim();
                  const hookEchoDetected = initialSections.slice(1).some(
                    (section) =>
                      String(section.text ?? "")
                        .toLowerCase()
                        .replace(/\\s+/gu, " ")
                        .trim() === hookNorm,
                  );
                  if (hookEchoDetected) throw new Error("expansion_hook_echo");
                  if (duplicateClaimIds.length)
                    throw new Error(
                      `expansion_claim_coverage_failure candidate=${scriptCandidateId} required=${spineIds.join(",")} used=${initialUsed.join(",")} missing=${spineIds.filter((id) => !initialUsed.includes(id)).join(",")} duplicate=${duplicateClaimIds.map((id) => `${id}@${initialSections.filter((section) => section.supportingClaimIds.includes(id)).map((section) => section.purpose || section.id).join("+")}`).join(",")}`,
                    );
                  const missingClaimIds = spineIds.filter(
                    (id) => !initialUsed.includes(id),
                  );
                  if (missingClaimIds.length)
                    throw new Error(
                      `expansion_claim_coverage_failure candidate=${scriptCandidateId} required=${spineIds.join(",")} used=${initialUsed.join(",")} missing=${missingClaimIds.map((id) => `${id}@${claimOwnership.find((owner) => owner.claimId === id)?.section ?? "unknown"}`).join(",")} duplicate=`,
                    );
                  const ownershipViolations = findScriptNarrativeOwnershipViolations(
                    expansionDraft,
                    narrativeSpine,
                  );
                  if (ownershipViolations.length)
                    throw new Error(
                      `expansion_claim_ownership_failure candidate=${scriptCandidateId} ${ownershipViolations.map((item) => `${item.claimId}:expected=${item.expectedSection}:actual=${item.actualSections.join("+") || "missing"}`).join(";")}`,
                    );
                  draft = expansionDraft;
                }
                const applicationClaimId = spineIds[0];
                draft = {
                  ...(expansionMode ? draft : parsed.data),
                  hook: {
                    ...(expansionMode ? draft : parsed.data).hook,
                    id: hook.id,
                    text: hook.draft.hook.text,
                    supportingClaimIds: hook.draft.hook.supportingClaimIds,
                  },
                  body: expansionMode || fullScriptGeneration
                    ? (expansionMode ? draft : parsed.data).body
                    : (expansionMode ? draft : parsed.data).body.map(
                        (section) => ({
                          ...section,
                          supportingClaimIds: section.supportingClaimIds.length
                            ? [applicationClaimId]
                            : [],
                        }),
                      ),
                  closing: expansionMode || fullScriptGeneration
                    ? (expansionMode ? draft : parsed.data).closing
                    : {
                        ...(expansionMode ? draft : parsed.data).closing,
                        supportingClaimIds: parsed.data.closing
                          .supportingClaimIds.length
                          ? [applicationClaimId]
                          : [],
                      },
                };
                if (expansionMode)
                  draftDiagnosticSource =
                    "parsed_model_output_with_application_bound_hook";
                hook.provider = generatedScript.provider;
                hook.model = generatedScript.model;
                hook.rate = generatedScript.generationTokensPerSecond;
              } else {
                const factReview =
                  hook.draft.hook.supportingClaimIds.length === 1
                    ? (hook.hookReviews.get(
                        `${hook.draft.hook.id}:${generationClaim.claimId}`,
                      ) ??
                      (await reviewWithProviderSubstage(review, "hook_grounding", hook.draft.hook.text, [generationClaim], { hookId: hook.id, candidateId: scriptCandidateId })))
                    : await review(generationClaim.evidence.text, [
                        generationClaim,
                      ]);
                if (
                  hook.validatedHookFact &&
                  factReview.classification !== "supported"
                )
                  throw new Error(
                    "INTERNAL_GROUNDING_INCONSISTENCY: validated factual hook changed atomic result",
                  );
                const locked = hook.reusedLockedFact
                  ? { ...hook.reusedLockedFact, review: factReview }
                  : hook.validatedHookFact
                    ? {
                        text: hook.validatedHookFact.text,
                        generationClaimId: hook.validatedHookFact.claimId,
                        normalizedText: hook.validatedHookFact.normalizedText,
                        evidenceFingerprint:
                          hook.validatedHookFact.evidenceFingerprint,
                        validatedFactKey:
                          hook.validatedHookFact.validatedFactKey,
                        atomicValidationPassed: true,
                        review: factReview,
                      }
                    : lockedFactForClaim(
                        generationClaim,
                        hook.draft.hook,
                        factReview,
                      );
                if (!locked)
                  throw new Error(
                    `locked fact grounding review ${factReview.classification}`,
                  );
                lockedForCandidate = locked;
                if (hook.reworkLineage && !durationRepair) {
                  const reworkBaselineDraft = assembleLockedFactCandidate(
                    hook.draft.hook,
                    generationClaim,
                    locked,
                    { transition: "", closing: "" },
                  );
                  reworkBaselineDuration = calculateScriptQuality(
                    assemble(reworkBaselineDraft),
                  ).estimatedDurationSeconds;
                  durationDeficitBefore = Math.max(
                    0,
                    durationPolicy.minimumSeconds -
                      reworkBaselineDuration,
                  );
                  reworkDiscourseReference =
                    classifyHookSemantics(hook.draft.hook.text) ===
                    "open_question"
                      ? "that question"
                      : classifyHookSemantics(hook.draft.hook.text) ===
                          "open_hypothetical"
                        ? "that scenario"
                        : "that detail";
                }
                let composition;
                let rawTransition = "";
                let rawClosing = "";
                let sanitizedTransition = "";
                let sanitizedClosing = "";
                const maxWrapperRepairs = 2;
                let wrapperRepairFeedback = null;
                const wrapperAttemptExclusions = [];
                let exactHookEchoRemoved = false;
                const maxWrapperAttemptExclusions = 6;
                for (
                  let wrapperAttempt = 1;
                  wrapperAttempt <= maxWrapperRepairs + 1;
                  wrapperAttempt++
                ) {
                  try {
                    composition = await generateEditorial({
                      topic: job.topic,
                      contentType: job.content_type,
                      attempt: scriptAttempt,
                      wrapperAttempt,
                      failure:
                        wrapperRepairFeedback ?? repairReason ?? scriptFailure,
                      repairReason,
                      repairSourceCandidateId,
                      repairSourceDuration,
                      durationDeficitBefore,
                      editorialFeedback: bound.editorialFeedback,
                      hookText: hook.draft.hook.text,
                      editorialMode: hook.reworkLineage
                        ? "discourse_only"
                        : undefined,
                      editorialSemanticClass: hook.reworkLineage
                        ? classifyHookSemantics(hook.draft.hook.text)
                        : undefined,
                      editorialDiscourseReference: reworkDiscourseReference,
                      editorialAnchors: hook.reworkLineage
                        ? []
                        : editorialAnchorTokens(hook.draft.hook.text),
                      wrapperRole: durationRepair
                        ? wrapperAttempt === 1
                          ? "expectation_frame"
                          : "transition_question"
                        : repairReason === "editorial_redundancy_failure"
                          ? "replacement_transition"
                          : repairReason === "editorial_payoff_failure"
                            ? "payoff_repair"
                            : scriptAttempt === 1
                              ? "reaction_or_transition"
                              : "unresolved_question_or_payoff",
                      factPlaceholder:
                        hook.draft.hook.supportingClaimIds.length === 0
                          ? "{{FACT_1}}"
                          : null,
                      excludeEditorialTexts: [
                        ...(bound.reworkExcludedEditorialTexts ?? []),
                        ...(hook.reworkExcludedRestatementTexts ?? []),
                        ...wrapperAttemptExclusions,
                      ]
                        .filter(Boolean)
                        .slice(-maxWrapperAttemptExclusions),
                    });
                    wrapperParseStatus = "valid";
                    rawTransition = String(composition.transition ?? "");
                    rawClosing = String(composition.closing ?? "");
                    sanitizedTransition = stripExactHookEcho(
                      rawTransition,
                      hook.draft.hook.text,
                    );
                    sanitizedClosing = stripExactHookEcho(
                      rawClosing,
                      hook.draft.hook.text,
                    );
                    exactHookEchoRemoved =
                      sanitizedTransition !== rawTransition ||
                      sanitizedClosing !== rawClosing;
                    composition = {
                      ...composition,
                      transition: sanitizedTransition,
                      closing: sanitizedClosing,
                    };
                    const hasMaterialEditorialText =
                      sanitizedTransition.trim().length > 0 ||
                      sanitizedClosing.trim().length > 0;
                    if (!hasMaterialEditorialText)
                      throw new Error(
                        exactHookEchoRemoved
                          ? "wrapper_empty_after_hook_echo"
                          : "wrapper_empty",
                      );
                    rawWrapperText = rawTransition + " " + rawClosing.trim();
                    acceptedWrapper = {
                      transition: sanitizedTransition,
                      closing: sanitizedClosing,
                    };
                    const composedDraft = assembleLockedFactCandidate(
                      hook.draft.hook,
                      generationClaim,
                      locked,
                      composition,
                    );
                    if (durationRepair) {
                      const additions = sectionList(composedDraft);
                      draft = appendDurationEditorialSections(draft, additions);
                    } else draft = composedDraft;
                    assemblyExecuted = true;
                    wrapperValidationStatus = "valid";
                    wrapperDisposition = null;
                    hook.provider = composition.provider;
                    hook.model = composition.model;
                    hook.rate = composition.generationTokensPerSecond;
                    wrapperAttemptDiagnostics.push({
                      wrapperAttempt,
                      raw: rawWrapperText,
                      rawTransition,
                      rawClosing,
                      sanitizedTransition,
                      sanitizedClosing,
                      exactHookEchoRemoved,
                      hasMaterialEditorialText: true,
                      retryFeedback: null,
                      exclusionsPassedToNextAttempt: [
                        ...wrapperAttemptExclusions,
                      ],
                      status: "valid",
                      disposition: null,
                    });
                    break;
                  } catch (wrapperError) {
                    const wrapperMessage =
                      wrapperError instanceof Error
                        ? wrapperError.message
                        : String(wrapperError);
                    wrapperValidationStatus = "rejected";
                    wrapperDisposition =
                      scriptDispositionForError(wrapperMessage);
                    wrapperAttemptDiagnostics.push({
                      wrapperAttempt,
                      raw: rawWrapperText,
                      rawTransition:
                        typeof rawTransition === "string"
                          ? rawTransition
                          : rawWrapperText,
                      rawClosing:
                        typeof rawClosing === "string" ? rawClosing : "",
                      sanitizedTransition:
                        typeof sanitizedTransition === "string"
                          ? sanitizedTransition
                          : rawWrapperText,
                      sanitizedClosing:
                        typeof sanitizedClosing === "string"
                          ? sanitizedClosing
                          : "",
                      exactHookEchoRemoved,
                      hasMaterialEditorialText: false,
                      retryFeedback: wrapperRepairFeedback,
                      exclusionsPassedToNextAttempt: [
                        ...wrapperAttemptExclusions,
                      ],
                      status: "rejected",
                      disposition: wrapperDisposition,
                    });
                    const rejectedText = [
                      rawWrapperText,
                      typeof sanitizedTransition === "string"
                        ? sanitizedTransition
                        : "",
                      typeof sanitizedClosing === "string"
                        ? sanitizedClosing
                        : "",
                    ]
                      .map((value) => String(value).trim())
                      .filter(Boolean);
                    wrapperAttemptExclusions.push(...rejectedText);
                    wrapperRepairFeedback =
                      wrapperDisposition === "wrapper_empty_after_hook_echo"
                        ? "You returned only the selected hook. Do not output, quote, paraphrase, or restate the hook. Write only NEW editorial text that comes after it, in the requested spoken-word range."
                        : wrapperDisposition === "wrapper_empty"
                          ? "Return at least one new non-factual editorial sentence in the requested spoken-word range."
                          : wrapperDisposition === "wrapper_duplicate_hook"
                            ? "Do not repeat, quote, or restate the selected hook. Return only NEW editorial text."
                            : wrapperDisposition === "wrapper_factual_claim"
                              ? "The previous wrapper asserted an outcome or capability. Return only non-factual framing."
                              : wrapperDisposition === "wrapper_relationship"
                                ? "Remove causal, mechanism, or relationship language."
                                : wrapperDisposition ===
                                    "wrapper_abstract_filler"
                                  ? "Use concrete conversational framing without abstract concepts such as resilience, perception, or meaning."
                                  : wrapperDisposition === "wrapper_number"
                                    ? "Remove all numbers."
                                    : wrapperDisposition ===
                                        "editorial_extension_generic"
                                      ? "Avoid generic creator filler. Write a specific conversational bridge tied to the scenario without asserting an outcome."
                                      : `Previous wrapper rejected (${wrapperDisposition}). Return different safe editorial text.`;
                    if (wrapperAttempt > maxWrapperRepairs) {
                      composition = { transition: "", closing: "" };
                      acceptedWrapper = composition;
                      wrapperFallbackUsed = true;
                      wrapperParseStatus = "valid";
                      const composedDraft = assembleLockedFactCandidate(
                        hook.draft.hook,
                        generationClaim,
                        locked,
                        composition,
                      );
                      if (durationRepair) {
                        const additions = sectionList(composedDraft);
                        draft = appendDurationEditorialSections(
                          draft,
                          additions,
                        );
                      } else draft = composedDraft;
                      assemblyExecuted = true;
                      break;
                    }
                  }
                }
              }
            }
            let restatementDiagnostics = [];
            let restatementAttemptDiagnostics = [];
            let restatementAttempts = 0;
            let repeatedExcludedRestatementCount = 0;
            let stoppedForRepeatedExcludedOutput = false;
            const validatedRestatementReviews = new Map();
            if (
              hook.hookOnly &&
              !expansionMode &&
              (deps.editorialQualityGate !== false || deps.generateRestatement)
            ) {
              let restatementCount = 0;
              while (
                estimateShortDurationSeconds(wordCount(assemble(draft))) <
                  durationPolicy.minimumSeconds &&
                restatementCount <
                  SCRIPT_GENERATION_CONFIG.maxGroundedRestatements &&
                restatementAttempts <
                  SCRIPT_GENERATION_CONFIG.maxGroundedRestatements * 2
              ) {
                restatementAttempts++;
                const restatement = await generateRestatement({
                  claim: generationClaim,
                  claims: [generationClaim],
                  candidateId: scriptCandidateId,
                  hookId: hookCandidateId,
                  draftId: scriptCandidateId,
                  generationClaimId: spineIds[0],
                  existingFact: lockedForCandidate.text,
                  attempt: scriptAttempt,
                  restatementIndex: restatementCount,
                  role: restatementCount === 0 ? "clarification" : "payoff",
                  failure: bound.editorialFeedback,
                  rejectionReason: bound.editorialFeedback,
                  excludeEditorialTexts: [
                    ...(bound.reworkExcludedEditorialTexts ?? []),
                    ...(hook.reworkExcludedRestatementTexts ?? []),
                  ]
                    .filter(Boolean)
                    .slice(-6),
                });
                const text = String(restatement.text ?? "").trim();
                if (!text) throw new Error("restatement_empty");
                const previousRestatement = [...draft.body]
                  .reverse()
                  .find(
                    (section) =>
                      section.purpose === "validated factual restatement",
                  );
                const excludedRestatement = (
                  hook.reworkExcludedRestatementTexts ?? []
                ).find(
                  (previous) => hookTokenSimilarity(text, previous) >= 0.65,
                );
                if (excludedRestatement) {
                  repeatedExcludedRestatementCount++;
                  restatementAttemptDiagnostics.push({
                    role: restatementCount === 0 ? "clarification" : "payoff",
                    attempt: restatementAttempts,
                    text,
                    accepted: false,
                    rejectionReason: "restatement_excluded",
                    excludedText: excludedRestatement,
                  });
                  if (repeatedExcludedRestatementCount >= 2) {
                    stoppedForRepeatedExcludedOutput = true;
                    break;
                  }
                  continue;
                }
                const previousSimilarity = previousRestatement
                  ? hookTokenSimilarity(text, previousRestatement.text)
                  : null;
                const materiallyAddsProgression =
                  previousSimilarity === null || previousSimilarity < 0.65;
                if (!materiallyAddsProgression) {
                  restatementAttemptDiagnostics.push({
                    role: restatementCount === 0 ? "clarification" : "payoff",
                    attempt: restatementAttempts,
                    text,
                    atomicGrounding: "not_checked",
                    lockedSimilarity: hookTokenSimilarity(
                      text,
                      lockedForCandidate.text,
                    ),
                    previousSimilarity,
                    progression: false,
                    redundancyResult: "rejected_redundancy",
                    accepted: false,
                    rejectionReason: "progression_false",
                  });
                  continue;
                }
                const restatementReview = await review(text, [generationClaim]);
                if (restatementReview.classification !== "supported")
                  throw new Error(
                    `restatement grounding review ${restatementReview.classification}`,
                  );
                const tentative = {
                  ...draft,
                  body: [
                    ...draft.body,
                    {
                      id: `section-restatement-${restatementCount + 1}`,
                      text,
                      purpose: "validated factual restatement",
                      supportingClaimIds: [spineIds[0]],
                    },
                  ],
                };
                const redundancyResult = calculateScriptQuality(
                  assemble(tentative),
                ).penalties.includes("redundant_restatement")
                  ? "rejected_redundancy"
                  : "accepted";
                if (redundancyResult !== "accepted") {
                  restatementAttemptDiagnostics.push({
                    role: restatementCount === 0 ? "clarification" : "payoff",
                    attempt: restatementAttempts,
                    text,
                    atomicGrounding: "pass",
                    lockedSimilarity: hookTokenSimilarity(
                      text,
                      lockedForCandidate.text,
                    ),
                    previousSimilarity,
                    progression: materiallyAddsProgression,
                    redundancyResult,
                    accepted: false,
                    rejectionReason: "redundancy",
                  });
                  continue;
                }
                restatementAttemptDiagnostics.push({
                  role: restatementCount === 0 ? "clarification" : "payoff",
                  attempt: restatementAttempts,
                  text,
                  atomicGrounding: "pass",
                  lockedSimilarity: hookTokenSimilarity(
                    text,
                    lockedForCandidate.text,
                  ),
                  previousSimilarity,
                  progression: materiallyAddsProgression,
                  redundancyResult,
                  accepted: true,
                  rejectionReason: null,
                });
                validatedRestatementReviews.set(
                  `${text.toLowerCase().replace(/\s+/gu, " ").trim()}|${spineIds[0]}`,
                  restatementReview,
                );
                restatementDiagnostics.push({
                  text,
                  role: restatementCount === 0 ? "clarification" : "payoff",
                  atomicValidationPassed: true,
                  similarityToLockedFact: hookTokenSimilarity(
                    text,
                    lockedForCandidate.text,
                  ),
                  similarityToPreviousRestatement: previousSimilarity,
                  materiallyAddsProgression,
                });
                draft = tentative;
                restatementCount++;
              }
            }
            if (expansionMode) {
              const expansionSections = sectionList(draft).filter(
                (section) => section.supportingClaimIds.length === 1,
              );
              const usedClaimIds = [
                ...new Set(
                  expansionSections.flatMap(
                    (section) => section.supportingClaimIds,
                  ),
                ),
              ];
              const missingClaimIds = spineIds.filter(
                (id) => !usedClaimIds.includes(id),
              );
              const duplicateClaimIds = spineIds.filter(
                (id) =>
                  expansionSections.filter(
                    (section) => section.supportingClaimIds[0] === id,
                  ).length > 1,
              );
              if (missingClaimIds.length || duplicateClaimIds.length)
                throw new Error(
                  `expansion_claim_coverage_failure required=${spineIds.join(",")} used=${usedClaimIds.join(",")} missing=${missingClaimIds.join(",")} duplicate=${duplicateClaimIds.join(",")}`,
                );
              if (
                sectionList(draft)
                  .slice(1)
                  .some(
                    (section) => section.text.trim() === draft.hook.text.trim(),
                  )
              )
                throw new Error("expansion_hook_echo");
            }
            const assembledSections = sectionList(draft);
            if (
              hook.hookOnly &&
              scriptAssemblyMode === "application_locked_fact" &&
              hook.draft.hook.supportingClaimIds.length === 0
            ) {
              const factSection = assembledSections.find(
                (section) =>
                  section.text === lockedForCandidate.text &&
                  section.supportingClaimIds.length === 1 &&
                  section.supportingClaimIds[0] === spineIds[0],
              );
              if (!factSection)
                throw new Error(
                  "INTERNAL_PIPELINE_INVARIANT: rhetorical locked fact section missing",
                );
            } else if (
              hook.hookOnly &&
              scriptAssemblyMode === "application_locked_fact"
            ) {
              const hookSection = assembledSections.find(
                (section) => section.id === draft.hook.id,
              );
              if (
                !hookSection ||
                hookSection.text !== hook.validatedHookFact?.text ||
                hookSection.supportingClaimIds[0] !== spineIds[0]
              )
                throw new Error(
                  "INTERNAL_PIPELINE_INVARIANT: validated factual hook support lost",
                );
            }
            const reviews = new Map(hook.hookReviews);
            for (const section of sectionList(draft))
              for (const claimId of [...new Set(section.supportingClaimIds)]) {
                const cached =
                  hook.validatedHookFact &&
                  section.text === hook.validatedHookFact.text &&
                  claimId === hook.validatedHookFact.claimId;
                const restatementCached = validatedRestatementReviews.get(
                  `${section.text.toLowerCase().replace(/\s+/gu, " ").trim()}|${claimId}`,
                );
                reviews.set(
                  `${section.id}:${claimId}`,
                  cached
                    ? {
                        classification: "supported",
                        reasoning: "cached application-owned atomic validation",
                      }
                    : (restatementCached ??
                        (await review(
                          section.text,
                          [
                    claimValidationSet.find((c) => c.claimId === claimId),
                          ].filter(Boolean),
                        ))),
                );
              }
            const discourseReview = hook.validatedHookFact
              ? async (segment, evidence) =>
                  segment === hook.validatedHookFact.text
                    ? {
                        classification: "supported",
                        reasoning: "application validated factual hook",
                      }
                    : review(segment, evidence)
              : review;
            const checked = validateScriptDraft(
              draft,
              claimValidationSet,
              reviews,
            );
            await validateScriptDiscourse(
              checked.draft,
              claimValidationSet,
              discourseReview,
            );
            const finalChecked = validateScriptDraft(
              checked.draft,
              claimValidationSet,
              reviews,
            );
            await validateScriptDiscourse(
              finalChecked.draft,
              claimValidationSet,
              discourseReview,
            );
            const segmentMetrics = scriptSegmentCounts(
              finalChecked.draft,
              true,
            );
            if (
              hook.hookOnly &&
              scriptAssemblyMode === "application_locked_fact" &&
              hook.draft.hook.supportingClaimIds.length === 0 &&
              (finalChecked.usedClaimIds.length !== 1 ||
                segmentMetrics.factualSegments < 1 ||
                segmentMetrics.supportedSegments !==
                  segmentMetrics.factualSegments)
            )
              throw new Error(
                "INTERNAL_PIPELINE_INVARIANT: rhetorical locked fact grounding state incomplete",
              );
            const persistedDraft = applicationOwnedSectionIds(
              finalChecked.draft,
            );
            const persistedChecked = { ...finalChecked, draft: persistedDraft };
            const sourceNarration = durationRepair
              ? assemble(bestGroundedCandidate.draft)
              : null;
            const finalNarrationCanonical = finalChecked.narration
              .replace(/\s+/gu, " ")
              .trim();
            const sourceNarrationCanonical =
              sourceNarration?.replace(/\s+/gu, " ").trim() ?? null;
            const repairAddedEditorialWordCount = durationRepair
              ? Math.max(
                  0,
                  wordCount(finalChecked.narration) -
                    wordCount(sourceNarration ?? ""),
                )
              : 0;
            const candidateQuality = calculateScriptQuality(
              finalChecked.narration,
            );
            const candidateHookScore = hook.hookScore;
            const candidateEditorialFailures = editorialFailureReasons(
              candidateHookScore,
              candidateQuality,
              finalChecked.draft,
              expansionMode ? "validated_claim_expansion" : hook.reworkMode,
              durationPolicy,
            );
            if (
              durationRepair &&
              (sourceNarrationCanonical === finalNarrationCanonical ||
                repairAddedEditorialWordCount === 0 ||
                candidateQuality.estimatedDurationSeconds <=
                  repairSourceDuration)
            ) {
              recordScript({
                generationMode: expansionMode
                  ? "validated_claim_expansion"
                  : "locked_fact_editorial",
                hookCandidateId,
                hookText: draft.hook.text,
                candidateId: scriptCandidateId,
                candidateAttempt: scriptAttempt,
                repairReason: "editorial_duration_failure",
                repairSourceCandidateId,
                repairSourceDuration,
                durationDeficitBefore,
                addedEditorialWordCount: repairAddedEditorialWordCount,
                durationAfter: candidateQuality.estimatedDurationSeconds,
                candidateCreated: false,
                componentAccepted: false,
                componentFailureReasons: ["editorial_repair_no_change"],
                materialChange: false,
                assemblyState: "NOT_RECORDED",
                groundingState: "NOT_APPLICABLE",
                groundingPassed: false,
                finalGroundingExecuted: false,
                factualSegments: 0,
                supportedSegments: 0,
                unsupportedSegments: 0,
                terminalDisposition: "editorial_repair_no_change",
                rawWrapperText,
                acceptedWrapper,
                wrapperFallbackUsed,
                wrapperValidationStatus,
                wrapperDisposition,
                wrapperAttempts: wrapperAttemptDiagnostics,
                componentAttempts: wrapperAttemptDiagnostics.length,
              });
              hookSucceeded = true;
              continue;
            }
            const candidateRecord = {
              id: hookCandidateId,
              candidateId: scriptCandidateId,
              draft: persistedDraft,
              checked: persistedChecked,
              narrativeSpine,
              hookClaimIds: [...hookClaimIds],
              scriptEvidenceClaimIds: scriptEvidenceClaims.map(
                (claim) => claim.claimId,
              ),
              usedClaimIds: [...finalChecked.usedClaimIds],
              generationClaimIds:
                expansionMode && hook.reworkLineage
                  ? [...(hook.reusedGenerationClaimIds ?? spineIds)]
                  : spineIds,
              reworkMode: expansionMode
                ? "validated_claim_expansion"
                : (hook.reworkMode ?? null),
              requiredExpansionClaimIds: expansionMode
                ? hook.reworkLineage
                  ? [...(hook.reworkExpansionClaimIds ?? [])]
                  : [...spineIds]
                : undefined,
              acceptedOptionalExpansionClaimIds:
                expansionMode && hook.reworkLineage
                  ? [...(hook.reworkAcceptedOptionalExpansionClaimIds ?? [])]
                  : [],
              selectedExpansionClaimIds: expansionMode ? [...spineIds] : [],
              factualSlots: expansionMode
                ? (hook.expansionSlotDiagnostics ?? [])
                : [],
              generatedSectionBindings: expansionMode
                ? sectionList(finalChecked.draft).map((section) => ({
                    sectionId: section.id,
                    text: section.text,
                    supportingClaimIds: section.supportingClaimIds,
                  }))
                : [],
              groundingFailure: null,
              lockedFact: lockedForCandidate,
              provider: hook.provider,
              model: hook.model,
              rate: hook.rate,
              hookScore: candidateHookScore,
              quality: candidateQuality,
              editoriallyEligible: candidateEditorialFailures.length === 0,
              editorialFailureReasons: candidateEditorialFailures,
              editorialRepairGuidance: repairGuidance,
              payoffEvaluation: {
                mode:
                  typeof expansionMode !== "undefined" && expansionMode
                    ? "validated_claim_expansion"
                    : (hook.reworkMode ?? null),
                requiredCoveragePassed:
                  typeof expansionMode !== "undefined" && expansionMode,
                groundedRequiredSlotCount:
                  typeof expansionMode !== "undefined" && expansionMode
                    ? spineIds.length
                    : 0,
                requiredSlotCount:
                  typeof expansionMode !== "undefined" && expansionMode
                    ? spineIds.length
                    : 0,
                expansionFactualPayoffSatisfied:
                  typeof expansionMode !== "undefined" && expansionMode,
                finalHasPayoff: !candidateEditorialFailures.includes(
                  "editorial_payoff_failure",
                ),
              },
              restatementCount: [...sectionList(finalChecked.draft)].filter(
                (section) =>
                  section.purpose === "validated factual restatement",
              ).length,
              restatementAttempts,
              restatementDiagnostics,
              restatementAttemptDiagnostics,
              repeatedExcludedRestatementCount,
              stoppedForRepeatedExcludedOutput,
              baselineDuration: hook.reworkLineage
                ? reworkBaselineDuration
                : null,
              originalBaselineDuration: hook.reworkLineage
                ? reworkBaselineDuration
                : null,
              repairSourceDuration: repairSourceDuration ?? null,
              durationDeficitBefore,
              wrapperAttempts: wrapperAttemptDiagnostics,
              generatedEditorialTexts: wrapperAttemptDiagnostics
                .map((item) => item.raw)
                .filter(Boolean),
              editorialRejections: wrapperAttemptDiagnostics.filter(
                (item) => item.status === "rejected",
              ),
              durationAfterLlmEditorial:
                candidateQuality.estimatedDurationSeconds,
              deterministicRepairEligible:
                candidateEditorialFailures.length > 0 &&
                candidateEditorialFailures.every(
                  (reason) =>
                    reason === "editorial_duration_failure" ||
                    reason === "editorial_payoff_failure",
                ) &&
                Math.max(
                  0,
                  durationPolicy.minimumSeconds -
                    candidateQuality.estimatedDurationSeconds,
                ) > 0 &&
                Math.max(
                  0,
                  durationPolicy.minimumSeconds -
                    candidateQuality.estimatedDurationSeconds,
                ) <=
                  SCRIPT_GENERATION_CONFIG.maxDeterministicEditorialRepairDeficitSeconds,
              rawWrapper: rawWrapperText,
              acceptedWrapper,
              wrapperFallbackUsed,
              sourceScriptCandidateId: hook.reusedFromScriptCandidateId ?? null,
              reworkLineage: Boolean(hook.reworkLineage),
              wordingDiff: hook.wordingDiagnostics ?? [],
              reusedHookId: hook.reworkLineage ? hook.id : null,
              generationClaimId: spineIds[0],
              lockedFactText: lockedForCandidate.text,
              regeneratedEditorial: Boolean(hook.reworkLineage),
              previousMutableSectionCount:
                hook.previousMutableSectionCount ?? 0,
              reusedMutableSectionCount: 0,
              groundingReviews: [...reviews.entries()],
            };
            const candidateDeficit = Math.max(
              0,
              durationPolicy.minimumSeconds -
                candidateRecord.quality.estimatedDurationSeconds,
            );
            const bestDeficit = bestGroundedCandidate
              ? Math.max(
                  0,
                  durationPolicy.minimumSeconds -
                    bestGroundedCandidate.quality.estimatedDurationSeconds,
                )
              : Number.POSITIVE_INFINITY;
            const bestGroundedCandidateBefore = bestGroundedCandidate;
            const betterGrounded =
              !bestGroundedCandidate ||
              (candidateRecord.editoriallyEligible &&
                !bestGroundedCandidate.editoriallyEligible) ||
              candidateRecord.editorialFailureReasons.length <
                bestGroundedCandidate.editorialFailureReasons.length ||
              candidateDeficit < bestDeficit ||
              candidateRecord.quality.finalScore >
                bestGroundedCandidate.quality.finalScore;
            if (betterGrounded) bestGroundedCandidate = candidateRecord;
            const previousIndex = candidates.findIndex(
              (candidate) => candidate.id === hookCandidateId,
            );
            if (previousIndex < 0) candidates.push(candidateRecord);
            else {
              const previous = candidates[previousIndex];
              const previousDeficit = Math.max(
                0,
                durationPolicy.minimumSeconds -
                  previous.quality.estimatedDurationSeconds,
              );
              const candidateBetter =
                (candidateRecord.editoriallyEligible &&
                  !previous.editoriallyEligible) ||
                candidateRecord.editorialFailureReasons.length <
                  previous.editorialFailureReasons.length ||
                candidateDeficit < previousDeficit ||
                candidateRecord.quality.finalScore >
                  previous.quality.finalScore;
              if (candidateBetter) candidates[previousIndex] = candidateRecord;
            }
            if (!candidateRecord.editoriallyEligible)
              scriptFailure = candidateRecord.editorialFailureReasons.join(",");
            hookSucceeded =
              deps.editorialQualityGate === false ||
              candidateRecord.editoriallyEligible;
            recordScript({
              generationMode: expansionMode
                ? "validated_claim_expansion"
                : hook.hookOnly
                  ? "locked_fact_editorial"
                  : "legacy_compatibility",
              lockedFactSource: hook.validatedHookFact
                ? "factual_hook"
                : hook.draft.hook.supportingClaimIds.length === 0
                  ? "validated_paraphrase"
                  : undefined,
              lockedFactClaimId: spineIds[0],
              lockedFactValidated: hook.hookOnly,
              lockedFactHash: hook.hookOnly
                ? `${spineIds[0]}-${draft.hook.text.length}`
                : undefined,
              lockedFactText: lockedForCandidate.text,
              validatedFactKey: lockedForCandidate.validatedFactKey,
              rawWrapperText,
              assemblyExecuted,
              wrapperParseStatus,
              wrapperValidationStatus,
              wrapperDisposition,
              rawWrapperValidationStatus: wrapperValidationStatus,
              rawWrapperDisposition: wrapperDisposition,
              acceptedWrapperValidationStatus: wrapperFallbackUsed
                ? "empty"
                : wrapperValidationStatus,
              acceptedWrapperDisposition: wrapperFallbackUsed ? null : null,
              wrapperAttempts: wrapperAttemptDiagnostics,
              componentAttempts: wrapperAttemptDiagnostics.length,
              finalSections: sectionList(finalChecked.draft).map((section) => ({
                id: section.id,
                purpose: section.purpose,
                text: section.text,
                supportingClaimIds: section.supportingClaimIds,
              })),
              selectedExpansionClaimIds: expansionMode ? [...spineIds] : [],
              factualSlots: expansionMode
                ? (hook.expansionSlotDiagnostics ?? [])
                : [],
              generatedSectionBindings: expansionMode
                ? sectionList(finalChecked.draft).map((section) => ({
                    sectionId: section.id,
                    text: section.text,
                    supportingClaimIds: section.supportingClaimIds,
                  }))
                : [],
              groundingFailure: null,
              finalNarration: finalChecked.narration,
              candidateId: scriptCandidateId,
              candidateAttempt: scriptAttempt,
              candidateCreated: true,
              materialChange: true,
              repairReason,
              repairSourceCandidateId,
              repairSourceDuration,
              durationDeficitBefore,
              bestGroundedCandidateBefore:
                bestGroundedCandidateBefore?.candidateId ??
                bestGroundedCandidateBefore?.id ??
                null,
              bestGroundedCandidateAfter:
                bestGroundedCandidate?.candidateId ??
                bestGroundedCandidate?.id ??
                null,
              addedEditorialWordCount: repairAddedEditorialWordCount,
              durationAfter: candidateQuality.estimatedDurationSeconds,
              hookCandidateId,
              generationRound: orderedHooks.indexOf(hook) + 1,
              attempt: scriptAttempt,
              structurallyValid: true,
              groundingPassed: true,
              terminalDisposition: "eligible_grounded",
              assemblyState: "PASS",
              groundingState: "PASS",
              editorialDisposition:
                candidateEditorialFailures[0] ?? "editorially_eligible",
              editorialFailureReasons: candidateEditorialFailures,
              qualityScores: candidateQuality.dimensions,
              qualityFinalScore: candidateQuality.finalScore,
              qualityPenalties: candidateQuality.penalties,
              hookScore: candidateHookScore,
              finalEditorialScore:
                (candidateQuality.finalScore + candidateHookScore.finalScore) /
                2,
              scoreThresholds: {
                minimumHookEditorialScore:
                  SCRIPT_GENERATION_CONFIG.minimumHookEditorialScore,
                minimumScriptQualityScore:
                  SCRIPT_GENERATION_CONFIG.minimumScriptQualityScore,
                minimumFinalEditorialScore:
                  SCRIPT_GENERATION_CONFIG.minimumFinalEditorialScore,
              },
              payoffEvaluation: {
                mode:
                  typeof expansionMode !== "undefined" && expansionMode
                    ? "validated_claim_expansion"
                    : (hook.reworkMode ?? null),
                requiredCoveragePassed:
                  typeof expansionMode !== "undefined" && expansionMode,
                groundedRequiredSlotCount:
                  typeof expansionMode !== "undefined" && expansionMode
                    ? spineIds.length
                    : 0,
                requiredSlotCount:
                  typeof expansionMode !== "undefined" && expansionMode
                    ? spineIds.length
                    : 0,
                expansionFactualPayoffSatisfied:
                  typeof expansionMode !== "undefined" && expansionMode,
                finalHasPayoff: !candidateEditorialFailures.includes(
                  "editorial_payoff_failure",
                ),
              },
              restatementCount: [...sectionList(finalChecked.draft)].filter(
                (section) =>
                  section.purpose === "validated factual restatement",
              ).length,
              restatementAttempts,
              restatementDiagnostics,
              restatementAttemptDiagnostics,
              rawWrapper: rawWrapperText,
              acceptedWrapper,
              wrapperFallbackUsed,
              hookScore: candidateHookScore.finalScore,
              scriptQualityScore: candidateQuality.finalScore,
              finalEditorialScore:
                (candidateHookScore.finalScore + candidateQuality.finalScore) /
                2,
              editorialDurationSeconds: Math.round(
                estimateShortDurationSeconds(wordCount(finalChecked.narration)),
              ),
              hookText: draft.hook.text,
              hookClaimIds,
              scriptEvidenceClaimIds: scriptEvidenceClaims.map(
                (claim) => claim.claimId,
              ),
              generationClaimIds: spineIds,
              usedClaimIds: finalChecked.usedClaimIds,
              supportingClaimCount: spineIds.length,
              ...scriptSegmentCounts(finalChecked.draft, true),
              text: finalChecked.narration,
            });
          } catch (error) {
            scriptDraftFailures++;
            const message =
              error instanceof Error ? error.message : String(error);
            if (
              /Script contains an unsupported factual segment|expansion_claim_coverage_failure|expansion_claim_ownership_failure|expansion_hook_echo/i.test(message)
            ) {
              const failedGate = scriptDispositionForError(message);
              const sectionSnapshot = sectionList(draft);
              const duplicateClaimId = /duplicate=([^ ]+)/u.exec(message)?.[1]?.split(",")[0]?.split("@")[0];
              const failing = failedGate === "expansion_claim_coverage_failure" && duplicateClaimId
                ? sectionSnapshot.find((section) => section.supportingClaimIds?.includes(duplicateClaimId)) ?? null
                : failedGate === "expansion_hook_echo"
                  ? sectionSnapshot.slice(1).find((section) => section.text.trim() === draft.hook.text.trim()) ?? null
                  : sectionSnapshot.find((section) => section.supportingClaimIds?.length > 0) ?? null;
              const occurrenceDiagnostics = boundedClaimOccurrenceDiagnostics(draft);
              failingDraftDiagnostics = {
                hookCandidateId: hook.id,
                candidateId: scriptCandidateId,
                generationMode: expansionMode
                  ? "validated_claim_expansion"
                  : (hook.reworkMode ?? null),
                generationClaimIds: [...spineIds],
                requiredExpansionClaimIds: expansionMode ? [...spineIds] : [],
                acceptedOptionalExpansionClaimIds: [],
                diagnosticSource: draftDiagnosticSource,
                firstFailingGate: failedGate,
                parsedDraftSha256: createHash("sha256").update(JSON.stringify(draft), "utf8").digest("hex"),
                finalNarration: assemble(draft).slice(0, 2400),
                sections: sectionSnapshot.slice(0, 10).map((section) => ({
                  id: String(section.id ?? "").slice(0, 100),
                  purpose: String(section.purpose ?? "").slice(0, 120),
                  text: String(section.text ?? "").slice(0, 600),
                  supportingClaimIds: (section.supportingClaimIds ?? []).slice(0, 8).map((id) => String(id).slice(0, 100)),
                })),
                  parsedModelSections: parsedModelDraftForDiagnostics
                    ? sectionList(parsedModelDraftForDiagnostics).slice(0, 10).map((section) => ({
                        id: String(section.id ?? "").slice(0, 100),
                        purpose: String(section.purpose ?? "").slice(0, 120),
                        text: String(section.text ?? "").slice(0, 600),
                        supportingClaimIds: (section.supportingClaimIds ?? []).slice(0, 8).map((id) => String(id).slice(0, 100)),
                      }))
                    : [],
                ...occurrenceDiagnostics,
              };
              failingSegmentDiagnostics = failing
                ? {
                    sectionId: failing.id,
                    text: failing.text,
                    purpose: failing.purpose,
                    supportingClaimIds: [...(failing.supportingClaimIds ?? [])],
                    validator: failedGate,
                    rawError: message,
                    mappedDisposition: scriptDispositionForError(message),
                  }
                : {
                    sectionId: null,
                    text: null,
                    purpose: null,
                    supportingClaimIds: [],
                    validator: failedGate,
                    rawError: message,
                    mappedDisposition: scriptDispositionForError(message),
                  };
              sectionValidationDiagnostics = sectionList(draft)
                .filter((section) => section.supportingClaimIds?.length > 0)
                .map((section) => ({
                  sectionId: String(section.id ?? "").slice(0, 100),
                  text: String(section.text ?? "").slice(0, 600),
                  supportingClaimIds: (section.supportingClaimIds ?? []).slice(0, 8).map((id) => String(id).slice(0, 100)),
                  source: draftDiagnosticSource,
                  firstFailingGate: scriptDispositionForError(message),
                  reviewClassification: null,
                  validationResult:
                    section.id === failing?.id ? "failed" : "not_checked",
                  validationFailure:
                    section.id === failing?.id ? message : null,
                }));
            }
            const scriptReason = scriptDispositionForError(message);
            if (/^wrapper_/.test(scriptReason))
              wrapperDisposition = scriptReason;
            wrapperValidationStatus = /^wrapper_/.test(scriptReason)
              ? "rejected"
              : wrapperValidationStatus;
            lastFailureReason = scriptReason;
              scriptFailure = expansionMode
                ? buildExpansionRepairFeedback({
                    candidateId: scriptCandidateId,
                    draftOrdinal: scriptAttempt,
                    spine: narrativeSpine,
                    draft,
                    reason: scriptReason,
                    message,
                  })
                : null;
              scriptFailure ??= scriptReason === "expansion_claim_coverage_failure"
                ? `Expansion coverage failed (${message.slice(0, 480)}). Use every selected claim exactly once across hook, body, and closing. A factual hook already bound to a selected claim is that claim's one occurrence; do not repeat it. Keep the other selected claims in their own distinct factual sections.`
                : scriptReason === "expansion_claim_ownership_failure"
                  ? `Claim ownership failed (${message.slice(0, 480)}). Keep every selected claim in its planned section: an unresolved rhetorical hook owns no fact; put body-owned claims only in body sections and the payoff-owned claim only in closing. Do not repeat, omit, or replace claims, or invent facts.`
                : scriptReason === "expansion_hook_echo"
                  ? "The body or closing repeated the hook. Preserve the hook once, then develop a different evidence-supported point and a distinct payoff without paraphrasing the hook."
                  : scriptReason === "unsupported_design_intent"
                ? `Rewrite using only the supplied verified evidence${fullScriptGeneration ? " claims" : " claim"}. Remove design, purpose, built-in, or structure language.`
                : scriptReason === "unsupported_relationship"
                  ? `Remove relationships, mechanisms, causes, or comparisons not explicitly stated in the applicable supplied evidence${fullScriptGeneration ? " claims" : " claim"}.`
                  : "Rewrite every factual sentence as a close paraphrase of its applicable supplied evidence. Do not strengthen its predicate.";
            const observedClaimIds = [
              ...new Set(
                sectionList(draft).flatMap(
                  (section) => section.supportingClaimIds,
                ),
              ),
            ];
            recordScript({
              generationMode: expansionMode
                ? "validated_claim_expansion"
                : hook.hookOnly
                  ? "locked_fact_editorial"
                  : "legacy_compatibility",
              lockedFactSource: hook.validatedHookFact
                ? "factual_hook"
                : hook.draft.hook.supportingClaimIds.length === 0
                  ? "validated_paraphrase"
                  : undefined,
              lockedFactClaimId: spineIds[0],
              lockedFactValidated: hook.hookOnly,
              lockedFactHash: hook.hookOnly
                ? `${spineIds[0]}-${draft.hook.text.length}`
                : undefined,
              lockedFactText: lockedForCandidate.text,
              rawWrapperText,
              finalNarration: assemble(draft),
              candidateId: scriptCandidateId,
              candidateAttempt: scriptAttempt,
              repairOrdinal: Math.max(0, scriptAttempt - 1),
              nextDraftFeedback: scriptFailure,
              repairReason: durationRepair
                ? "editorial_duration_failure"
                : null,
              repairSourceCandidateId,
              repairSourceDuration,
              durationDeficitBefore,
              bestGroundedCandidateAfter: bestGroundedCandidate?.id ?? null,
              hookCandidateId,
              generationRound: orderedHooks.indexOf(hook) + 1,
              attempt: scriptAttempt,
              structurallyValid: true,
              groundingPassed: false,
              assemblyState: assemblyExecuted ? "PASS" : "NOT_EXECUTED",
              groundingState: "FAIL",
              terminalDisposition: scriptReason,
              errorMessage: message,
              hookText: draft.hook.text,
              hookClaimIds,
              scriptEvidenceClaimIds: scriptEvidenceClaims.map(
                (claim) => claim.claimId,
              ),
              generationClaimIds: spineIds,
              usedClaimIds: wrapperDisposition ? [] : observedClaimIds,
              supportingClaimCount: spineIds.length,
              ...(wrapperDisposition
                ? {
                    factualSegments: 0,
                    supportedSegments: 0,
                    unsupportedSegments: 0,
                  }
                : scriptSegmentCounts(draft, false)),
              assemblyExecuted,
              wrapperParseStatus,
              wrapperValidationStatus,
              wrapperDisposition,
              wrapperAttempts: wrapperAttemptDiagnostics,
              diagnosticSource: draftDiagnosticSource,
              firstFailingGate: scriptReason,
              diagnosticDraftSha256: createHash("sha256").update(JSON.stringify(draft), "utf8").digest("hex"),
              ...boundedClaimOccurrenceDiagnostics(draft),
              parsedModelSections: parsedModelDraftForDiagnostics
                ? sectionList(parsedModelDraftForDiagnostics).slice(0, 10).map((section) => ({
                    id: String(section.id ?? "").slice(0, 100),
                    purpose: String(section.purpose ?? "").slice(0, 120),
                    text: String(section.text ?? "").slice(0, 600),
                    supportingClaimIds: (section.supportingClaimIds ?? []).slice(0, 8).map((id) => String(id).slice(0, 100)),
                  }))
                : [],
              finalSections: sectionList(draft).slice(0, 10).map((section) => ({
                id: String(section.id ?? "").slice(0, 100),
                purpose: String(section.purpose ?? "").slice(0, 120),
                text: String(section.text ?? "").slice(0, 600),
                supportingClaimIds: (section.supportingClaimIds ?? []).slice(0, 8).map((id) => String(id).slice(0, 100)),
              })),
              text: assemblyExecuted ? assemble(draft) : "",
            });
          }
        }
        if (
          !reworkLineageReuse.reused &&
          !hookSucceeded &&
          bestGroundedCandidate &&
          bestGroundedCandidate.editorialFailureReasons.some(
            (reason) => reason !== "editorial_duration_failure",
          ) &&
          replacementAttempts < 1
        ) {
          replacementAttempts++;
          const replacementReason =
            bestGroundedCandidate.editorialFailureReasons.find(
              (reason) => reason !== "editorial_duration_failure",
            ) ?? "editorial_quality_failure";
          const replacementTextExclusions = [...seenHookTexts];
          generationTelemetry.push({
            round: ledger.length + 1,
            generationReason: "editorial_hook_replacement",
            requestedSlot: "open_question",
            requestedCount: 1,
            existingEligible: eligiblePool.length,
            missingEligible: 1,
            seenExclusions: replacementTextExclusions.length,
            rejectionCategories: [replacementReason],
            refillTriggerReason: replacementReason,
            refillFeedback: `Replacement reason: ${replacementReason}. Generate one stronger answer-free rhetorical question on the same topic. Leave the validated answer unresolved and do not add facts, mechanisms, causes, severity, or quantities.`,
            rhetoricalFirst: true,
            requestedDirectFact: false,
          });
          let replacementStructurallyValid = false;
          let replacementDuplicate = false;
          let replacementCandidate = null;
          try {
            // This is a separate model-generated hook candidate, outside the
            // primary slot loop; include it in the same raw generation count.
            rawHookCount++;
            const replacement = await generateHook({
              topic: job.topic,
              contentType: job.content_type,
              claims: allowed,
              attempt: ledger.length + 1,
              failure: `Replacement reason: ${replacementReason}. Generate a stronger unresolved open question without changing the factual spine.`,
              editorialFeedback: null,
              requestedHookCount: 1,
              excludeHookTexts: replacementTextExclusions,
              hookLane: "rhetorical",
              hookSlot: "open_question",
            });
            const parsed = HookCandidateSchema.safeParse(replacement.hook);
            if (!parsed.success) throw new Error("structural_invalid");
            replacementStructurallyValid = true;
            replacementCandidate = parsed.data;
            const replacementId = `hook-${ledger.length + 1}`;
            if (
              seenHookTexts.some(
                (text) => hookTokenSimilarity(text, parsed.data.text) >= 0.9,
              ) ||
              seenHookTexts.some(
                (text) =>
                  text.trim().toLowerCase() ===
                  parsed.data.text.trim().toLowerCase(),
              )
            ) {
              replacementDuplicate = true;
              throw new Error("near_duplicate");
            }
            const replacementDraft = replacement.draft ?? {
              hook: {
                id: replacementId,
                text: parsed.data.text,
                purpose: "hook",
                supportingClaimIds: parsed.data.supportingClaimIds,
              },
              body: [
                {
                  id: `${replacementId}-body`,
                  text: "",
                  purpose: "body",
                  supportingClaimIds: [],
                },
              ],
              closing: {
                id: `${replacementId}-closing`,
                text: "",
                purpose: "closing",
                supportingClaimIds: [],
              },
            };
            replacementDraft.hook = {
              ...replacementDraft.hook,
              id: replacementId,
              text: parsed.data.text,
              supportingClaimIds: parsed.data.supportingClaimIds,
            };
            const replacementReviews = new Map();
            for (const claimId of [...new Set(parsed.data.supportingClaimIds)])
              replacementReviews.set(
                `${replacementId}:${claimId}`,
                await reviewWithProviderSubstage(review, "hook_grounding",
                  replacementDraft.hook.text,
                  [allowed.find((claim) => claim.claimId === claimId)].filter(
                    Boolean,
                  ),
                  { hookId: replacementId },
                ),
              );
            const replacementDisposition = validateHookCandidate(
              replacementDraft.hook,
              allowed,
              replacementReviews,
              "open_question",
            );
            if (replacementDisposition !== "eligible_rhetorical")
              throw new Error("replacement_hook_not_rhetorical");
            const replacementHook = {
              id: replacementId,
              draft: replacementDraft,
              provider: replacement.provider,
              model: replacement.model,
              rate: replacement.generationTokensPerSecond,
              hookScore: calculateHookScore(replacementDraft.hook.text),
              hookReviews: replacementReviews,
              hookOnly: true,
              validatedHookFact: undefined,
              replacementSourceHookId: hookCandidateId,
              replacementReason,
              replacementAttempt: replacementAttempts,
            };
            seenHookTexts.push(replacementDraft.hook.text);
            seenHooks.add(replacementDraft.hook.text.trim().toLowerCase());
            seenHookFingerprints.add(
              replacementDraft.hook.text
                .trim()
                .toLowerCase()
                .replace(/\s+/gu, " "),
            );
            eligiblePool.push(replacementHook);
            const shortlistIndex = finalShortlist.findIndex(
              (item) => item.id === hookCandidateId,
            );
            if (shortlistIndex >= 0) finalShortlist.splice(shortlistIndex, 1);
            finalShortlist.push(replacementHook);
            const oldIndex = candidates.findIndex(
              (candidate) => candidate.id === hookCandidateId,
            );
            if (oldIndex >= 0) candidates.splice(oldIndex, 1);
            record({
              candidateId: replacementId,
              round: ledger.length + 1,
              slot: "open_question",
              generationRound: ledger.length + 1,
              generationReason: "editorial_hook_replacement",
              requestedSlot: "open_question",
              structurallyValid: true,
              duplicate: false,
              eligible: true,
              terminalDisposition: "eligible_rhetorical",
              modelId: replacementDraft.hook.id,
              modelIdCollision: false,
              score: replacementHook.hookScore,
              text: replacementDraft.hook.text,
              replacementSourceHookId: hookCandidateId,
              replacementReason,
              replacementAttempt: replacementAttempts,
            });
          } catch (error) {
            const replacementFailure =
              error instanceof Error ? error.message : "replacement_failed";
            record({
              candidateId: `replacement-${replacementAttempts}`,
              round: ledger.length + 1,
              slot: "open_question",
              generationRound: ledger.length + 1,
              generationReason: "editorial_hook_replacement",
              requestedSlot: "open_question",
              structurallyValid: replacementStructurallyValid,
              duplicate: replacementDuplicate,
              eligible: false,
              terminalDisposition: replacementDuplicate
                ? "near_duplicate"
                : replacementFailure,
              rejectionReason: replacementFailure.slice(0, 240),
              ...(replacementCandidate
                ? {
                    hookClaimIds:
                      replacementCandidate.supportingClaimIds ?? [],
                    text: replacementCandidate.text,
                    modelId: replacementCandidate.modelId,
                  }
                : {}),
              replacementSourceHookId: hookCandidateId,
              replacementReason,
              replacementAttempt: replacementAttempts,
            });
          }
        }
      }
      for (const candidate of candidates) {
        if (String(candidate.candidateId ?? "").startsWith("reserve-script-"))
          continue;
        const failures = candidate.editorialFailureReasons ?? [];
        const deterministicRepairable =
          failures.includes("editorial_duration_failure") &&
          failures.every(
            (reason) =>
              reason === "editorial_duration_failure" ||
              reason === "editorial_payoff_failure",
          );
        if (
          candidate.reworkMode === "validated_claim_expansion" &&
          !candidate.reworkLineage &&
          candidate.editorialFailureReasons.includes(
            "editorial_duration_failure",
          )
        ) {
          candidate.optionalExpansion = {
            attempted: true,
            repairSourceDuration: calculateScriptQuality(
              assemble(candidate.draft),
            ).estimatedDurationSeconds,
            durationDeficitBefore: Math.max(
              0,
              durationPolicy.minimumSeconds -
                calculateScriptQuality(assemble(candidate.draft))
                  .estimatedDurationSeconds,
            ),
            poolClaimIds: allowed
              .filter(
                (item) =>
                  !(candidate.generationClaimIds ?? []).includes(item.claimId),
              )
              .map((item) => item.claimId),
            decisions: [],
            attempts: [],
            acceptedClaimIds: [],
            finalDuration: null,
          };
          const optionalClaim = allowed
            .filter(
              (item) =>
                !(candidate.generationClaimIds ?? []).includes(item.claimId),
            )
            .sort((a, b) => {
              const role = ((x) =>
                /tradeoff|raising this level|size/i.test(
                  String(x.claim ?? x.text ?? x.evidence?.text ?? ""),
                )
                  ? 0
                  : 1)(a);
              const roleB = ((x) =>
                /tradeoff|raising this level|size/i.test(
                  String(x.claim ?? x.text ?? x.evidence?.text ?? ""),
                )
                  ? 0
                  : 1)(b);
              return (
                role - roleB ||
                (b.importance ?? 0) - (a.importance ?? 0) ||
                a.claimId.localeCompare(b.claimId)
              );
            })[0];
          if (optionalClaim) {
            candidate.optionalExpansion.decisions.push({
              claimId: optionalClaim.claimId,
              role: /tradeoff|raising this level|size/i.test(
                String(
                  optionalClaim.claim ??
                    optionalClaim.text ??
                    optionalClaim.evidence?.text ??
                    "",
                ),
              )
                ? "tradeoff"
                : "other",
              compatible: true,
              rejectionReason: null,
            });
            const optionalSection = {
              id: "section-expansion-optional-1",
              text: optionalClaim.evidence.text,
              purpose: "validated factual expansion",
              supportingClaimIds: [optionalClaim.claimId],
            };
            const nextDraft = {
              ...candidate.draft,
              body: [...candidate.draft.body, optionalSection],
            };
            const optionalReview = await review(optionalSection.text, [
              optionalClaim,
            ]);
            candidate.optionalExpansion.attempts.push({
              claimId: optionalClaim.claimId,
              generatedText: optionalSection.text,
              finalText: optionalSection.text,
              usedExactEvidenceFallback: true,
              groundingClassification: optionalReview.classification,
              validationResult: optionalReview.classification,
              rawValidationError: null,
              durationBefore: candidate.optionalExpansion.repairSourceDuration,
              durationAfter: calculateScriptQuality(assemble(nextDraft))
                .estimatedDurationSeconds,
              accepted: optionalReview.classification === "supported",
            });
            if (optionalReview.classification === "supported") {
              candidate.draft = nextDraft;
              candidate.checked = { ...candidate.checked, draft: nextDraft };
              candidate.generationClaimIds = [
                ...(candidate.requiredExpansionClaimIds ??
                  candidate.reworkExpansionClaimIds ??
                  candidate.generationClaimIds ??
                  []),
                ...(candidate.acceptedOptionalExpansionClaimIds ?? []),
                optionalClaim.claimId,
              ].filter(
                (claimId, index, array) => array.indexOf(claimId) === index,
              );
              candidate.acceptedOptionalExpansionClaimIds = [
                ...(candidate.acceptedOptionalExpansionClaimIds ?? []),
                optionalClaim.claimId,
              ].filter(
                (claimId, index, array) => array.indexOf(claimId) === index,
              );
              const optionalNarration = assemble(nextDraft);
              const optionalUsedClaimIds = [
                ...new Set(
                  sectionList(nextDraft).flatMap(
                    (section) => section.supportingClaimIds ?? [],
                  ),
                ),
              ];
              candidate.checked = {
                ...candidate.checked,
                draft: nextDraft,
                narration: optionalNarration,
                count: wordCount(optionalNarration),
                usedClaimIds: optionalUsedClaimIds,
              };
              candidate.quality = calculateScriptQuality(optionalNarration);
              candidate.editorialFailureReasons = editorialFailureReasons(
                candidate.hookScore,
                candidate.quality,
                nextDraft,
                "validated_claim_expansion",
                durationPolicy,
              );
              candidate.editoriallyEligible =
                candidate.editorialFailureReasons.length === 0;
              candidate.optionalExpansion.acceptedClaimIds.push(
                optionalClaim.claimId,
              );
              candidate.optionalExpansion.finalDuration =
                candidate.quality.estimatedDurationSeconds;
              candidate.optionalExpansion.finalSectionIds = sectionList(
                nextDraft,
              ).map((section) => section.id);
            }
          }
        }
        if (candidate.editoriallyEligible) continue;
        if (!deterministicRepairable) continue;
        const claim = allowed.find(
          (item) => item.claimId === candidate.generationClaimIds?.[0],
        );
        const safeAnchors = editorialAnchorTokens(
          candidate.draft?.hook?.text,
          `${job.topic ?? ""} ${claim?.evidence?.text ?? ""}`,
        );
        const repair = applyDeterministicEditorialDurationRepair({
          draft: candidate.draft,
          safeEditorialAnchors: safeAnchors,
          existingEditorialTexts: [
            ...(bound.reworkExcludedEditorialTexts ?? []),
            ...sectionList(candidate.draft)
              .filter((section) => section.supportingClaimIds.length === 0)
              .map((section) => section.text),
          ],
          durationBefore: candidate.quality?.estimatedDurationSeconds,
          config: durationConfig,
          discourseReference:
            classifyHookSemantics(candidate.draft?.hook?.text) ===
            "open_question"
              ? "that question"
              : classifyHookSemantics(candidate.draft?.hook?.text) ===
                  "open_hypothetical"
                ? "that scenario"
                : "that detail",
        });
        if (!repair.attempted) continue;
        candidate.deterministicDurationRepairAttempted = true;
        candidate.deterministicRepairEligible = true;
        candidate.deterministicDurationRepairProvisionalAccepted =
          repair.accepted;
        candidate.deterministicDurationRepairAccepted = repair.accepted;
        candidate.deterministicDurationRepairRole = repair.role;
        candidate.deterministicDurationRepairText = repair.text;
        candidate.deterministicDurationRepairDurationBefore =
          repair.durationBefore;
        candidate.deterministicDurationRepairDurationAfter =
          repair.durationAfter;
        candidate.deterministicDurationRepairRemainingDeficit =
          repair.remainingDeficit;
        candidate.deterministicDurationRepairRejectionReason =
          repair.rejectionReason;
        candidate.deterministicDurationRepairRawValidationError =
          repair.rawValidationError ?? null;
        candidate.durationRepairDiagnostics = [
          ...(candidate.durationRepairDiagnostics ?? []),
          ...repair.diagnostics.map((item) => ({
            ...item,
            kind: "deterministic",
          })),
        ];
        if (!repair.accepted) continue;
        const previousNarration = assemble(candidate.draft);
        const beforeFactual = sectionList(candidate.draft)
          .filter((section) => section.supportingClaimIds.length > 0)
          .map((section) => ({
            text: section.text,
            ids: [...section.supportingClaimIds],
          }));
        const afterFactual = sectionList(repair.draft)
          .filter((section) => section.supportingClaimIds.length > 0)
          .map((section) => ({
            text: section.text,
            ids: [...section.supportingClaimIds],
          }));
        const factualSectionsChanged =
          JSON.stringify(beforeFactual) !== JSON.stringify(afterFactual);
        let checked;
        try {
          if (factualSectionsChanged)
            throw new Error("deterministic_factual_mutation");
          const reviews = new Map(candidate.groundingReviews ?? []);
          checked = validateScriptDraft(repair.draft, allowed, reviews);
          await validateScriptDiscourse(checked.draft, allowed, review);
        } catch (error) {
          const reason = scriptDispositionForError(
            error instanceof Error ? error.message : String(error),
          );
          candidate.deterministicDurationRepairRejectionReason = reason;
          candidate.deterministicDurationRepairAccepted = 0;
          candidate.deterministicDurationRepairProvisionalAccepted =
            repair.accepted;
          candidate.repairRolledBack = true;
          candidate.durationRepairDiagnostics.push({
            kind: "deterministic",
            status: "rejected",
            reason,
            text: repair.text.join(" "),
            preDeterministicDuration: repair.durationBefore,
            postDeterministicDuration: repair.durationAfter,
            factualSectionsChanged,
            reusedGroundingReviewCount: (candidate.groundingReviews ?? [])
              .length,
            freshGroundingReviewCount: 0,
            deterministicEditorialSectionCount: repair.accepted,
            validationFailure: reason,
            repairRolledBack: true,
          });
          const rolledBackLedger = scriptLedger.find(
            (item) => item.candidateId === candidate.candidateId,
          );
          if (rolledBackLedger) {
            rolledBackLedger.deterministicDurationRepairAccepted = 0;
            rolledBackLedger.deterministicDurationRepairProvisionalAccepted =
              repair.accepted;
            rolledBackLedger.repairRolledBack = true;
          }
          continue;
        }
        const persistedRepairedDraft = applicationOwnedSectionIds(
          checked.draft,
        );
        candidate.draft = persistedRepairedDraft;
        candidate.checked = { ...checked, draft: persistedRepairedDraft };
        candidate.quality = calculateScriptQuality(checked.narration);
        candidate.editorialFailureReasons = editorialFailureReasons(
          candidate.hookScore,
          candidate.quality,
          checked.draft,
          candidate.reworkMode ?? null,
          durationPolicy,
        );
        candidate.editoriallyEligible =
          candidate.editorialFailureReasons.length === 0;
        const ledgerEntry = scriptLedger.find(
          (item) => item.candidateId === candidate.candidateId,
        );
        if (ledgerEntry) {
          ledgerEntry.deterministicDurationRepairAttempted = true;
          ledgerEntry.deterministicDurationRepairAccepted = repair.accepted;
          ledgerEntry.deterministicDurationRepairRole = repair.role;
          ledgerEntry.deterministicDurationRepairText = repair.text;
          ledgerEntry.deterministicDurationRepairDurationBefore =
            repair.durationBefore;
          ledgerEntry.deterministicDurationRepairDurationAfter =
            repair.durationAfter;
          ledgerEntry.deterministicDurationRepairRemainingDeficit =
            repair.remainingDeficit;
          ledgerEntry.deterministicDurationRepairRejectionReason =
            repair.rejectionReason;
          ledgerEntry.durationRepairDiagnostics = [
            ...(ledgerEntry.durationRepairDiagnostics ?? []),
            ...repair.diagnostics.map((item) => ({
              ...item,
              kind: "deterministic",
            })),
          ];
          ledgerEntry.addedEditorialWordCount = Math.max(
            0,
            wordCount(checked.narration) - wordCount(previousNarration),
          );
          ledgerEntry.durationAfter =
            candidate.quality.estimatedDurationSeconds;
          ledgerEntry.finalNarration = checked.narration;
          ledgerEntry.finalSections = sectionList(checked.draft).map(
            (section) => ({
              id: section.id,
              text: section.text,
              purpose: section.purpose,
              supportingClaimIds: [...(section.supportingClaimIds ?? [])],
            }),
          );
          ledgerEntry.editorialFailureReasons = [
            ...candidate.editorialFailureReasons,
          ];
          ledgerEntry.editorialDisposition =
            candidate.editorialFailureReasons[0] ?? "editorially_eligible";
          ledgerEntry.materialChange = ledgerEntry.addedEditorialWordCount > 0;
          if (candidate.editoriallyEligible) {
            ledgerEntry.terminalDisposition = "eligible_grounded";
            ledgerEntry.groundingState = "PASS";
            ledgerEntry.assemblyState = "PASS";
          }
        }
      }
      let factualReserveExhaustion = assessFactualReserveExhaustion(
        allowed,
        candidates,
        eligiblePool,
      );
      const reserveDiagnostics = assessFactualReserveTrigger(
        candidates,
        scriptLedger,
        SCRIPT_GENERATION_CONFIG.minimumGroundedScripts,
        factualReserveExhaustion.unattemptedDistinctFactualClaimCount,
        factualReserveExhaustion.opportunities,
        typeof generateHook === "function",
      );
      const {
        editoriallyEligiblePrimaryCount,
        requiredEditoriallyEligibleCount,
        editorialShortfall,
        rejectedGroundedCandidates,
        durationOnlyRejectedCandidates,
        reserveTrigger,
      } = reserveDiagnostics;
      if (reserveTrigger && !reworkLineageReuse.reused) {
        factualReserveExhaustion = await runFactualReserveAttempts({
          assessment: factualReserveExhaustion,
          allowed,
          researchValidationStageRunId: bound.row.id,
          eligiblePool,
          finalShortlist,
          candidates,
          scriptLedger,
          generateHook,
          generateEditorial,
          generateRestatement,
          review,
          topic: job.topic,
          contentType: job.content_type,
          requiredEditoriallyEligibleCount,
        });
      } else if (reworkLineageReuse.reused) {
        reserveDiagnostics.reserveSkipped = true;
        reserveDiagnostics.reserveSkipReason =
          bound.reworkMode === "validated_claim_expansion"
            ? "validated_claim_expansion_lineage_frozen"
            : "editorial_rework_factual_lineage_frozen";
        reserveDiagnostics.factualReserveSkipped = true;
        reworkLineageReuse.factualReserveSkipped = true;
        reworkLineageReuse.reserveSkipReason =
          reserveDiagnostics.reserveSkipReason;
        factualReserveExhaustion = {
          ...factualReserveExhaustion,
          factualReserveExhausted: false,
          reserveSkipped: true,
          factualReserveSkipped: true,
          reserveSkipReason: reserveDiagnostics.reserveSkipReason,
        };
      }
      const ledgerMetrics = diagnostics();
      reworkLineageReuse.freshHookGenerationCount =
        ledgerMetrics.freshHooksGenerated;
      reworkLineageReuse.reusedHookCount = ledgerMetrics.reusedHooks;
      ledgerMetrics.shortlistedHookIds = finalShortlist.map((h) => h.id);
      structurallyValidHookCount = ledgerMetrics.structurallyValid;
      newStructurallyValidCount = ledgerMetrics.newStructurallyValid;
      uniqueHookCount = ledgerMetrics.unique;
      duplicateCount = ledgerMetrics.duplicates;
      const eligibleHooks = ledgerMetrics.eligible;
      if (eligibleHooks < SCRIPT_GENERATION_CONFIG.minimumEligibleHooks)
        throw new HookOptimizationError(
          `Insufficient eligible hooks after bounded replenishment: ${eligibleHooks}/${SCRIPT_GENERATION_CONFIG.minimumEligibleHooks}`,
          { ...ledgerMetrics, failureClass: "insufficient_eligible_hooks" },
        );
      if (candidates.length < SCRIPT_GENERATION_CONFIG.minimumGroundedScripts)
        throw new ScriptOptimizationError(
          `Insufficient grounded script candidates after hook eligibility: ${candidates.length}/${SCRIPT_GENERATION_CONFIG.minimumGroundedScripts}`,
          {
            ...ledgerMetrics,
            failureClass: "insufficient_grounded_scripts",
            reserveExhaustion: {
              availableValidatedClaimCount:
                factualReserveExhaustion.availableValidatedClaimCount,
              attemptedDistinctFactualClaimCount:
                factualReserveExhaustion.attemptedDistinctFactualClaimCount,
              unattemptedDistinctFactualClaimCount:
                factualReserveExhaustion.unattemptedDistinctFactualClaimCount,
              reserveAttemptCount:
                factualReserveExhaustion.reserveAttemptCount,
              reserveAcceptedCandidateCount:
                factualReserveExhaustion.reserveAcceptedCandidateCount,
              factualReserveExhausted:
                factualReserveExhaustion.factualReserveExhausted,
              opportunities: factualReserveExhaustion.opportunities
                .slice(0, 12)
                .map((opportunity) => ({
                  claimId: opportunity.claimId,
                  hookId: opportunity.hookId,
                  status: opportunity.status,
                  scriptAttempted: opportunity.scriptAttempted,
                })),
            },
            reserveDiagnostics,
            scriptPathAccounting: {
              requiredGroundedPaths:
                SCRIPT_GENERATION_CONFIG.minimumGroundedScripts,
              groundedPaths: candidates.length,
              primaryDraftAttemptLimit:
                SCRIPT_GENERATION_CONFIG.maxScriptDraftAttempts,
              primaryDraftAttempts: scriptLedger.filter(
                (decision) =>
                  !String(decision.candidateId ?? "").startsWith(
                    "reserve-script-",
                  ),
              ).length,
              reserveOpportunityCount:
                factualReserveExhaustion.opportunities.length,
              reserveAttempts: factualReserveExhaustion.reserveAttemptCount,
              reserveAcceptedCandidates:
                factualReserveExhaustion.reserveAcceptedCandidateCount,
              reserveExhausted:
                factualReserveExhaustion.factualReserveExhausted,
              reserveOutcomes: factualReserveExhaustion.opportunities
                .slice(0, 12)
                .map(
                (opportunity) => ({
                  claimId: opportunity.claimId,
                  hookId: opportunity.hookId,
                  status: opportunity.status,
                  scriptAttempted: opportunity.scriptAttempted,
                }),
                ),
            },
            reworkLineageReuse,
            reworkMode: bound.reworkMode,
            availableScriptSafeClaimIds:
              reworkLineageReuse.availableScriptSafeClaimIds ?? [],
            selectedValidatedClaimIds:
              reworkLineageReuse.selectedValidatedClaimIds ?? [],
          },
        );
      candidates.sort(
        (a, b) =>
          b.hookScore.finalScore - a.hookScore.finalScore ||
          a.id.localeCompare(b.id),
      );
      const eligibleHookIds = new Set(finalShortlist.map((h) => h.id));
      if (candidates.some((candidate) => !eligibleHookIds.has(candidate.id)))
        throw new Error("INTERNAL_SHORTLIST_LINEAGE_INVARIANT");
      const scriptCandidates = candidates.map((candidate, index) => {
        const generationMode =
          candidate.reworkMode ??
          (candidate.generationClaimIds?.length > 1
            ? "validated_claim_expansion"
            : "single_claim");
        const finalized = finalizeCandidateDraft(
          candidate.draft,
          candidate.requiredExpansionClaimIds ??
            candidate.reworkExpansionClaimIds ??
            [],
          candidate.acceptedOptionalExpansionClaimIds ??
            candidate.optionalExpansion?.acceptedClaimIds ??
            [],
          generationMode,
        );
        const canonicalDraft = finalized.draft;
        const finalNarration = finalized.narration;
        const finalWordCount = finalized.wordCount;
        const factualSectionClaimIds = finalized.factualSectionClaimIds;
        const requiredExpansionClaimIds = finalized.requiredExpansionClaimIds;
        const acceptedOptionalExpansionClaimIds =
          finalized.acceptedOptionalExpansionClaimIds;
        const finalGenerationClaimIds =
          generationMode === "validated_claim_expansion"
            ? finalized.generationClaimIds
            : [...(candidate.generationClaimIds ?? [])];
        const content = {
          hook: canonicalDraft.hook,
          body: canonicalDraft.body,
          closing: canonicalDraft.closing,
          fullNarration: finalNarration,
          wordCount: finalWordCount,
        };
        const grounding = {
          allowedClaimIds: allowed.map((c) => c.claimId).sort(),
          usedClaimIds: factualSectionClaimIds,
          unsupportedClaimIds: [],
          factualValidationPassed: true,
        };
        const lockedSection = [
          content.hook,
          ...content.body,
          content.closing,
        ].find((section) => section.supportingClaimIds.length === 1);
        const lockedFact = lockedSection
          ? {
              text: lockedSection.text,
              generationClaimId: lockedSection.supportingClaimIds[0],
            }
          : void 0;
        return {
          id: `script-${index + 1}`,
          hookCandidateId: candidate.id,
          narrativeSpine: candidate.narrativeSpine,
          hookClaimIds: [...content.hook.supportingClaimIds],
          // Validated optional expansions may add claims after the initial
          // candidate spine was selected. Bind the final evidence scope to
          // the finalized generation lineage so every persisted citation is
          // covered by the candidate-specific evidence set.
          scriptEvidenceClaimIds: [...finalGenerationClaimIds],
          usedClaimIds: [...factualSectionClaimIds],
          generationClaimIds: finalGenerationClaimIds,
          generationMode,
          requiredExpansionClaimIds,
          acceptedOptionalExpansionClaimIds,
          lockedFact,
          assemblyExecuted: true,
          eligible: true,
          editoriallyEligible:
            deps.editorialQualityGate === false
              ? true
              : candidate.editoriallyEligible,
          editorialDisposition:
            deps.editorialQualityGate === false
              ? "editorially_eligible"
              : (candidate.editorialFailureReasons[0] ??
                "editorially_eligible"),
          editorialFailureReasons:
            deps.editorialQualityGate === false
              ? []
              : candidate.editorialFailureReasons,
          payoffEvaluation: candidate.payoffEvaluation,
          restatementCount: candidate.restatementCount ?? 0,
          restatementAttempts:
            candidate.restatementAttempts ?? candidate.restatementCount ?? 0,
          restatementAttemptDiagnostics: (
            candidate.restatementAttemptDiagnostics ?? []
          ).map((item) =>
            serializeRestatementAttemptDiagnostic(item, candidate),
          ),
          rawWrapper: candidate.rawWrapper,
          acceptedWrapper: candidate.acceptedWrapper,
          wrapperFallbackUsed: candidate.wrapperFallbackUsed,
          wordCount: finalWordCount,
          estimatedDurationSeconds:
            calculateScriptQuality(finalNarration).estimatedDurationSeconds,
          qualityScores: candidate.quality.dimensions,
          penalties: [
            ...candidate.hookScore.penalties,
            ...candidate.quality.penalties,
          ],
          finalScore:
            (candidate.quality.finalScore + candidate.hookScore.finalScore) / 2,
          rejectionReasons: [],
          content,
          grounding,
          restatementDiagnostics: candidate.restatementDiagnostics,
          candidate,
        };
      });
      const finalGroundedHookIds = new Set(
        scriptLedger
          .filter(
            (d) =>
              d.terminalDisposition === "eligible_grounded" &&
              d.groundingPassed === true &&
              d.unsupportedSegments === 0,
          )
          .map((d) => d.hookCandidateId),
      );
      if (
        scriptCandidates.some(
          (candidate) => !finalGroundedHookIds.has(candidate.hookCandidateId),
        )
      )
        throw new Error("INTERNAL_SCRIPT_ACCOUNTING_INCONSISTENCY");
      const editoriallyEligibleCandidates = scriptCandidates.filter(
        (candidate) => candidate.editoriallyEligible,
      );
      const editoriallyRejectedGroundedScriptCount =
        scriptCandidates.length - editoriallyEligibleCandidates.length;
      const gateEnabled = deps.editorialQualityGate !== false;
      const bestGroundedCandidates = scriptCandidates.map((candidate) => ({
        hookId: candidate.hookCandidateId,
        duration: candidate.estimatedDurationSeconds,
        hookScore:
          candidate.hookScore ??
          candidate.candidate?.hookScore?.finalScore ??
          null,
        scriptQualityScore:
          (candidate.scriptQualityScore ?? candidate.qualityScores)
            ? (candidate.qualityScores.finalScore ??
              candidate.candidate?.quality?.finalScore ??
              null)
            : null,
        finalEditorialScore: candidate.finalScore,
        editorialFailures: [...candidate.editorialFailureReasons],
        generationClaimIds: [...candidate.generationClaimIds],
        factualSegments: candidate.candidate?.checked
          ? scriptSegmentCounts(candidate.candidate.checked.draft, true)
              .factualSegments
          : 0,
        supportedSegments: candidate.candidate?.checked
          ? scriptSegmentCounts(candidate.candidate.checked.draft, true)
              .supportedSegments
          : 0,
      }));
      const durationOnlyFailure =
        scriptCandidates.length >=
          SCRIPT_GENERATION_CONFIG.minimumGroundedScripts &&
        scriptCandidates.every(
          (candidate) =>
            candidate.editorialFailureReasons.length === 1 &&
            candidate.editorialFailureReasons[0] ===
              "editorial_duration_failure",
        );
      const repairEntries = scriptLedger.filter(
        (decision) =>
          decision.repairReason === "editorial_duration_failure" ||
          decision.durationRepairAttempts > 0 ||
          decision.candidateCreated === false,
      );
      const acceptedExtensions = repairEntries.filter(
        (decision) =>
          decision.candidateCreated === true &&
          (decision.addedEditorialWordCount ?? 0) > 0,
      ).length;
      const repairRejectionReasons = [
        ...new Set(
          repairEntries.flatMap(
            (decision) =>
              decision.componentFailureReasons ??
              decision.editorialFailureReasons ??
              (decision.terminalDisposition
                ? [decision.terminalDisposition]
                : []),
          ),
        ),
      ];
      const repairExhaustion = {
        attempted: repairEntries.length > 0,
        componentAttempts: repairEntries.reduce(
          (total, decision) =>
            total +
            ((decision.componentAttempts ?? 0) +
              (decision.durationRepairAttempts ?? 0)),
          0,
        ),
        acceptedExtensions,
        rejectionReasons: repairRejectionReasons,
      };
      const failureClass =
        durationOnlyFailure &&
        repairExhaustion.attempted &&
        factualReserveExhaustion.factualReserveExhausted
          ? "insufficient_script_evidence_for_duration"
          : "insufficient_editorial_quality";
      const effectiveFactualClaimCount = new Set(
        scriptCandidates.flatMap((candidate) => candidate.generationClaimIds),
      ).size;
      const primaryDeterministicRepairs = candidates
        .filter(
          (candidate) =>
            !String(candidate.candidateId ?? "").startsWith(
              "reserve-script-",
            ) && candidate.deterministicDurationRepairAttempted,
        )
        .map((candidate) => ({
          hookId: candidate.id,
          candidateId: candidate.candidateId,
          attempted: candidate.deterministicDurationRepairAttempted,
          accepted: candidate.deterministicDurationRepairAccepted,
          provisionalAccepted:
            candidate.deterministicDurationRepairProvisionalAccepted ?? 0,
          repairRolledBack: candidate.repairRolledBack === true,
          role: candidate.deterministicDurationRepairRole,
          text: candidate.deterministicDurationRepairText,
          durationBefore: candidate.deterministicDurationRepairDurationBefore,
          durationAfter: candidate.deterministicDurationRepairDurationAfter,
          remainingDeficit:
            candidate.deterministicDurationRepairRemainingDeficit,
          rejectionReason: candidate.deterministicDurationRepairRejectionReason,
          diagnostics: candidate.durationRepairDiagnostics ?? [],
        }));
      const primaryEditorialRepairDiagnostics = candidates
        .filter(
          (candidate) =>
            !String(candidate.candidateId ?? "").startsWith("reserve-script-"),
        )
        .map((candidate) => ({
          hookCandidateId: candidate.id,
          sourceScriptCandidateId: candidate.sourceScriptCandidateId ?? null,
          baselineDuration: candidate.baselineDuration ?? null,
          originalBaselineDuration:
            candidate.originalBaselineDuration ??
            candidate.baselineDuration ??
            null,
          repairSourceDuration: candidate.repairSourceDuration ?? null,
          durationDeficitBefore: candidate.durationDeficitBefore ?? null,
          wrapperAttempts: candidate.wrapperAttempts ?? [],
          wrapperFallbackUsed: candidate.wrapperFallbackUsed ?? false,
          acceptedWrapper: candidate.acceptedWrapper ?? null,
          generatedEditorialTexts: candidate.generatedEditorialTexts ?? [],
          editorialRejections: candidate.editorialRejections ?? [],
          restatementAttempts: candidate.restatementAttempts ?? 0,
          excludedRestatementMatches:
            candidate.restatementAttemptDiagnostics ?? [],
          durationAfterLlmEditorial:
            candidate.durationAfterLlmEditorial ??
            candidate.quality?.estimatedDurationSeconds ??
            null,
          deterministicRepairEligible:
            candidate.deterministicRepairEligible ?? false,
          deterministicRepairAttempted:
            candidate.deterministicDurationRepairAttempted ?? false,
          deterministicRepairAccepted:
            candidate.deterministicDurationRepairAccepted ?? false,
          deterministicRepairRejectionReason:
            candidate.deterministicDurationRepairRejectionReason ?? null,
          finalDuration: candidate.quality?.estimatedDurationSeconds ?? null,
          scriptQualityScores: candidate.quality?.dimensions ?? null,
          scriptQualityFinalScore: candidate.quality?.finalScore ?? null,
          scriptQualityPenalties: candidate.quality?.penalties ?? [],
          hookScore: candidate.hookScore ?? null,
          finalEditorialScore:
            candidate.quality && candidate.hookScore
              ? (candidate.quality.finalScore + candidate.hookScore.finalScore) / 2
              : null,
          scoreThresholds: {
            minimumHookEditorialScore:
              SCRIPT_GENERATION_CONFIG.minimumHookEditorialScore,
            minimumScriptQualityScore:
              SCRIPT_GENERATION_CONFIG.minimumScriptQualityScore,
            minimumFinalEditorialScore:
              SCRIPT_GENERATION_CONFIG.minimumFinalEditorialScore,
          },
          finalSections: sectionList(candidate.draft ?? { hook: { text: "", supportingClaimIds: [] }, body: [], closing: { text: "", supportingClaimIds: [] } })
            .slice(0, 10)
            .map((section) => ({
              id: String(section.id ?? "").slice(0, 100),
              purpose: String(section.purpose ?? "").slice(0, 120),
              text: String(section.text ?? "").slice(0, 600),
              supportingClaimIds: (section.supportingClaimIds ?? []).slice(0, 8),
            })),
          finalEditorialFailures: candidate.editorialFailureReasons ?? [],
        }));
      const qualityMetrics = {
        ...ledgerMetrics,
        scriptDraftsAttempted: scriptLedger.length,
        structurallyValidScriptDrafts: scriptLedger.filter(
          (d) => d.structurallyValid,
        ).length,
        groundedScripts: scriptCandidates.length,
        rejectedScriptDrafts: scriptLedger.filter(
          (d) =>
            d.structurallyValid &&
            d.terminalDisposition !== "eligible_grounded",
        ).length,
        scriptDecisions: [...scriptLedger],
        editoriallyEligibleScriptCount: editoriallyEligibleCandidates.length,
        editoriallyRejectedGroundedScriptCount,
        failureClass,
        requiredDurationMin:
          durationPolicy.minimumSeconds,
        requiredDurationMax:
          durationPolicy.maximumSeconds,
        preferredDurationMin:
          durationPolicy.preferredMinimumSeconds,
        preferredDurationMax:
          durationPolicy.preferredMaximumSeconds,
        narrationWordsPerMinute:
          SCRIPT_GENERATION_CONFIG.narrationWordsPerMinute,
        bestGroundedCandidates,
        repairExhaustion,
        reserveDiagnostics,
        primaryDeterministicRepairs,
        primaryEditorialRepairDiagnostics,
        reworkLineageReuse,
        effectiveFactualClaimCount,
        executionId,
        eligibilityContractVersion: SCRIPT_REWORK_ELIGIBILITY_CONTRACT_VERSION,
        factualReserveExhausted:
          factualReserveExhaustion.factualReserveExhausted,
        reserveExhaustion: factualReserveExhaustion,
      };
      if (
        gateEnabled &&
        editoriallyEligibleCandidates.length <
          SCRIPT_GENERATION_CONFIG.minimumGroundedScripts
      )
        throw new ScriptOptimizationError(
          `Insufficient editorially eligible grounded scripts: ${editoriallyEligibleCandidates.length}/${SCRIPT_GENERATION_CONFIG.minimumGroundedScripts} (${failureClass})`,
          qualityMetrics,
        );
      const selectable = gateEnabled
        ? editoriallyEligibleCandidates
        : scriptCandidates;
      selectable.sort(
        (a, b) => b.finalScore - a.finalScore || a.id.localeCompare(b.id),
      );
      const selected = selectable[0];
      const selectedSource = selected.candidate;
      if (selectedSource?.reworkMode === "validated_claim_expansion") {
        const optional = selectedSource.optionalExpansion;
        optionalExpansionOutcomeDiagnostics = optional
          ? {
              attempted: Boolean(optional.attempted),
              candidateId:
                selectedSource.candidateId ?? selectedSource.id ?? null,
              durationBefore: optional.repairSourceDuration ?? null,
              durationAfter:
                optional.finalDuration ??
                selectedSource.quality?.estimatedDurationSeconds ??
                null,
              poolClaimIds: optional.poolClaimIds ?? [],
              attemptedClaimIds: (optional.attempts ?? []).map(
                (item) => item.claimId,
              ),
              acceptedClaimIds: [
                ...(selectedSource.acceptedOptionalExpansionClaimIds ??
                  optional.acceptedClaimIds ??
                  []),
              ],
              finalAccepted: Boolean(
                (
                  selectedSource.acceptedOptionalExpansionClaimIds ??
                  optional.acceptedClaimIds ??
                  []
                ).length > 0,
              ),
              finalSectionIds: optional.finalSectionIds ?? [],
            }
          : {
              attempted: false,
              inheritedAcceptedClaimIds: [
                ...(selectedSource.acceptedOptionalExpansionClaimIds ?? []),
              ],
              reason: selectedSource.reworkLineage
                ? "previous_expansion_lineage_frozen"
                : "optional_expansion_not_run",
              candidateId:
                selectedSource.candidateId ?? selectedSource.id ?? null,
            };
      }
      const selectedContent = {
        contentType: job.content_type,
        language: "en",
        targetDurationSeconds:
          job.content_type === "short"
            ? SCRIPT_GENERATION_CONFIG.shortDurationSeconds
            : 120,
        hook: selected.content.hook,
        body: selected.content.body,
        closing: selected.content.closing,
        fullNarration: selected.content.fullNarration,
        wordCount: selected.content.wordCount,
      };
      const assembledSelectedNarration = assemble({
        hook: selected.content.hook,
        body: selected.content.body,
        closing: selected.content.closing,
      });
      if (
        assembledSelectedNarration.replace(/\s+/g, " ").trim() !==
        String(selectedContent.fullNarration ?? "")
          .replace(/\s+/g, " ")
          .trim()
      )
        throw new ScriptOptimizationError(
          "Optimized candidate narration does not match final draft",
          {
            failureClass: "optimized_candidate_validation_failure",
            optimizedCandidate: selected.candidate,
          },
        );
      const selectedGrounding = selected.grounding;
      final = ScriptGenerationOutputV2Schema.parse({
        version: 2,
        bindings: {
          researchValidationStageRunId: bound.row.id,
          researchStageRunId: validation.researchStageRunId,
          researchRunId: validation.researchRunId,
          verificationRunId: validation.verificationRunId,
        },
        optimization: {
          hookCandidates: eligiblePool.map((c) => ({
            id: c.id,
            text: c.draft.hook.text,
            supportingClaimIds: c.draft.hook.supportingClaimIds,
            eligible: true,
            candidateSource: c.candidateSource ?? "model_generated",
            ...(c.proposalClaimId ? { proposalClaimId: c.proposalClaimId } : {}),
            dimensionScores: c.hookScore.dimensions,
            penalties: c.hookScore.penalties,
            finalScore: c.hookScore.finalScore,
          })),
          selectedHookIds: finalShortlist.map((c) => c.id),
          scriptCandidates: scriptCandidates.map(
            ({ candidate, ...value }) => value,
          ),
          selectedScriptCandidateId: selected.id,
          metrics: {
            rawHookCount,
            structurallyValidHookCount,
            uniqueHookCount,
            groundedEligibleHookCount: eligiblePool.length,
            scriptDraftAttempts: scriptLedger.length,
            groundedScriptCount: scriptCandidates.length,
            editoriallyEligibleScriptCount:
              editoriallyEligibleCandidates.length,
            editoriallyRejectedGroundedScriptCount,
            durationPolicy: {
              format: durationPolicy.format,
              ...durationPolicy,
            },
          },
          selection: {
            method: "deterministic_score",
            comparativeUsed: false,
            comparatorConfidence: null,
          },
        },
        content: selectedContent,
        grounding: selectedGrounding,
        generation: {
          provider: selectedSource.provider,
          model: selectedSource.model,
          generationTokensPerSecond: selectedSource.rate,
          attempt: 1,
        },
        generatedAt: new Date().toISOString(),
      });
      const finalCandidate =
        final.optimization?.scriptCandidates?.find(
          (candidate) =>
            candidate.id === final.optimization.selectedScriptCandidateId,
        ) || final.optimization?.scriptCandidates?.[0];
      if (finalCandidate?.generationMode === "validated_claim_expansion") {
        const generatedIds = finalCandidate.generationClaimIds ?? [];
        const usedIds = finalCandidate.grounding?.usedClaimIds ?? [];
        const sections = [
          ...(finalCandidate.content?.body ?? []),
          finalCandidate.content?.closing,
        ].filter(Boolean);
        const sectionIds = sections.flatMap(
          (section) => section.supportingClaimIds ?? [],
        );
        const requiredIds =
          finalCandidate.requiredExpansionClaimIds ?? generatedIds;
        const optionalIds =
          finalCandidate.acceptedOptionalExpansionClaimIds ?? [];
        const set = (values) => [...new Set(values ?? [])];
        const missing = (all, values) =>
          set(all).filter((id) => !set(values).includes(id));
        const extra = (values, all) =>
          set(values).filter((id) => !set(all).includes(id));
        const dup = (values) =>
          set(values).filter(
            (id) => (values ?? []).filter((value) => value === id).length > 1,
          );
        optimizedCandidateValidationDiagnostics = {
          generationMode: finalCandidate.generationMode,
          candidateId: finalCandidate.id,
          hookCandidateId: finalCandidate.hookCandidateId,
          requiredExpansionClaimIds: requiredIds,
          acceptedOptionalExpansionClaimIds: optionalIds,
          generationClaimIds: generatedIds,
          usedClaimIds: usedIds,
          factualSectionClaimIds: sectionIds,
          requiredCanonicalSet: set(requiredIds),
          optionalCanonicalSet: set(optionalIds),
          generationCanonicalSet: set(generatedIds),
          usedCanonicalSet: set(usedIds),
          sectionCanonicalSet: set(sectionIds),
          missingRequiredGenerationClaimIds: missing(requiredIds, generatedIds),
          missingRequiredUsedClaimIds: missing(requiredIds, usedIds),
          missingRequiredSectionClaimIds: missing(requiredIds, sectionIds),
          missingOptionalGenerationClaimIds: missing(optionalIds, generatedIds),
          missingOptionalUsedClaimIds: missing(optionalIds, usedIds),
          missingOptionalSectionClaimIds: missing(optionalIds, sectionIds),
          extraGenerationClaimIds: extra(generatedIds, [
            ...requiredIds,
            ...optionalIds,
          ]),
          extraUsedClaimIds: extra(usedIds, [...requiredIds, ...optionalIds]),
          extraSectionClaimIds: extra(sectionIds, [
            ...requiredIds,
            ...optionalIds,
          ]),
          duplicateGenerationClaimIds: dup(generatedIds),
          duplicateUsedClaimIds: dup(usedIds),
          duplicateSectionClaimIds: dup(sectionIds),
          generatedSetMatchesFinalFactualSet:
            set(generatedIds).sort().join(",") ===
            set(sectionIds).sort().join(","),
          usedSetMatchesFinalFactualSet:
            set(usedIds).sort().join(",") === set(sectionIds).sort().join(","),
          requiredCoveragePassed:
            missing(requiredIds, generatedIds).length === 0 &&
            missing(requiredIds, usedIds).length === 0 &&
            missing(requiredIds, sectionIds).length === 0,
          optionalCoveragePassed:
            missing(optionalIds, generatedIds).length === 0 &&
            missing(optionalIds, usedIds).length === 0 &&
            missing(optionalIds, sectionIds).length === 0,
          failureReason: null,
        };
        optimizedCandidateSnapshotDiagnostics = {
          candidateId: finalCandidate.id,
          hookCandidateId: finalCandidate.hookCandidateId,
          generationMode: finalCandidate.generationMode,
          duration: finalCandidate.estimatedDurationSeconds ?? null,
          finalNarration: finalCandidate.content?.fullNarration ?? null,
          generationClaimIds: generatedIds,
          usedClaimIds: usedIds,
          requiredExpansionClaimIds: requiredIds,
          acceptedOptionalExpansionClaimIds: optionalIds,
          sections: sections.map((section) => ({
            id: section.id,
            purpose: section.purpose,
            text: section.text,
            supportingClaimIds: [...(section.supportingClaimIds ?? [])],
          })),
        };
        if (!optionalExpansionOutcomeDiagnostics) {
          optionalExpansionOutcomeDiagnostics = {
            attempted: false,
            reason: "optional_expansion_not_run",
          };
        }
      }
      final = persistValidatedScriptOutput(db, jobId, stage.id, final);
      appendResearchEvent(db, jobId, "script_optimization_completed", {
        stageAttempt: 1,
        hookCandidateCount: eligiblePool.length,
        eligibleHookCount: eligiblePool.length,
        shortlistedHookCount: finalShortlist.length,
        scriptCandidateCount: scriptCandidates.length,
        groundedScriptCount: scriptCandidates.length,
        editoriallyEligibleScriptCount: editoriallyEligibleCandidates.length,
        selectedHookId: selected.hookCandidateId,
        selectedScriptCandidateId: selected.id,
        selectedFinalScore: selected.finalScore,
        selectionMethod: "deterministic_score",
        comparativeUsed: false,
        model: selectedSource.model,
        reworkLineageReuse,
        primaryDeterministicRepairs,
        optimizedCandidateValidation: optimizedCandidateValidationDiagnostics,
        optionalExpansionOutcome: optionalExpansionOutcomeDiagnostics,
        wordingDiff: selectedSource.wordingDiff ?? [],
      });
      return {
        status: "completed",
        output: final,
        job: advancePipelineStage(db, jobId),
      };
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (!generate) throw new Error("Script generator is unavailable");
        const generated = await withDefaultProviderSubstage("script_draft", () => generate({
          topic: job.topic,
          contentType: job.content_type,
          claims: allowed,
          attempt,
          failure,
          editorialFeedback: bound.editorialFeedback,
        }), { caller: "legacy_script_generator" });
        const draftResult = ScriptDraftSchema.safeParse(generated.draft);
        if (!draftResult.success) {
          const keys =
            generated.draft && typeof generated.draft === "object"
              ? Object.keys(generated.draft).slice(0, 20).sort().join(", ")
              : "none";
          throw new Error(
            `Script draft validation failed. Returned top-level keys: ${keys}. Required top-level fields: hook, body, closing.`,
          );
        }
        generated.draft = draftResult.data;
        const reviews = new Map();
        for (const section of sectionList(generated.draft))
          for (const claimId of [...new Set(section.supportingClaimIds)])
            reviews.set(
              `${section.id}:${claimId}`,
              await review(
                section.text,
                [allowed.find((c) => c.claimId === claimId)].filter(Boolean),
              ),
            );
        const checked = validateScriptDraft(generated.draft, allowed, reviews);
        await validateScriptDiscourse(checked.draft, allowed, review);
        const persistedDraft = applicationOwnedSectionIds(checked.draft);
        const content = {
          contentType: job.content_type,
          language: "en",
          targetDurationSeconds:
            job.content_type === "short"
              ? SCRIPT_GENERATION_CONFIG.shortDurationSeconds
              : 120,
          hook: persistedDraft.hook,
          body: persistedDraft.body,
          closing: persistedDraft.closing,
          fullNarration: checked.narration,
          wordCount: checked.count,
        };
        const grounding = {
          allowedClaimIds: allowed.map((c) => c.claimId).sort(),
          usedClaimIds: checked.usedClaimIds,
          unsupportedClaimIds: [],
          factualValidationPassed: true,
        };
        const hookScore = calculateHookScore(checked.draft.hook.text);
        const quality = calculateScriptQuality(content.fullNarration);
        const scriptCandidate = {
          id: `script-${attempt}`,
          hookCandidateId: checked.draft.hook.id,
          eligible: true,
          wordCount: checked.count,
          estimatedDurationSeconds: quality.estimatedDurationSeconds,
          qualityScores: quality.dimensions,
          penalties: quality.penalties,
          finalScore: (quality.finalScore + hookScore.finalScore) / 2,
          rejectionReasons: [],
          content: {
            hook: content.hook,
            body: content.body,
            closing: content.closing,
            fullNarration: content.fullNarration,
            wordCount: content.wordCount,
          },
          grounding,
        };
        final = ScriptGenerationOutputV2Schema.parse({
          version: 2,
          bindings: {
            researchValidationStageRunId: boundValidation(db, jobId, stage.id)
              .row.id,
            researchStageRunId: validation.researchStageRunId,
            researchRunId: validation.researchRunId,
            verificationRunId: validation.verificationRunId,
          },
          optimization: {
            hookCandidates: [
              {
                id: checked.draft.hook.id,
                text: checked.draft.hook.text,
                supportingClaimIds: checked.draft.hook.supportingClaimIds,
                eligible: true,
                dimensionScores: hookScore.dimensions,
                penalties: hookScore.penalties,
                finalScore: hookScore.finalScore,
              },
            ],
            selectedHookIds: [checked.draft.hook.id],
            scriptCandidates: [scriptCandidate],
            selectedScriptCandidateId: scriptCandidate.id,
            selection: {
              method: "deterministic_score",
              comparativeUsed: false,
              comparatorConfidence: null,
            },
          },
          content,
          grounding,
          generation: {
            provider: generated.provider,
            model: generated.model,
            generationTokensPerSecond: generated.generationTokensPerSecond,
            attempt,
          },
          generatedAt: new Date().toISOString(),
        });
        break;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }
    if (!final)
      throw new Error(
        `Unable to generate a grounded script after ${maxAttempts} attempt(s): ${failure ?? "unknown grounding failure"}`,
      );
    final = persistValidatedScriptOutput(db, jobId, stage.id, final);
    appendResearchEvent(db, jobId, "script_generation_completed", {
      researchValidationStageRunId: final.bindings.researchValidationStageRunId,
      allowedClaimCount: final.grounding.allowedClaimIds.length,
      usedClaimCount: final.grounding.usedClaimIds.length,
      wordCount: final.content.wordCount,
      groundingPassed: true,
      model: final.generation.model,
      attempt: final.generation.attempt,
    });
    return {
      status: "completed",
      output: final,
      job: advancePipelineStage(db, jobId),
    };
  } catch (error) {
    if (
      error instanceof HookOptimizationError ||
      error instanceof ScriptOptimizationError ||
      error instanceof HookDecisionLedgerInvariantError ||
      /Optimized (?:expansion candidate claim coverage is invalid|script candidate must have exactly one generation claim)/.test(
        error instanceof Error ? error.message : String(error),
      )
    ) {
      const diagnostics = error.diagnostics ?? {};
      const optimizedCandidate =
        diagnostics?.optimizedCandidate ??
        diagnostics?.bestGroundedCandidates?.[0] ??
        null;
      const candidateGenerationIds =
        optimizedCandidate?.generationClaimIds ?? [];
      const candidateUsedIds =
        optimizedCandidate?.grounding?.usedClaimIds ?? [];
      const candidateSections = [
        ...(optimizedCandidate?.content?.body ?? []),
        optimizedCandidate?.content?.closing,
      ].filter(Boolean);
      const requiredExpansionClaimIds =
        optimizedCandidate?.requiredExpansionClaimIds ??
        (optimizedCandidate?.generationMode === "validated_claim_expansion"
          ? candidateGenerationIds
          : []);
      const acceptedOptionalExpansionClaimIds =
        optimizedCandidate?.acceptedOptionalExpansionClaimIds ?? [];
      const claimSet = (values) => [...new Set(values ?? [])];
      const sectionClaimIds = candidateSections.flatMap(
        (section) => section.supportingClaimIds ?? [],
      );
      const missing = (all, values) =>
        claimSet(all).filter((id) => !claimSet(values).includes(id));
      const extras = (values, all) =>
        claimSet(values).filter((id) => !claimSet(all).includes(id));
      const duplicates = (values) =>
        claimSet(values).filter(
          (id) => (values ?? []).filter((value) => value === id).length > 1,
        );
      const optimizedCandidateValidation =
        optimizedCandidate?.generationMode === "validated_claim_expansion"
          ? {
              generationMode: optimizedCandidate.generationMode,
              candidateId: optimizedCandidate.id,
              hookCandidateId: optimizedCandidate.hookCandidateId,
              requiredExpansionClaimIds,
              acceptedOptionalExpansionClaimIds,
              generationClaimIds: candidateGenerationIds,
              usedClaimIds: candidateUsedIds,
              factualSectionClaimIds: sectionClaimIds,
              missingRequiredGenerationClaimIds: missing(
                requiredExpansionClaimIds,
                candidateGenerationIds,
              ),
              missingRequiredUsedClaimIds: missing(
                requiredExpansionClaimIds,
                candidateUsedIds,
              ),
              missingRequiredSectionClaimIds: missing(
                requiredExpansionClaimIds,
                sectionClaimIds,
              ),
              missingOptionalGenerationClaimIds: missing(
                acceptedOptionalExpansionClaimIds,
                candidateGenerationIds,
              ),
              missingOptionalUsedClaimIds: missing(
                acceptedOptionalExpansionClaimIds,
                candidateUsedIds,
              ),
              missingOptionalSectionClaimIds: missing(
                acceptedOptionalExpansionClaimIds,
                sectionClaimIds,
              ),
              extraGenerationClaimIds: extras(candidateGenerationIds, [
                ...requiredExpansionClaimIds,
                ...acceptedOptionalExpansionClaimIds,
              ]),
              extraUsedClaimIds: extras(candidateUsedIds, [
                ...requiredExpansionClaimIds,
                ...acceptedOptionalExpansionClaimIds,
              ]),
              extraSectionClaimIds: extras(sectionClaimIds, [
                ...requiredExpansionClaimIds,
                ...acceptedOptionalExpansionClaimIds,
              ]),
              duplicateGenerationClaimIds: duplicates(candidateGenerationIds),
              duplicateUsedClaimIds: duplicates(candidateUsedIds),
              duplicateSectionClaimIds: duplicates(sectionClaimIds),
              generatedSetMatchesFinalFactualSet:
                claimSet(candidateGenerationIds).sort().join(",") ===
                claimSet(sectionClaimIds).sort().join(","),
              requiredCoveragePassed:
                missing(requiredExpansionClaimIds, candidateGenerationIds)
                  .length === 0 &&
                missing(requiredExpansionClaimIds, candidateUsedIds).length ===
                  0 &&
                missing(requiredExpansionClaimIds, sectionClaimIds).length ===
                  0,
              optionalCoveragePassed:
                missing(
                  acceptedOptionalExpansionClaimIds,
                  candidateGenerationIds,
                ).length === 0 &&
                missing(acceptedOptionalExpansionClaimIds, candidateUsedIds)
                  .length === 0 &&
                missing(acceptedOptionalExpansionClaimIds, sectionClaimIds)
                  .length === 0,
              failureReason:
                error instanceof Error ? error.message : String(error),
            }
          : null;
      const validationId = boundValidation(db, jobId, stage.id).row.id;
      persistHookDecisionLedgerInvariantDiagnostics(
        db,
        jobId,
        stage.id,
        validationId,
        diagnostics?.executionId ?? executionId,
        error,
      );
      appendResearchEvent(db, jobId, "script_generation_failure_diagnostics", {
        executionId: diagnostics?.executionId ?? executionId,
        scriptGenerationStageRunId: stage.id,
        researchValidationStageRunId: validationId,
        failureMessage: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        hookDecisionLedgerAccounting:
          diagnostics?.hookDecisionLedgerAccounting ?? null,
        hookDecisionLedgerSummary:
          diagnostics?.hookDecisionLedgerSummary ?? null,
        rawHookCount: diagnostics?.rawGenerated ?? 0,
        hookEligibilitySummary: {
          structurallyValid: diagnostics?.structurallyValid ?? 0,
          unique: diagnostics?.unique ?? 0,
          duplicates: diagnostics?.duplicates ?? 0,
          eligible: diagnostics?.eligible ?? 0,
          minimumEligible: SCRIPT_GENERATION_CONFIG.minimumEligibleHooks,
          rejected: diagnostics?.rejected ?? {},
          slotMetrics: diagnostics?.slotMetrics ?? {},
          eligibilityYield: diagnostics?.eligibilityYield ?? null,
        },
        hookCandidateDiagnostics: (diagnostics?.decisions ?? []).slice(-12).map((item) => ({
          candidateId: item.candidateId ?? null,
          round: item.round ?? item.generationRound ?? null,
          generationReason: item.generationReason ?? null,
          slot: item.slot ?? item.requestedSlot ?? null,
          authorizedClaimId: item.authorizedClaimId ?? null,
          candidateSource: item.candidateSource ?? "model_generated",
          proposalClaimId: item.proposalClaimId ?? null,
          text: typeof item.text === "string" ? item.text.slice(0, 600) : null,
          claimIds: item.hookClaimIds ?? [],
          semanticClass: item.semanticClass ?? null,
          structurallyValid: item.structurallyValid ?? false,
          duplicate: item.duplicate ?? false,
          eligible: item.eligible ?? false,
          disposition: item.terminalDisposition ?? null,
          rejectionReason: item.rejectionReason ?? (item.terminalDisposition && !item.eligible ? String(item.terminalDisposition).slice(0, 240) : null),
          score: item.score ?? diagnostics?.eligibleHookScores?.find((score) => score.candidateId === item.candidateId) ?? null,
        })),
        hookGenerationTelemetry: (diagnostics?.generationTelemetry ?? []).slice(-12).map((item) => ({
          round: item.round ?? null,
          generationReason: item.generationReason ?? null,
          requestedSlot: item.requestedSlot ?? null,
          requestedCount: item.requestedCount ?? null,
          existingEligible: item.existingEligible ?? null,
          missingEligible: item.missingEligible ?? null,
          authorizedClaimId: item.authorizedClaimId ?? null,
          rejectionCategories: item.rejectionCategories ?? [],
          refillTriggerReason: item.refillTriggerReason ?? null,
          refillFeedback: typeof item.refillFeedback === "string" ? item.refillFeedback.slice(0, 500) : null,
        })),
        eligibleHookIds: (diagnostics?.decisions ?? [])
          .filter((item) => item.eligible)
          .map((item) => item.candidateId),
        eligibleHookClaimBindings: (diagnostics?.decisions ?? [])
          .filter((item) => item.eligible)
          .map((item) => ({
            hookId: item.candidateId,
            claimIds: item.hookClaimIds ?? [],
          })),
        shortlistedHookIds: diagnostics?.shortlistedHookIds ?? [],
        scriptPathAccounting: diagnostics?.scriptPathAccounting ?? null,
        primaryGenerationClaimIds: (
          diagnostics?.bestGroundedCandidates ?? []
        ).flatMap((item) => item.generationClaimIds ?? []),
        reserveExhaustion: diagnostics?.reserveExhaustion ?? null,
        failureClass: /Insufficient eligible hooks after bounded replenishment/i.test(error instanceof Error ? error.message : String(error))
          ? "insufficient_eligible_hooks"
          : /Script contains an unsupported factual segment/i.test(
          error instanceof Error ? error.message : String(error),
        )
          ? "unsupported_factual_segment"
          : (diagnostics?.failureClass ??
            (/Optimized /.test(
              error instanceof Error ? error.message : String(error),
            )
              ? "optimized_candidate_validation_failure"
              : null)),
        optimizedCandidateValidation:
          optimizedCandidateValidationDiagnostics ??
          optimizedCandidateValidation,
        optimizedCandidateSnapshot:
          optimizedCandidateSnapshotDiagnostics ??
          (optimizedCandidate
            ? {
                generationMode: optimizedCandidate.generationMode ?? null,
                duration:
                  optimizedCandidate.estimatedDurationSeconds ??
                  optimizedCandidate.content?.estimatedDurationSeconds ??
                  null,
                finalNarration:
                  optimizedCandidate.content?.fullNarration ?? null,
                generationClaimIds: candidateGenerationIds,
                usedClaimIds: candidateUsedIds,
                requiredExpansionClaimIds,
                acceptedOptionalExpansionClaimIds,
                sections: candidateSections.map((section) => ({
                  id: section.id,
                  purpose: section.purpose,
                  text: section.text,
                  supportingClaimIds: section.supportingClaimIds,
                })),
              }
            : null),
        optionalExpansionOutcome:
          optionalExpansionOutcomeDiagnostics ??
          (optimizedCandidate?.optionalExpansion
            ? {
                attempted: optimizedCandidate.optionalExpansion.attempted,
                acceptedClaimIds:
                  optimizedCandidate.optionalExpansion.acceptedClaimIds ?? [],
                durationBefore:
                  optimizedCandidate.optionalExpansion.repairSourceDuration ??
                  null,
                durationAfter:
                  optimizedCandidate.optionalExpansion.finalDuration ?? null,
                finalAccepted:
                  (optimizedCandidate.optionalExpansion.acceptedClaimIds ?? [])
                    .length > 0,
              }
            : null),
        repairExhaustion: diagnostics?.repairExhaustion ?? null,
        primaryDeterministicRepairs:
          diagnostics?.primaryDeterministicRepairs ?? [],
        primaryEditorialRepairDiagnostics:
          diagnostics?.primaryEditorialRepairDiagnostics ?? [],
        reworkLineageReuse: diagnostics?.reworkLineageReuse ?? null,
        reworkDiagnostics,
        reworkMode:
          diagnostics?.reworkMode ??
          diagnostics?.reworkLineageReuse?.reworkMode ??
          null,
        availableScriptSafeClaimIds:
          diagnostics?.availableScriptSafeClaimIds ??
          diagnostics?.reworkLineageReuse?.availableScriptSafeClaimIds ??
          [],
        selectedValidatedClaimIds:
          diagnostics?.selectedValidatedClaimIds ??
          diagnostics?.reworkLineageReuse?.selectedValidatedClaimIds ??
          [],
        failingDraft: failingDraftDiagnostics,
        failingSegment: failingSegmentDiagnostics,
        sectionValidation: sectionValidationDiagnostics,
        wordingDiff: wordingDiffDiagnostics,
        scriptDraftFailures: diagnostics?.scriptDraftFailures ?? 0,
        scriptDraftsAttempted: diagnostics?.scriptDraftsAttempted ?? 0,
        structurallyValidScriptDrafts:
          diagnostics?.structurallyValidScriptDrafts ?? 0,
        rejectedScriptDrafts: diagnostics?.rejectedScriptDrafts ?? 0,
        scriptDecisions: (diagnostics?.scriptDecisions ?? [])
          .slice(-12)
          .map((decision) => ({
            hookCandidateId: decision.hookCandidateId ?? null,
            candidateId: decision.candidateId ?? null,
            candidateAttempt: decision.candidateAttempt ?? null,
            repairOrdinal: decision.repairOrdinal ?? null,
            nextDraftFeedback: typeof decision.nextDraftFeedback === "string"
              ? decision.nextDraftFeedback.slice(0, 1200)
              : null,
            generationMode: decision.generationMode ?? null,
            narrativeSpine: decision.narrativeSpine ?? null,
            claimOwnership: decision.claimOwnership ?? [],
            generationClaimIds: decision.generationClaimIds ?? [],
            usedClaimIds: decision.usedClaimIds ?? [],
            supportingClaimCount:
              decision.supportingClaimCount ??
              (decision.usedClaimIds ?? []).length,
            structurallyValid: decision.structurallyValid ?? false,
            groundingPassed: decision.groundingPassed ?? false,
            groundingState: decision.groundingState ?? null,
            terminalDisposition: decision.terminalDisposition ?? null,
            errorMessage:
              decision.errorMessage ??
              decision.error ??
              decision.failure ??
              (decision.componentFailureReasons ?? []).join("; ") ??
              null,
            factualSegments: decision.factualSegments ?? 0,
            supportedSegments: decision.supportedSegments ?? 0,
            unsupportedSegments: decision.unsupportedSegments ?? 0,
            qualityScores: decision.qualityScores ?? null,
            qualityFinalScore: decision.qualityFinalScore ?? null,
            estimatedDurationSeconds:
              decision.estimatedDurationSeconds ?? null,
            durationPassed: decision.durationPassed ?? null,
            editoriallyEligible: decision.editoriallyEligible ?? null,
            qualityPenalties: decision.qualityPenalties ?? [],
            hookScore: decision.hookScore ?? null,
            finalEditorialScore: decision.finalEditorialScore ?? null,
            scoreThresholds: decision.scoreThresholds ?? null,
            editorialFailureReasons: decision.editorialFailureReasons ?? [],
            editorialRepairGuidance:
              typeof decision.editorialRepairGuidance === "string"
                ? decision.editorialRepairGuidance.slice(0, 1200)
                : null,
            diagnosticSource: decision.diagnosticSource ?? null,
            firstFailingGate: decision.firstFailingGate ?? null,
            diagnosticDraftSha256: decision.diagnosticDraftSha256 ?? null,
            claimOccurrences: decision.claimOccurrences ?? [],
            payoffEvaluation: decision.payoffEvaluation ?? null,
            finalSections: (decision.finalSections ?? [])
              .slice(0, 10)
              .map((section) => ({
                id: String(section.id ?? "").slice(0, 100),
                purpose: String(section.purpose ?? "").slice(0, 120),
                text: String(section.text ?? "").slice(0, 600),
                supportingClaimIds: (section.supportingClaimIds ?? []).slice(0, 8),
              })),
            parsedModelSections: (decision.parsedModelSections ?? [])
              .slice(0, 10)
              .map((section) => ({
                id: String(section.id ?? "").slice(0, 100),
                purpose: String(section.purpose ?? "").slice(0, 120),
                text: String(section.text ?? "").slice(0, 600),
                supportingClaimIds: (section.supportingClaimIds ?? []).slice(0, 8),
              })),
            finalNarration:
              typeof (decision.finalNarration ?? decision.text ?? decision.narration) === "string"
                ? (decision.finalNarration ?? decision.text ?? decision.narration).slice(0, 2400)
                : null,
            text: typeof decision.text === "string" ? decision.text.slice(0, 2400) : null,
          })),
        expansionDiagnostics: (
          diagnostics?.expansionDiagnostics ??
          [
            ...(diagnostics?.scriptDecisions ?? []),
            ...(diagnostics?.decisions ?? []),
            ...(diagnostics?.bestGroundedCandidates ?? []),
          ]
            .filter(
              (decision) =>
                (decision.selectedExpansionClaimIds ?? []).length > 0,
            )
            .map((decision) => ({
              hookCandidateId: decision.hookCandidateId ?? null,
              selectedExpansionClaimIds:
                decision.selectedExpansionClaimIds ?? [],
              generatedSectionBindings: decision.generatedSectionBindings ?? [],
              groundingFailure: decision.groundingFailure ?? null,
            }))
        ).slice(-12),
      });
      if (
        diagnostics?.failureClass ===
          "insufficient_script_evidence_for_duration" &&
        diagnostics?.factualReserveExhausted === true
      ) {
        persistScriptReworkEligibility(
          db,
          jobId,
          stage.id,
          validationId,
          diagnostics,
        );
      }
    }
    const finalErrorMessage =
      error instanceof Error ? error.message : String(error);
    if (
      /Script contains an unsupported factual segment/i.test(finalErrorMessage)
    ) {
      const diagnostics = error?.diagnostics ?? {};
      const currentDraft =
        failingDraftDiagnostics ?? diagnostics.failingDraft ?? null;
      const currentSections = currentDraft?.sections ?? [];
      const priorSections = previousSelected?.content
        ? [
            previousSelected.content.hook,
            ...(previousSelected.content.body ?? []),
            previousSelected.content.closing,
          ].filter(Boolean)
        : [];
      wordingDiffDiagnostics = priorSections
        .filter((section) => section.supportingClaimIds?.length > 0)
        .map((previousSection) => {
          const current = currentSections.find((section) =>
            section.supportingClaimIds?.some((id) =>
              previousSection.supportingClaimIds?.includes(id),
            ),
          );
          return {
            claimId: previousSection.supportingClaimIds?.[0] ?? null,
            previousText: previousSection.text,
            currentText: current?.text ?? null,
            changed: previousSection.text !== current?.text,
          };
        });
      appendResearchEvent(db, jobId, "script_generation_failure_diagnostics", {
        executionId,
        scriptGenerationStageRunId: stage.id,
        researchValidationStageRunId: boundContext?.row?.id ?? null,
        failureClass: "unsupported_factual_segment",
        reworkDiagnostics,
        reworkMode: reworkDiagnostics?.derivedReworkMode ?? null,
        failingDraft: currentDraft,
        failingSegment: failingSegmentDiagnostics,
        sectionValidation: sectionValidationDiagnostics,
        wordingDiff: wordingDiffDiagnostics,
        scriptDraftFailures: diagnostics.scriptDraftFailures ?? 0,
        scriptDraftsAttempted: diagnostics.scriptDraftsAttempted ?? 0,
        scriptDecisions: (diagnostics.scriptDecisions ?? []).slice(-12),
      });
    }
    let exceptionDiagnosticPersistence: "persisted" | "failed" = "failed";
    let exceptionDiagnosticErrorCode: string | null = null;
    try {
      const scriptInput = db.prepare("SELECT input_json FROM stage_runs WHERE id=? AND job_id=?").get(stage.id, jobId) as {input_json:string|null}|undefined;
      let parentValidationStageRunId = boundContext?.row?.id ?? null;
      if (!parentValidationStageRunId && scriptInput?.input_json) {
        try {
          const parsedInput = JSON.parse(scriptInput.input_json);
          parentValidationStageRunId = typeof parsedInput?.parentResearchValidationStageRunId === "string" ? parsedInput.parentResearchValidationStageRunId : null;
        } catch { /* Keep missing lineage explicit; do not hide the original error. */ }
      }
      const execution = currentScriptGenerationExecution();
      let providerRequestAccounting = null;
      try { providerRequestAccounting = execution?.ledger.accountingSnapshot() ?? null; } catch { /* Accounting failure must not block stage finalization. */ }
      const diagnostic = serializeScriptGenerationError(error);
      appendResearchEvent(db, jobId, "script_generation_exception_diagnostics", {
        diagnosticVersion: diagnostic.version,
        phaseAttemptId: execution?.binding.attemptId ?? null,
        scriptGenerationStageRunId: stage.id,
        researchValidationStageRunId: parentValidationStageRunId,
        executionId,
        pipelineSubstage: "script_generation",
        failureCategory: diagnostic.category,
        errorName: diagnostic.errorName,
        errorCode: diagnostic.errorCode,
        safeErrorMessage: diagnostic.safeMessage,
        callSite: diagnostic.callSite,
        stackFrames: diagnostic.stackFrames,
        causeChain: diagnostic.causeChain,
        serializationFallback: diagnostic.serializationFallback,
        providerRequestAccounting,
        occurredAt: new Date().toISOString(),
      });
      exceptionDiagnosticPersistence = "persisted";
    } catch (diagnosticError) {
      exceptionDiagnosticPersistence = "failed";
      exceptionDiagnosticErrorCode = diagnosticError instanceof Error ? diagnosticError.name : "diagnostic_write_error";
    }
    return {
      status: "failed",
      error: finalErrorMessage,
      job: getJobById(db, jobId),
      diagnostics: {
        ...(error instanceof HookOptimizationError || error instanceof ScriptOptimizationError || error instanceof HookDecisionLedgerInvariantError ? error.diagnostics : {}),
        exceptionDiagnosticPersistence,
        ...(exceptionDiagnosticErrorCode ? { exceptionDiagnosticErrorCode } : {}),
      },
    };
  }
}
__name(runScriptGenerationStage, "runScriptGenerationStage");
type StageClaim = {
  claimId: string;
  groupId?: string;
  claimType?: string;
  importance?: number;
  evidence?: { text: string };
};
type StageInput = {
  claims: StageClaim[];
  generationClaimIds?: string[];
  hookClaimIds?: string[];
  scriptEvidenceClaimIds?: string[];
  hookSlot?: string;
  hookLane?: string;
  hook?: any;
  hookText?: string;
  factPlaceholder?: string | null;
  topic?: string;
  contentType?: string;
  attempt?: number;
  failure?: string | null;
  editorialFeedback?: string | null;
  excludeHookTexts?: string[];
  hookProposal?: string | null;
};
type StageDeps = {
  optimize?: boolean;
  maxAttempts?: number;
  editorialQualityGate?: boolean;
  generate?: (input: StageInput) => Promise<any>;
  generateHook?: (input: StageInput) => Promise<any>;
  generateScript?: (input: StageInput) => Promise<any>;
  generateEditorial?: (input: StageInput) => Promise<any>;
  generateRestatement?: (input: any) => Promise<any>;
  review?: (segment: string, evidence: any[]) => Promise<any>;
};
type StageResult = {
  status: string;
  output: any;
  job?: any;
  error?: string;
  diagnostics?: any;
};
export type ScriptGenerationDependencies = StageDeps;
export type ScriptDecision = any;
const resolveReworkTargets_EXPORT: any = resolveReworkTargets;
const buildFrozenExpansionClaimIds_EXPORT: any = buildFrozenExpansionClaimIds;
const deriveScriptReworkMode_EXPORT: any = deriveScriptReworkMode;
const validatePreviousExpansionLineage_EXPORT: any =
  validatePreviousExpansionLineage;
const finalizeCandidateDraft_EXPORT: any = finalizeCandidateDraft;
const assessFactualReserveTrigger_EXPORT: any = assessFactualReserveTrigger,
  runFactualReserveAttempts_EXPORT: any = runFactualReserveAttempts,
  selectValidatedExpansionClaims_EXPORT: any = selectValidatedExpansionClaims;
const serializeRestatementAttemptDiagnostic_EXPORT: any =
    serializeRestatementAttemptDiagnostic,
  ensureEditorialSentenceBoundary_EXPORT: any = ensureEditorialSentenceBoundary,
  applicationOwnedSectionIds_EXPORT: any = applicationOwnedSectionIds,
  appendDurationEditorialSections_EXPORT: any = appendDurationEditorialSections,
  assembleLockedFactCandidate_EXPORT: any = assembleLockedFactCandidate,
  stripExactHookEcho_EXPORT: any = stripExactHookEcho,
  editorialAnchorTokens_EXPORT: any = editorialAnchorTokens,
  editorialCompositionTexts_EXPORT: any = editorialCompositionTexts,
  buildDeterministicEditorialExtensions_EXPORT: any =
    buildDeterministicEditorialExtensions,
  applyDeterministicEditorialDurationRepair_EXPORT: any =
    applyDeterministicEditorialDurationRepair,
  HOOK_SLOTS_EXPORT: any = HOOK_SLOTS,
  buildScriptGenerationPrompt_EXPORT: any = buildScriptGenerationPrompt,
  buildHookGenerationRequest_EXPORT: any = buildHookGenerationRequest,
  requestHookCandidate_EXPORT: any = requestHookCandidate,
  editorialRepairGuidance_EXPORT: any = editorialRepairGuidance,
  calculateHookScore_EXPORT: any = calculateHookScore,
  calculateScriptQuality_EXPORT: any = calculateScriptQuality,
  editorialFailureReasons_EXPORT: any = editorialFailureReasons,
  detectUnsupportedCrossClaimRelationship_EXPORT: any =
    detectUnsupportedCrossClaimRelationship,
  deterministicHookPenalty_EXPORT: any = deterministicHookPenalty,
  runScriptGenerationStage_EXPORT: (
    db: any,
    jobId: string,
    deps?: StageDeps,
  ) => Promise<StageResult> = runScriptGenerationStage,
  validateHookCandidate_EXPORT: any = validateHookCandidate,
  assertHookClaimScope_EXPORT: any = assertHookClaimScope,
  validateScriptDiscourse_EXPORT: any = validateScriptDiscourse,
  validateScriptDraft_EXPORT: any = validateScriptDraft;
const persistHookDecisionLedgerInvariantDiagnostics_EXPORT: any =
  persistHookDecisionLedgerInvariantDiagnostics;
const assertHookDecisionLedgerConsistent_EXPORT: any =
  assertHookDecisionLedgerConsistent;
const reviewHookGrounding_EXPORT: any = defaultReview;
const classifyHookDuplicate_EXPORT: any = classifyHookDuplicate;
const bindApplicationOwnedHook_EXPORT: any = bindApplicationOwnedHook;
const buildExpansionRepairFeedback_EXPORT: any = buildExpansionRepairFeedback;
const editorialOperationId_EXPORT: any = editorialOperationId;
export {
  buildExpansionRepairFeedback_EXPORT as buildExpansionRepairFeedback,
  editorialOperationId_EXPORT as editorialOperationId,
  resolveReworkTargets_EXPORT as resolveReworkTargets,
  buildFrozenExpansionClaimIds_EXPORT as buildFrozenExpansionClaimIds,
  deriveScriptReworkMode_EXPORT as deriveScriptReworkMode,
  validatePreviousExpansionLineage_EXPORT as validatePreviousExpansionLineage,
  finalizeCandidateDraft_EXPORT as finalizeCandidateDraft,
  assessFactualReserveTrigger_EXPORT as assessFactualReserveTrigger,
  runFactualReserveAttempts_EXPORT as runFactualReserveAttempts,
  selectValidatedExpansionClaims_EXPORT as selectValidatedExpansionClaims,
  serializeRestatementAttemptDiagnostic_EXPORT as serializeRestatementAttemptDiagnostic,
  ensureEditorialSentenceBoundary_EXPORT as ensureEditorialSentenceBoundary,
  applicationOwnedSectionIds_EXPORT as applicationOwnedSectionIds,
  appendDurationEditorialSections_EXPORT as appendDurationEditorialSections,
  assembleLockedFactCandidate_EXPORT as assembleLockedFactCandidate,
  stripExactHookEcho_EXPORT as stripExactHookEcho,
  editorialAnchorTokens_EXPORT as editorialAnchorTokens,
  editorialCompositionTexts_EXPORT as editorialCompositionTexts,
  buildDeterministicEditorialExtensions_EXPORT as buildDeterministicEditorialExtensions,
  applyDeterministicEditorialDurationRepair_EXPORT as applyDeterministicEditorialDurationRepair,
  HOOK_SLOTS_EXPORT as HOOK_SLOTS,
  buildScriptGenerationPrompt_EXPORT as buildScriptGenerationPrompt,
  buildHookGenerationRequest_EXPORT as buildHookGenerationRequest,
  requestHookCandidate_EXPORT as requestHookCandidate,
  editorialRepairGuidance_EXPORT as editorialRepairGuidance,
  calculateHookScore_EXPORT as calculateHookScore,
  calculateScriptQuality_EXPORT as calculateScriptQuality,
  editorialFailureReasons_EXPORT as editorialFailureReasons,
  detectUnsupportedCrossClaimRelationship_EXPORT as detectUnsupportedCrossClaimRelationship,
  deterministicHookPenalty_EXPORT as deterministicHookPenalty,
  runScriptGenerationStage_EXPORT as runScriptGenerationStage,
  validateHookCandidate_EXPORT as validateHookCandidate,
  assertHookClaimScope_EXPORT as assertHookClaimScope,
  validateScriptDiscourse_EXPORT as validateScriptDiscourse,
  validateScriptDraft_EXPORT as validateScriptDraft,
  persistHookDecisionLedgerInvariantDiagnostics_EXPORT as persistHookDecisionLedgerInvariantDiagnostics,
  assertHookDecisionLedgerConsistent_EXPORT as assertHookDecisionLedgerConsistent,
  reviewHookGrounding_EXPORT as reviewHookGrounding,
  classifyHookDuplicate_EXPORT as classifyHookDuplicate,
  bindApplicationOwnedHook_EXPORT as bindApplicationOwnedHook,
  assessFactualReserveExhaustion,
};
