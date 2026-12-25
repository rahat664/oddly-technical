import { createHash } from "node:crypto";
import type { ResearchValidationOutput } from "./research-validation-output.js";
import { HookCandidateSchema } from "./script-generation-output.js";
import { buildEvidenceConstrainedHookProposals } from "./evidence-constrained-hook-proposals.js";
import { assertHookClaimScope, calculateHookScore, classifyHookDuplicate, reviewHookGrounding, validateHookCandidate } from "./run-script-generation-stage.js";
import { evaluateCreatorVoiceText } from "./creator-voice.js";
import { SCRIPT_GENERATION_CONFIG } from "./script-generation-config.js";

export const HOOK_DIAGNOSTIC_TARGET_CLAIMS = [
  "1d4b2f90-b1b8-4c75-87fb-c91e6657a417",
  "715d3df8-19c0-4aa1-8350-8fd0b6d8df06",
] as const;
const REQUIRED_VALIDATED_CLAIMS = [
  "68fec69a-c1cb-4e42-b62b-82eee35461c7",
  "1d4b2f90-b1b8-4c75-87fb-c91e6657a417",
  "715d3df8-19c0-4aa1-8350-8fd0b6d8df06",
  "fd21cec5-44a1-4fa3-90a1-d3b7139a2307",
  "c7fcb030-ee88-48a8-b3d0-21def2cd79b3",
].sort();

export async function runHookGroundingDiagnostic(output: ResearchValidationOutput, validationStageRunId: string) {
  if (output.validation.passed !== true || output.validation.enoughEvidenceForScript !== true || output.scriptEvidence.claims.length !== 5)
    throw new Error("hook_diagnostic_requires_exact_passing_five_claim_validation");
  if ([...output.scriptEvidence.claims.map((c) => c.claimId)].sort().join("|") !== REQUIRED_VALIDATED_CLAIMS.join("|"))
    throw new Error("hook_diagnostic_validation_claim_identity_mismatch");
  const targetClaims = HOOK_DIAGNOSTIC_TARGET_CLAIMS.map((claimId) => {
    const claim = output.scriptEvidence.claims.find((item) => item.claimId === claimId);
    if (!claim || claim.verificationStatus !== "verified") throw new Error(`hook_diagnostic_target_claim_missing:${claimId}`);
    return { claimId: claim.claimId, groupId: claim.groupId, evidence: { text: claim.evidence.text } };
  });
  const proposals = buildEvidenceConstrainedHookProposals(targetClaims);
  if (proposals.length !== 2 || new Set(proposals.map((p) => p.claimId)).size !== 2)
    throw new Error("hook_diagnostic_requires_exactly_two_distinct_proposals");
  const seen: string[] = [];
  const candidates = [];
  for (const proposal of proposals) {
    const candidateId = proposal.proposalId;
    const raw = { modelId: candidateId, slot: "directly_grounded_fact", text: proposal.text, supportingClaimIds: [proposal.claimId] };
    const parsed = HookCandidateSchema.safeParse(raw);
    if (!parsed.success) {
      candidates.push({ proposalId: candidateId, claimId: proposal.claimId, text: proposal.text, structural: false, error: parsed.error.message, eligible: false, score: null });
      continue;
    }
    const hook = { id: parsed.data.modelId, text: parsed.data.text, supportingClaimIds: parsed.data.supportingClaimIds };
    let grounding: unknown = null;
    let deterministicError: string | null = null;
    let claimScopePassed = false;
    let duplicate: string | null = null;
    let score: ReturnType<typeof calculateHookScore> | null = null;
    try {
      assertHookClaimScope(parsed.data, "directly_grounded_fact", proposal.claimId);
      claimScopePassed = true;
      duplicate = classifyHookDuplicate(proposal.text, seen);
      if (duplicate) throw new Error(duplicate);
      const sourceClaim = targetClaims.find((item) => item.claimId === proposal.claimId)!;
      grounding = await reviewHookGrounding(proposal.text, [sourceClaim]);
      const reviews = new Map([[`${hook.id}:${proposal.claimId}`, grounding]]);
      validateHookCandidate(hook, targetClaims, reviews, "directly_grounded_fact");
      score = calculateHookScore(proposal.text);
      if (score.finalScore < SCRIPT_GENERATION_CONFIG.minimumHookEditorialScore) throw new Error("hook_score_failure");
    } catch (error) {
      deterministicError = error instanceof Error ? error.message : String(error);
    }
    const voiceViolations = evaluateCreatorVoiceText(proposal.text);
    seen.push(proposal.text);
    candidates.push({
      proposalId: candidateId,
      claimId: proposal.claimId,
      groupId: proposal.groupId,
      sourceId: output.scriptEvidence.claims.find((c) => c.claimId === proposal.claimId)!.sourceId,
      evidence: proposal.text,
      text: proposal.text,
      structural: true,
      claimScope: claimScopePassed,
      grounding,
      presuppositionAndEntailment: deterministicError && !/^hook_score_failure$|^exact_duplicate$|^near_duplicate$/u.test(deterministicError) ? { passed: false, reason: deterministicError } : { passed: true },
      duplicate,
      creatorVoiceViolations: voiceViolations,
      score,
      threshold: SCRIPT_GENERATION_CONFIG.minimumHookEditorialScore,
      eligible: deterministicError === null && voiceViolations.length === 0,
      rejectionReason: deterministicError ?? (voiceViolations.length ? "creator_voice_violation" : null),
    });
  }
  const eligible = candidates.filter((candidate) => candidate.eligible);
  return {
    version: 1,
    validation: { researchStageRunId: output.researchStageRunId, validationStageRunId, verificationRunId: output.verificationRunId, claims: output.scriptEvidence.claims.map((c) => c.claimId), evidenceClaimCount: output.scriptEvidence.claims.length },
    proposals: candidates,
    shortlist: eligible.length >= 2 ? eligible.slice(0, 2).map((c) => c.proposalId) : [],
    eligibleCount: eligible.length,
    requiredEligibleCount: 2,
    hookScoreThreshold: SCRIPT_GENERATION_CONFIG.minimumHookEditorialScore,
    groundingIsModelDependent: true,
    providerWasCalled: true,
    feasibility: eligible.length >= 2 ? "passed" : eligible.length === 1 ? "partial" : "failed",
    evidenceDigest: createHash("sha256").update(JSON.stringify(output.scriptEvidence.claims), "utf8").digest("hex"),
  };
}
