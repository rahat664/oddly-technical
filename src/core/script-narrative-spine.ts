import { createHash } from "node:crypto";
import { z } from "zod";

const NarrativeSpineClaimSchema = z.object({
  claimId: z.string().min(1),
  sourceId: z.string().min(1),
  evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  order: z.number().int().positive(),
  role: z.enum(["central_fact", "independent_fact", "payoff_fact"]),
  selectionReason: z.enum([
    "hook_claim",
    "highest_importance_remaining_non_percentage_claim",
    "explicit_rework_lineage",
  ]),
}).strict();

export const ScriptNarrativeSpineSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^spine-[a-f0-9]{20}$/u),
  researchValidationStageRunId: z.string().min(1),
  hookCandidateId: z.string().min(1),
  hookScope: z.enum(["claim_bound", "unresolved_rhetorical"]),
  hookClaimIds: z.array(z.string().min(1)).max(1),
  selectedClaimIds: z.array(z.string().min(1)).min(1).max(5),
  claims: z.array(NarrativeSpineClaimSchema).min(1).max(5),
  relationshipPolicy: z.literal("independent_facts_only"),
  assertedCrossClaimRelationships: z.array(z.never()).max(0),
  payoff: z.object({
    claimId: z.string().min(1),
    function: z.literal("distinct_supported_takeaway"),
    mustNotRepeatHookOrEarlierFact: z.literal(true),
  }).strict(),
}).strict();

export type ScriptNarrativeSpine = z.infer<typeof ScriptNarrativeSpineSchema>;

export type ScriptNarrativeClaimOwner = {
  claimId: string;
  role: ScriptNarrativeSpine["claims"][number]["role"];
  section: "hook" | "body" | "closing";
};

/**
 * Derive one deterministic section owner for each selected claim. A bound
 * factual hook owns its bound claim; an unresolved rhetorical hook owns no
 * factual claim. The remaining spine roles map to body or closing sections.
 */
export function allocateScriptNarrativeClaimOwners(
  spine: ScriptNarrativeSpine,
): ScriptNarrativeClaimOwner[] {
  const parsed = ScriptNarrativeSpineSchema.parse(spine);
  if (
    (parsed.hookScope === "claim_bound" && parsed.hookClaimIds.length !== 1) ||
    (parsed.hookScope === "unresolved_rhetorical" && parsed.hookClaimIds.length !== 0)
  )
    throw new Error("Narrative spine hook scope and claim binding disagree");

  const hookClaimId = parsed.hookClaimIds[0];
  const owners = parsed.claims.map((claim) => ({
    claimId: claim.claimId,
    role: claim.role,
    section: claim.claimId === hookClaimId
      ? "hook" as const
      : claim.role === "payoff_fact" && claim.claimId === parsed.payoff.claimId
        ? "closing" as const
        : "body" as const,
  }));
  if (owners.length !== parsed.selectedClaimIds.length || new Set(owners.map((owner) => owner.claimId)).size !== owners.length)
    throw new Error("Narrative spine cannot allocate each selected claim exactly once");
  if (owners.some((owner) => !parsed.selectedClaimIds.includes(owner.claimId)))
    throw new Error("Narrative spine ownership contains an unselected claim");
  return owners;
}

export function findScriptNarrativeOwnershipViolations(
  draft: { hook: { supportingClaimIds: string[] }; body: Array<{ supportingClaimIds: string[] }>; closing: { supportingClaimIds: string[] } },
  spine: ScriptNarrativeSpine,
): Array<{ claimId: string; expectedSection: "hook" | "body" | "closing"; actualSections: Array<"hook" | "body" | "closing"> }> {
  const owners = allocateScriptNarrativeClaimOwners(spine);
  const multiClaimSection = [
    draft.hook,
    ...draft.body,
    draft.closing,
  ].some((section) => section.supportingClaimIds.length > 1);
  return owners.flatMap((owner) => {
    const actualSections: Array<"hook" | "body" | "closing"> = [];
    if (draft.hook.supportingClaimIds.includes(owner.claimId)) actualSections.push("hook");
    if (draft.body.some((section) => section.supportingClaimIds.includes(owner.claimId))) actualSections.push("body");
    if (draft.closing.supportingClaimIds.includes(owner.claimId)) actualSections.push("closing");
    return !multiClaimSection && actualSections.length === 1 && actualSections[0] === owner.section
      ? []
      : [{ claimId: owner.claimId, expectedSection: owner.section, actualSections }];
  });
}

type ValidatedClaim = {
  claimId: string;
  sourceId: string;
  importance: number;
  verificationStatus?: string;
  claimType?: string;
  evidence: { text: string };
};

/**
 * Build a deterministic plan from the actual bound validation records.
 * The plan sequences independently supported propositions; it never infers
 * a relation between claims merely because they share a topic or source.
 */
export function buildScriptNarrativeSpine(input: {
  researchValidationStageRunId: string;
  hookCandidateId: string;
  hookClaimIds: string[];
  claims: ValidatedClaim[];
  selectedClaimIds?: string[];
  includeIndependentFact?: boolean;
}): ScriptNarrativeSpine {
  const allIds = input.claims.map((claim) => claim.claimId);
  if (allIds.some((id) => !id) || new Set(allIds).size !== allIds.length)
    throw new Error("Narrative spine validation contains missing or duplicate claim IDs");
  const byId = new Map(input.claims.map((claim) => [claim.claimId, claim]));
  for (const claim of input.claims) {
    if (
      claim.verificationStatus !== "verified" ||
      claim.claimType !== "factual" ||
      !claim.sourceId ||
      typeof claim.evidence?.text !== "string" ||
      !claim.evidence.text.trim()
    )
      throw new Error(`Narrative spine claim is not eligible validated evidence: ${claim.claimId}`);
  }

  const hookClaimIds = [...input.hookClaimIds];
  if (new Set(hookClaimIds).size !== hookClaimIds.length)
    throw new Error("Narrative spine hook contains duplicate claim IDs");
  if (hookClaimIds.length > 1)
    throw new Error("Narrative spine hook must bind at most one claim");
  for (const id of hookClaimIds) {
    if (!byId.has(id))
      throw new Error(`Narrative spine hook claim is outside validation: ${id}`);
  }

  let selectedClaimIds: string[];
  const reasons = new Map<string, "hook_claim" | "highest_importance_remaining_non_percentage_claim" | "explicit_rework_lineage">();
  if (input.selectedClaimIds) {
    selectedClaimIds = [...input.selectedClaimIds];
    if (
      selectedClaimIds.length < 1 ||
      selectedClaimIds.length > 5 ||
      new Set(selectedClaimIds).size !== selectedClaimIds.length
    )
      throw new Error("Narrative spine explicit claim scope must contain one to five unique claims");
    for (const id of selectedClaimIds) {
      if (!byId.has(id))
        throw new Error(`Narrative spine claim is outside validation: ${id}`);
      reasons.set(id, "explicit_rework_lineage");
    }
    if (hookClaimIds.some((id) => !selectedClaimIds.includes(id)))
      throw new Error("Narrative spine scope omits the selected hook claim");
  } else {
    const ranked = [...input.claims].sort(
      (a, b) => b.importance - a.importance || a.claimId.localeCompare(b.claimId),
    );
    const anchor = hookClaimIds[0] ?? ranked[0]?.claimId;
    if (!anchor) throw new Error("Narrative spine has no eligible factual claim");
    selectedClaimIds = [anchor];
    reasons.set(anchor, hookClaimIds.length ? "hook_claim" : "highest_importance_remaining_non_percentage_claim");
    if (input.includeIndependentFact !== false) {
      const additional = ranked
        .filter((claim) => claim.claimId !== anchor)
        .filter((claim) => !hasPercentageOrDenominatorScope(claim.evidence.text))
        .slice(0, 2);
      for (const independent of additional) {
        selectedClaimIds.push(independent.claimId);
        reasons.set(independent.claimId, "highest_importance_remaining_non_percentage_claim");
      }
    }
  }

  const claimPlans = selectedClaimIds.map((claimId, index) => {
    const claim = byId.get(claimId)!;
    const role = selectedClaimIds.length === 1
      ? "central_fact"
      : index === 0
        ? "central_fact"
        : index === selectedClaimIds.length - 1
          ? "payoff_fact"
          : "independent_fact";
    return {
      claimId,
      sourceId: claim.sourceId,
      evidenceSha256: createHash("sha256").update(claim.evidence.text, "utf8").digest("hex"),
      order: index + 1,
      role,
      selectionReason: reasons.get(claimId)!,
    };
  });
  const withoutId = {
    version: 1 as const,
    researchValidationStageRunId: input.researchValidationStageRunId,
    hookCandidateId: input.hookCandidateId,
    hookScope: hookClaimIds.length ? "claim_bound" as const : "unresolved_rhetorical" as const,
    hookClaimIds,
    selectedClaimIds,
    claims: claimPlans,
    relationshipPolicy: "independent_facts_only" as const,
    assertedCrossClaimRelationships: [] as never[],
    payoff: {
      claimId: selectedClaimIds[selectedClaimIds.length - 1]!,
      function: "distinct_supported_takeaway" as const,
      mustNotRepeatHookOrEarlierFact: true as const,
    },
  };
  const id = `spine-${createHash("sha256").update(JSON.stringify(withoutId), "utf8").digest("hex").slice(0, 20)}`;
  return ScriptNarrativeSpineSchema.parse({ ...withoutId, id });
}

function hasPercentageOrDenominatorScope(text: string): boolean {
  return /%|\bpercent(?:age)?\b|\bdenominator\b|\bcodewords?\b|\b\d+\s*\/\s*\d+\b/iu.test(text);
}

export function assertNarrativeSpineMatchesValidation(
  spine: ScriptNarrativeSpine,
  claims: ValidatedClaim[],
  researchValidationStageRunId: string,
): void {
  const parsed = ScriptNarrativeSpineSchema.parse(spine);
  const { id, ...identityPayload } = parsed;
  const expectedId = `spine-${createHash("sha256").update(JSON.stringify(identityPayload), "utf8").digest("hex").slice(0, 20)}`;
  if (id !== expectedId)
    throw new Error("Narrative spine identity does not match its contents");
  if (parsed.researchValidationStageRunId !== researchValidationStageRunId)
    throw new Error("Narrative spine validation stage binding does not match");
  if (
    JSON.stringify(parsed.selectedClaimIds) !==
    JSON.stringify(parsed.claims.map((claim) => claim.claimId))
  )
    throw new Error("Narrative spine selected claim order is inconsistent");
  const byId = new Map(claims.map((claim) => [claim.claimId, claim]));
  for (const planned of parsed.claims) {
    const claim = byId.get(planned.claimId);
    if (!claim)
      throw new Error(`Narrative spine claim is outside validation: ${planned.claimId}`);
    if (
      claim.sourceId !== planned.sourceId ||
      createHash("sha256").update(claim.evidence.text, "utf8").digest("hex") !== planned.evidenceSha256
    )
      throw new Error(`Narrative spine evidence provenance changed: ${planned.claimId}`);
  }
  if (parsed.hookClaimIds.some((id) => !parsed.selectedClaimIds.includes(id)))
    throw new Error("Narrative spine scope omits the selected hook claim");
}
