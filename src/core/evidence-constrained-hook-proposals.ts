/**
 * Proposes factual hooks by reusing the exact sentence already bound to a
 * validated claim. Proposals are inputs to the ordinary hook validators; this
 * module does not assign grounding, eligibility, or editorial scores.
 */
export interface HookProposalClaim {
  claimId: string;
  groupId?: string;
  importance?: number;
  evidence?: { text?: string };
}

export interface EvidenceConstrainedHookProposal {
  proposalId: string;
  claimId: string;
  groupId: string | null;
  text: string;
  complexity: number;
}

function sentenceComplexity(text: string): number {
  const words = text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? [];
  const clauses = (text.match(/[,;:]|\b(?:because|although|unless|whereas|which|while)\b/giu) ?? []).length;
  const numbers = (text.match(/\b\d+(?:\.\d+)?%?\b/gu) ?? []).length;
  const unusualFormatting = (text.match(/[\*`{}\[\]]/gu) ?? []).length;
  const sentences = (text.match(/[.!?]+(?=\s|$)/gu) ?? []).length;
  return words.length + clauses * 4 + numbers * 5 + unusualFormatting * 8 + Math.max(0, sentences - 1) * 6;
}

/** Rank simple, atomic evidence before numerically/structurally complex text. */
export function buildEvidenceConstrainedHookProposals(
  claims: readonly HookProposalClaim[],
  options: { attemptedClaimIds?: ReadonlySet<string>; representedClaimIds?: ReadonlySet<string> } = {},
): EvidenceConstrainedHookProposal[] {
  const attempted = options.attemptedClaimIds ?? new Set<string>();
  const represented = options.representedClaimIds ?? new Set<string>();
  const seenClaimIds = new Set<string>();
  return claims
    .flatMap((claim) => {
      const text = claim.evidence?.text?.trim();
      if (!text || attempted.has(claim.claimId) || represented.has(claim.claimId) || seenClaimIds.has(claim.claimId)) return [];
      seenClaimIds.add(claim.claimId);
      return [{
        proposalId: `evidence-hook:${claim.claimId}`,
        claimId: claim.claimId,
        groupId: claim.groupId ?? null,
        text,
        complexity: sentenceComplexity(text),
      }];
    })
    .sort((a, b) => a.complexity - b.complexity || a.claimId.localeCompare(b.claimId));
}
