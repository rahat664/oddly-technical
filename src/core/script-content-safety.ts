import { classifyHookSemantics } from "./hook-semantics.js";
import { hasUnsupportedTechnicalPercentageScope } from "./research-quantities.js";

export const designIntentPattern = /\b(?:designed to|built to|created to|intended to|engineered to|made to|developed to|built-in)\b/i;
export const scriptNumberTokens = (text: string) => text.match(/\b\d+(?:\.\d+)?\s*%?|\b\d+(?:\.\d+)?\b/gu) ?? [];

export function scriptSectionIsFactual(text: string): boolean {
  const semantic = classifyHookSemantics(text);
  return semantic === "factual_assertion" || semantic === "factual_presupposition";
}

export function detectUnsupportedCrossClaimRelationship(segment: string, evidence: Array<{ evidence: { text: string } }>): string | null {
  if (evidence.length < 2 || !/\b(?:use|uses|using|called|known as|based on|built with|powered by|implements|contains|includes|made with|relies on|similar|similarly|same|principles?|mathematics|mathematical|analogy|like|ensure|integrity|designed|created|intended|withstand)\b|\b(?:this|that|the same)\s+(?:method|error correction|principle)\b/i.test(segment)) return null;
  const entities = [...new Set((segment.match(/\b[A-Z][A-Za-z0-9-]*\b/g) ?? []).map(value => value.toLowerCase()))].filter(value => value.length > 1);
  if (entities.length < 2) return null;
  const explicitlyConnected = evidence.some(claim => entities.every(entity => claim.evidence.text.toLowerCase().includes(entity)));
  return explicitlyConnected ? null : "Unsupported relationship: the supplied evidence does not explicitly connect these entities; remove the inferred connection or use only directly supported facts.";
}

export function detectUnsupportedSingleClaimRelation(segment: string, claim: { evidence: { text: string } }): string | null {
  const evidence = claim.evidence.text;
  if (/\b(?:perfect(?:ly)?|always|never|guarantee(?:s|d)?|guaranteed|fully|completely|without fail|under any conditions?)\b/i.test(segment) && !/\b(?:perfect(?:ly)?|always|never|guarantee(?:s|d)?|guaranteed|fully|completely|without fail|under any conditions?)\b/i.test(evidence)) return "Unsupported outcome: the evidence does not support an absolute or guaranteed result.";
  const outcomeQuality = /\b(?:correctly|successfully|reliably|accurately|without issue|without error)\b/i;
  if (outcomeQuality.test(segment) && !outcomeQuality.test(evidence)) return "Unsupported outcome quality: the evidence does not support this success qualifier.";
  const operation = /\b(?:scan(?:s|ned|ning)?|decod(?:e|es|ed|ing)|readable|read(?:s|ing)?|open(?:s|ed|ing)?|work(?:s|ing)?|function(?:ality|al|s|ing)?)\b/i;
  const evidenceOperation = operation;
  if (/\b(?:restore|recover|capability|error correction)\b/i.test(evidence) && operation.test(segment) && !evidenceOperation.test(evidence)) return "Unsupported outcome/predicate substitution: the evidence supports restoring data, not this scan, decode, readability, destination, or function predicate.";
  if (/\b(?:half|most|almost all|only a few|large portions?|large parts?|50\s*percent)\b/i.test(segment) && !/\b(?:half|most|almost all|only a few|large portions?|large parts?|50\s*percent)\b/i.test(evidence)) return "Unsupported severity: the evidence does not support this damage extent.";
  const mechanism = /\b(?:algorithm(?:s)?|implementation|implemented|architecture|formula(?:s)?|technique(?:s)?|internal|underlying|mechanism(?:s)?)\b/i;
  if (mechanism.test(segment) && !mechanism.test(evidence)) return "Unsupported mechanism: the evidence does not identify this implementation mechanism.";
  const relation = /\b(?:this\s+(?:ability|capability|method|error correction)|this is because|comes from|due to|caused by|achieved through|based on|uses?\s+(?:reed-solomon|a type of|the same|a named|error correction)|type of|method called|similar to|similar|same method|same principle|works? like|built-in|function(?:ality|al|s)?)\b/i;
  if (!relation.test(segment)) return null;
  const genericErrorCorrectionMethod = /\buses?\s+(?:an?\s+)?error correction method\b/i.test(segment) && /\berror correction\b/i.test(evidence);
  if (/\b(?:similar|same|like|because|comes from|due to|based on|through|uses?|use|using)\b/i.test(segment) && !genericErrorCorrectionMethod && !/\b(?:similar|same|like|because|comes from|due to|based on|through|uses?|use|using)\b/i.test(evidence)) return "Unsupported relationship: the single evidence excerpt does not state this causal, implementation, or similarity relationship.";
  if (/\b(?:method called|type of|mechanism|technique|algorithm(?:s)?|implementation|architecture)\b/i.test(segment) && !/\b(?:method|mechanism|technique|algorithm|implementation|architecture)\b/i.test(evidence)) return "Unsupported mechanism: the single evidence excerpt does not identify this method or mechanism.";
  if (/\bfunction(?:ality|al|s)?\b/i.test(segment) && !/\bfunction(?:ality|al|s)?\b/i.test(evidence)) return "Unsupported outcome: the single evidence excerpt describes restoration capability, not this broader functional outcome.";
  return null;
}

export function validateManualScriptContentSafety(draft: { hook: { text: string; supportingClaimIds: string[] }; body: Array<{ id: string; text: string; supportingClaimIds: string[] }>; closing: { text: string; supportingClaimIds: string[] } }, claims: Array<{ claimId: string; evidence: { text: string } }>): void {
  const claimMap = new Map(claims.map(claim => [claim.claimId, claim]));
  const sections = [draft.hook, ...draft.body, draft.closing];
  const appearances = new Map<string, number>();
  for (const section of sections) {
    if (section.supportingClaimIds.length > 1) throw new Error(`Manual script section ${"id" in section ? section.id : "hook/closing"} cannot combine multiple scientific claims`);
    const ids = section.supportingClaimIds;
    for (const id of ids) {
      if (!claimMap.has(id)) throw new Error(`Manual script references a claim outside the validated evidence: ${id}`);
      appearances.set(id, (appearances.get(id) ?? 0) + 1);
    }
    const evidence = ids.map(id => claimMap.get(id)!);
    const crossClaim = detectUnsupportedCrossClaimRelationship(section.text, evidence);
    if (crossClaim) throw new Error(crossClaim);
    if (ids.length === 1) {
      const relation = detectUnsupportedSingleClaimRelation(section.text, claimMap.get(ids[0]!)!);
      if (relation) throw new Error(relation);
    }
    const numericTokens = scriptNumberTokens(section.text);
    if (numericTokens.length && ids.length === 0) throw new Error("Manual script contains an unsupported numeric value");
    if (numericTokens.length && ids.length > 0) {
      const allowedNumbers = new Set<string>();
      for (const id of ids as string[]) for (const token of scriptNumberTokens(claimMap.get(id)!.evidence.text)) allowedNumbers.add(token);
      if (numericTokens.some(number => !allowedNumbers.has(number))) throw new Error("Manual script contains an unsupported numeric value");
    }
    if (ids.length && hasUnsupportedTechnicalPercentageScope(section.text, ids.map(id => claimMap.get(id)!.evidence.text))) throw new Error("Manual script changes the denominator or example scope of a validated percentage");
    if (!ids.length && scriptSectionIsFactual(section.text)) throw new Error("Manual script contains a factual assertion without a validated claim citation");
    if (ids.length && designIntentPattern.test(section.text) && !ids.some(id => designIntentPattern.test(claimMap.get(id)!.evidence.text))) throw new Error("Manual script contains unsupported design intent");
  }
  for (const [claimId, count] of appearances) if (count !== 1) throw new Error(`Manual script claim ${claimId} must be cited exactly once`);
  if (draft.hook.supportingClaimIds.length === 0 && !["open_question", "open_hypothetical"].includes(classifyHookSemantics(draft.hook.text))) throw new Error("Unbound manual hook must be an open rhetorical question or hypothetical");
  if (draft.hook.supportingClaimIds.length === 1 && ["open_question", "open_hypothetical"].includes(classifyHookSemantics(draft.hook.text))) throw new Error("Rhetorical manual hook must not claim a factual occurrence");
}
