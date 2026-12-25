import { normalizeClaimText } from "./research-semantics.js";
import type { VerificationClaim } from "./research-classification.js";

const stop = new Set("a an the and or is are was were has have in on at to of for with from by can could may will not never no".split(" "));
export function plausibleVerificationPair(a: string, b: string, topic=""): boolean {
    const genericTopicTerms=new Set("aircraft airplane window windows qr code codes tiny hole".split(" "));
    const topicTokens=new Set((normalizeClaimText(topic).match(/[\p{L}\p{N}]+/gu)??[])
        .filter(word=>!stop.has(word)).map(word=>word.length>4?word.replace(/s$/u,""):word).filter(word=>genericTopicTerms.has(word)));
    const tokens = (text: string) => new Set((normalizeClaimText(text).match(/[\p{L}\p{N}]+/gu) ?? [])
        .filter(word => !stop.has(word)).map(word => word.length > 4 ? word.replace(/s$/, "") : word)
        .filter(word=>!topicTokens.has(word)));
    const first = tokens(a), second = tokens(b);
    const shared = [...first].filter(word => second.has(word)).length;
    if(!shared)return false;
    const polarity=(value:string)=>/\b(not|never|cannot|can't|unable|impossible|no)\b/iu.test(value);
    // Keep explicit opposite-polarity propositions in the candidate lane.
    // Otherwise require multiple topic-independent assertion terms, so shared
    // subject words alone do not trigger quadratic model comparisons. A high
    // overlap ratio retains short, plausible assertions and semantic paraphrases.
    if(polarity(a)!==polarity(b))return shared>=2&&shared/Math.max(1,Math.min(first.size,second.size))>=0.4;
    return shared>=2&&shared/Math.max(1,Math.min(first.size,second.size))>=0.4;
}

/** Topic-specific mechanism markers prevent a semantic model from collapsing distinct causal assertions. */
export function scientificMechanismDimensions(text:string):string[]{
    const dimensions:string[]=[];
    if(/\b(pressure|equaliz\w*|balanc\w*|vent\w*|bleed hole)\b/i.test(text))dimensions.push("pressure_venting");
    if(/\b(moisture|fog|fogging|condensation|frost)\b/i.test(text))dimensions.push("moisture_visibility");
    if(/\b(load|stress|structur|damage|failure|fail|fractur|crack)\b/i.test(text))dimensions.push("pane_load_or_damage");
    for(const pane of ["inner","middle","outer"] as const)if(new RegExp(`\\b${pane}\\s+pane\\b`,"i").test(text))dimensions.push(`pane:${pane}`);
    return dimensions.sort();
}
export function scientificMechanismDimensionsDiffer(a:string,b:string):boolean{
    const left=scientificMechanismDimensions(a),right=scientificMechanismDimensions(b);
    return left.length>0&&right.length>0&&left.join("\0")!==right.join("\0");
}

// Deduplicate comparison work, not provenance. Every original claim is still
// assessed/classified and belongs to a group; distinct sources still count only
// under the existing source independence rules.
export function verificationRepresentatives(claims: VerificationClaim[]): number[] {
    const seen = new Map<string, number>();
    const sameEvidence = new Map<string, number>();
    return claims.map((claim, i) => {
        const key = normalizeClaimText(claim.claim_text);
        const previous = seen.get(key);
        if (previous !== undefined) return previous;
        // An optional leading article with the very same evidence is a harmless
        // redundant rendering. Do not use similarity alone to assert equivalence.
        const evidenceKey = JSON.stringify([claim.source_id, claim.evidence_text, key.replace(/^(the|a|an) /, "")]);
        const redundant = sameEvidence.get(evidenceKey);
        if (redundant !== undefined) { seen.set(key, redundant); return redundant; }
        sameEvidence.set(evidenceKey, i);
        seen.set(key, i);
        return i;
    });
}

export async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) { void work.catch(() => {}); throw new Error("verification_interrupted"); }
    let onAbort: () => void = () => {};
    try {
        return await Promise.race([work, new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error("verification_interrupted"));
            signal.addEventListener("abort", onAbort, { once: true });
        })]);
    } finally { signal.removeEventListener("abort", onAbort); }
}
