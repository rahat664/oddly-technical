import { claimNumbers, type EvidenceAssessment } from "./research-semantics.js";
import { sourceIsFresh, type ClaimClassification, type SourceClassification, type VerificationClaim,
    type VerificationSource } from "./research-classification.js";
import type { ResearchVerificationPolicy } from "./research-policy.js";
import { technicalPercentageDenominator } from "./research-quantities.js";

export const VERIFICATION_RULES_VERSION = "research-verification-rules-v7-denominator-footnote-scope";
// Policy defines qualitative requirements. These application-owned weights are
// versioned and persisted with every result, never supplied by the model.
export const CONFIDENCE_RULES = { tier: { A: 70, B: 65, C: 45, D: 35, E: 5 },
    freshness: 10, directness: 20, independence: 15, passing: 80, contradictionCap: 35, unmetRequirementCap: 59 } as const;
export class DisjointSets {
    private parents = new Map<string, string>();
    find(id: string): string { const parent = this.parents.get(id); if (!parent) { this.parents.set(id,id); return id; }
        if (parent === id) return id; const root=this.find(parent); this.parents.set(id,root); return root; }
    join(a: string,b: string): void { const roots=[this.find(a),this.find(b)].sort(); this.parents.set(roots[1]!,roots[0]!); }
}
const normalizedUrl = (value: string) => { try { const url = new URL(value); return `${url.hostname.toLowerCase()}${url.pathname.replace(/\/$/, "")}`; } catch { return null; } };
export function buildSourceIndependence(sources: VerificationSource[], classes: Map<string, SourceClassification>): DisjointSets {
    const sets = new DisjointSets();
    for (const a of sources) for (const b of sources) {
        if (a.id >= b.id) continue;
        const ca=classes.get(a.id)!, cb=classes.get(b.id)!;
        const oa=ca.factors.originUrls.map(normalizedUrl).filter(Boolean), ob=cb.factors.originUrls.map(normalizedUrl).filter(Boolean);
        const au=normalizedUrl(a.canonical_url ?? a.url), bu=normalizedUrl(b.canonical_url ?? b.url);
        const fetchedPublisherSame = a.publisher && b.publisher && a.publisher.toLowerCase().trim() === b.publisher.toLowerCase().trim();
        const publisherSame = ca.publisher && cb.publisher && ca.publisher.toLowerCase().trim() === cb.publisher.toLowerCase().trim();
        if (ca.factors.owner === cb.factors.owner || publisherSame || fetchedPublisherSame || a.content_sha256 === b.content_sha256 || au === bu ||
            oa.includes(bu) || ob.includes(au) || oa.some((origin) => ob.includes(origin))) sets.join(a.id,b.id);
    }
    return sets;
}
export interface AssessedClaim {
    claim: VerificationClaim; classification: ClaimClassification; assessment: EvidenceAssessment;
    source: VerificationSource; sourceClassification: SourceClassification; evidenceMatch: boolean;
    evidenceNormalization?: { text: string; removedMarkers: Array<{ marker: "*"; offset: number; reference: string; definitionOffset: number }> };
}
export function numericalEvidenceIsTraceable(item: AssessedClaim): boolean {
    if (!item.classification.numericalRequired) return true;
    const { claim, source, sourceClassification: sc } = item;
    const primary = item.classification.authorityScopeMatched && sc.classificationStatus === "classified" && sc.sourceTier === "A" && sc.factors.primaryScope && sc.factors.originUrls.length === 0;
    const originalResearch = sc.sourceTier === "B" && /\b(our study|we measured|our dataset|our experiment)\b/i.test(source.content_text);
    const values=claimNumbers(claim.claim_text), evidenceValues=claimNumbers(claim.evidence_text);
    const unit=/\b(ms|seconds?|minutes?|hours?|days?|years?|bytes?|bits?|gbps|mbps|kbps|mhz|ghz|watts?|volts?|meters?|kilometers?|participants|devices|users|samples|percent)\b|%|[$??]/i;
    const period=/\b(?:19|20)\d{2}\b|\b(per second|per day|during the experiment|at measurement time)\b/i;
    const calculation=/\b(calculated|derived|ratio|average|increase|decrease|percentage points|times more)\b/i;
    const percentage=/%|percent/i.test(claim.claim_text);
    const technicalQuantity = item.classification.technicalSpecificationQuantity;
    if (technicalQuantity) {
        const claimDenominator = technicalPercentageDenominator(claim.claim_text);
        const evidenceDenominator = technicalPercentageDenominator(claim.evidence_text);
        return item.evidenceMatch && primary && item.classification.freshnessClass === "evergreen" &&
            values.length > 0 && values.every((v) => evidenceValues.includes(v)) &&
            unit.test(claim.claim_text) && unit.test(claim.evidence_text) && percentage &&
            claimDenominator !== null && claimDenominator === evidenceDenominator &&
            !calculation.test(claim.claim_text);
    }
    // Step 4B supports direct reported values only. Derived calculations and
    // percentages without their denominator/methodology require human review.
    return (primary || originalResearch) && values.length > 0 && values.every((v) => evidenceValues.includes(v)) &&
        unit.test(claim.claim_text) && unit.test(claim.evidence_text) && period.test(claim.claim_text) &&
        !calculation.test(claim.claim_text) && (!percentage || /\b(out of|sample of|denominator|participants)\b/i.test(claim.evidence_text));
}
export interface SemanticVerificationState {
    contradictionRecordIds: string[];
    groupingUncertain: boolean;
    semanticComparisonRequired: boolean;
    semanticComparisonResolved: boolean;
    unresolvedPotentialContradiction: boolean;
    materialContradiction: boolean;
    unresolvedMaterialPotentialContradiction: boolean;
}
export function evaluateClaimGroup(items: AssessedClaim[], contradictingSourceIds: string[], semantics: SemanticVerificationState,
    independence: DisjointSets, policy: ResearchVerificationPolicy, asOf: Date) {
    const importance=Math.max(...items.map((i)=>i.classification.importance));
    const direct=items.filter((i)=>i.evidenceMatch && i.assessment.directness === "direct");
    const fresh=direct.filter((i)=>sourceIsFresh(i.sourceClassification,i.classification.freshnessClass,asOf,policy));
    const credible=fresh.filter((i)=>i.classification.authorityScopeMatched && i.sourceClassification.classificationStatus === "classified" && i.sourceClassification.sourceTier !== null && i.sourceClassification.sourceTier !== "E" && i.sourceClassification.confidence >= 80);
    const independentIds=[...new Set(credible.map((i)=>independence.find(i.source.id)))].sort();
    const primary=credible.some((i)=>i.sourceClassification.sourceTier === "A" && i.sourceClassification.factors.primaryScope && i.sourceClassification.factors.originUrls.length === 0);
    const authoritative=credible.some((i)=>i.sourceClassification.sourceTier !== null && ["A","B"].includes(i.sourceClassification.sourceTier));
    const current=items.some((i)=>["changing","fast_moving","breaking"].includes(i.classification.freshnessClass));
    const breaking=items.some((i)=>i.classification.freshnessClass === "breaking");
    const independentRequired=items.some((i)=>i.classification.independentRequired) || breaking;
    const numericalRequired=items.some((i)=>i.classification.numericalRequired);
    const numericalPassed=!numericalRequired || credible.some(numericalEvidenceIsTraceable);
    const factual=items.every((i)=>["factual","numerical","comparative"].includes(i.classification.claimType));
    const comparisonPassed=items.every((i)=>i.classification.claimType !== "comparative" ||
        (/\b(compared with|compared to|versus|than)\b/i.test(i.claim.claim_text) && /\b(?:19|20)\d{2}\b/.test(i.claim.claim_text)));
    const minimumEvidence=breaking ? authoritative && independentIds.length>=2 :
        current ? primary : authoritative || independentIds.length>=2;
    const corroborationPassed=!independentRequired || independentIds.length>=2;
    const freshnessPassed=fresh.length>0;
    const contradiction=contradictingSourceIds.length>0;
    const bestTier=Math.max(0,...credible.map((i)=>i.sourceClassification.sourceTier === null ? 0 : CONFIDENCE_RULES.tier[i.sourceClassification.sourceTier]));
    let confidence=Math.min(95,bestTier+(freshnessPassed?CONFIDENCE_RULES.freshness:0)+
        (direct.length?CONFIDENCE_RULES.directness:0)+(independentIds.length>=2?CONFIDENCE_RULES.independence:0));
    const factualVerificationUncertain=semantics.unresolvedPotentialContradiction ||
        (semantics.semanticComparisonRequired && !semantics.semanticComparisonResolved);
    const requirements=minimumEvidence && freshnessPassed && corroborationPassed && numericalPassed && comparisonPassed && factual && !factualVerificationUncertain;
    if (!requirements) confidence=Math.min(confidence,CONFIDENCE_RULES.unmetRequirementCap);
    if (contradiction) confidence=Math.min(confidence,CONFIDENCE_RULES.contradictionCap);
    const status = contradiction ? "disputed" : direct.length === 0 && items.every((i)=>!i.evidenceMatch || i.assessment.directness === "unsupported") ? "rejected" :
        requirements && confidence>=CONFIDENCE_RULES.passing ? "verified" : "unverified";
    const reasoning=[
        minimumEvidence ? "Policy minimum evidence met." : "Policy minimum evidence not met.",
        `Credible independent origins: ${independentIds.length}.`,
        freshnessPassed ? "Freshness requirement met by supporting evidence." : "Freshness missing or stale.",
        numericalPassed ? "Numerical traceability passed or not required." : "Original/primary numerical evidence, units, period or calculation checks missing.",
        contradiction ? "Unresolved incompatible claims recorded in this run; no quantities averaged." :
            semantics.unresolvedPotentialContradiction ? "Explicit opposing-claim candidate recorded in this run; factual conflict requires resolution." :
            "No detected contradiction or admitted contradiction candidate in this run.",
        factualVerificationUncertain ? "Required factual comparison remains unresolved." :
            semantics.groupingUncertain ? "Merge ambiguity remains; independent factual verification does not require a merge." : "Required comparisons resolved or not required.",
        current && !independentRequired && independentIds.length<2 ? "Current first-party claim lacks optional independent confirmation; limited to supplied sources." : "",
    ].filter(Boolean).join(" ");
    return { status, confidence, reasoning, factors: { rules: CONFIDENCE_RULES, importance,
        sourceTiers: Object.fromEntries(items.map((i)=>[i.source.id,i.sourceClassification.sourceTier])),
        claimTypes: [...new Set(items.map((i)=>i.classification.claimType))],
        evidenceMatchSourceIds: [...new Set(items.filter((i)=>i.evidenceMatch).map((i)=>i.source.id))],
        directSourceIds:[...new Set(direct.map((i)=>i.source.id))], freshSourceIds:[...new Set(fresh.map((i)=>i.source.id))],
        independentIds, minimumEvidence, independentRequired, corroborationPassed, numericalRequired, numericalPassed,
        freshnessPassed, comparisonPassed, contradiction, current, ...semantics, factualVerificationUncertain, sensitive:items.some((i)=>i.classification.sensitive),
        humanReviewRequired: contradiction || factualVerificationUncertain || items.some((i)=>i.classification.sensitive) ||
            (numericalRequired && !numericalPassed) || (importance>=4 && confidence<CONFIDENCE_RULES.passing) } };
}
export type GroupEvaluation = ReturnType<typeof evaluateClaimGroup>;
type GateGroup=GroupEvaluation & {id:string;coreReasons:string[];resolution?:unknown;factors:GroupEvaluation["factors"]&{claimScopeDecision?:string}};
export function buildResearchGate(groups:GateGroup[], budgetExhausted=false) {
    const core=groups.filter(g=>g.coreReasons.length>0);
    const nonCore=groups.filter(g=>g.coreReasons.length===0);
    // Incidental failures are removable. Safety and material conflicts are not.
    const explicitOptional=(g:GateGroup)=>g.factors.claimScopeDecision==="supporting_detail";
    const required=groups.filter(g=>!g.resolution && (g.coreReasons.length>0 || g.factors.sensitive ||
        (g.factors.importance>=4 && (g.factors.numericalRequired || g.factors.current) && !explicitOptional(g))));
    const coreGroupIds=core.map(g=>g.id).sort();
    const nonCoreGroupIds=nonCore.map(g=>g.id).sort();
    const coreGroupReasons=Object.fromEntries(core.map(g=>[g.id,g.coreReasons]).sort(([a],[b])=>String(a).localeCompare(String(b))));
    const coreClaimsVerified=core.length>0 && core.every(g=>g.status==="verified");
    const materialContradictionsUnresolved=groups.some(g=>g.factors.materialContradiction || g.factors.unresolvedMaterialPotentialContradiction);
    const lowConfidenceCoreClaims=core.some(g=>g.confidence<CONFIDENCE_RULES.passing);
    const freshnessRequirementsSatisfied=core.length>0 && required.every(g=>g.factors.freshnessPassed);
    const gateBlockers:string[]=[];
    if (!core.length) gateBlockers.push("no_core_groups");
    for (const g of required) {
        const scope=g.coreReasons.length ? "core" : "required";
        if (g.status!=="verified") gateBlockers.push(`${scope}_group_unverified:${g.id}`);
        if (!g.factors.freshnessPassed) gateBlockers.push(`${scope}_group_stale:${g.id}`);
        if (g.factors.humanReviewRequired) gateBlockers.push(`${scope}_group_review_required:${g.id}`);
    }
    for (const g of groups) if (g.factors.materialContradiction || g.factors.unresolvedMaterialPotentialContradiction)
        gateBlockers.push(`unresolved_material_contradiction:${g.id}`);
    // Exhaustion matters only when required evidence/conflict work is unresolved.
    if (budgetExhausted && gateBlockers.length) gateBlockers.push("verification_budget_exhausted");
    gateBlockers.sort();
    const humanReviewRequired=gateBlockers.length>0;
    return { coreClaimsVerified, materialContradictionsUnresolved, lowConfidenceCoreClaims, freshnessRequirementsSatisfied,
        humanReviewRequired, enoughEvidenceForScript:gateBlockers.length===0,
        coreGroupIds, nonCoreGroupIds, coreGroupReasons, gateBlockers, removableGroupIds:groups.filter(g=>g.resolution).map(g=>g.id).sort(),
        coreClaimCount:core.length, groupCount:groups.length, scope:"Supplied sources only; no source discovery or pipeline advancement." };
}
