import { extractTechnicalPercentages } from "./research-quantities.js";
export type TargetedDetailKind = "candidate_context"|"direct_support"|"qualification"|"scope_mismatch"|"denominator_mismatch"|"unit_mismatch"|"contradiction"|"unresolved";

export function classifyTargetedNumericalRelation(target:string,evidence:string):TargetedDetailKind {
    const targetMeasures=extractTechnicalPercentages(target),evidenceMeasures=extractTechnicalPercentages(evidence);
    if(!targetMeasures.length)return "unresolved";
    const targetMeasure=targetMeasures[targetMeasures.length-1]!;
    if(!targetMeasure.denominator)return "unresolved";
    const comparable=evidenceMeasures.filter(measure=>measure.denominator===targetMeasure.denominator);
    const targetExampleScoped=/\b(example|in this case|scenario)\b/i.test(target);
    const evidenceExampleScoped=/\b(example|in this case|scenario)\b/i.test(evidence);
    if(comparable.some(measure=>measure.value===targetMeasure.value))
        return targetExampleScoped===evidenceExampleScoped?"direct_support":"scope_mismatch";
    const differentDenominator=evidenceMeasures.some(measure=>measure.denominator!==null&&measure.denominator!==targetMeasure.denominator);
    if(comparable.length){
        const exampleScoped=targetExampleScoped&&evidenceExampleScoped;
        return exampleScoped?"contradiction":"unresolved";
    }
    if(differentDenominator)return "denominator_mismatch";
    return "unresolved";
}

export function classifyTargetedObservation(target:string,evidence:string,proposed:string):TargetedDetailKind {
    if(/%|\bpercent|\bcodewords?|\bbytes?/i.test(target))return classifyTargetedNumericalRelation(target,evidence);
    if(["direct_support","support"].includes(proposed))return "direct_support";
    if(proposed==="contradiction"||proposed==="counterevidence")return "contradiction";
    if(proposed==="denominator_mismatch"||proposed==="unit_mismatch"||proposed==="scope_mismatch")return proposed;
    if(proposed==="qualification"||proposed==="scope_restriction")return "qualification";
    return "unresolved";
}

export function getTargetedEvidenceRelation(evidence:{target_claim_text:string;evidence_text:string;detail_kind?:string;kind?:string}):TargetedDetailKind {
    // detail_kind is immutable historical telemetry. Re-evaluate numerical
    // evidence under the current denominator/scope rules so old derived labels
    // cannot carry a known parser defect into a later verification run.
    if(/%|\bpercent|\bcodewords?|\bbytes?/i.test(evidence.target_claim_text))
        return classifyTargetedNumericalRelation(evidence.target_claim_text,evidence.evidence_text);
    const detail=evidence.detail_kind;
    if(detail && ["direct_support","qualification","scope_mismatch","denominator_mismatch","unit_mismatch","contradiction","candidate_context","unresolved"].includes(detail))
        return detail as TargetedDetailKind;
    return classifyTargetedObservation(evidence.target_claim_text,evidence.evidence_text,evidence.kind ?? "");
}

export interface TargetedRelationObservation { evidenceId:string; relation:TargetedDetailKind }
export interface AggregatedTargetedRelation { relation:TargetedDetailKind; evidenceIds:string[]; decisiveEvidenceId?:string; conflictingRelations:string[] }

// Neutral observations never veto a decisive one. Conflicting decisive
// relations remain conservative and require review rather than row-order luck.
export function aggregateTargetedRelations(observations:TargetedRelationObservation[]):AggregatedTargetedRelation {
    const relations=[...new Set(observations.map(observation=>observation.relation))];
    const active=relations.filter(relation=>!(["candidate_context","unresolved"].includes(relation)));
    const evidenceIds=observations.map(observation=>observation.evidenceId).sort();
    if(!active.length)return {relation:"unresolved",evidenceIds,conflictingRelations:[]};
    const mismatches=active.filter(relation=>["denominator_mismatch","scope_mismatch","unit_mismatch"].includes(relation));
    const conflicts=active.filter(relation=>relation==="contradiction");
    const support=active.includes("direct_support");
    if(conflicts.length && (mismatches.length||support))return {relation:"contradiction",evidenceIds,conflictingRelations:[...active].sort()};
    if(mismatches.length && support)return {relation:"unresolved",evidenceIds,conflictingRelations:[...active].sort()};
    if(mismatches.length){
        const primary=mismatches.includes("denominator_mismatch")?"denominator_mismatch":mismatches.includes("scope_mismatch")?"scope_mismatch":"unit_mismatch";
        const decisive=observations.find(observation=>observation.relation===primary)?.evidenceId;
        return decisive ? {relation:primary,evidenceIds,decisiveEvidenceId:decisive,conflictingRelations:[]} : {relation:primary,evidenceIds,conflictingRelations:[]};
    }
    if(conflicts.length){const decisive=observations.find(observation=>observation.relation==="contradiction")?.evidenceId;return decisive ? {relation:"contradiction",evidenceIds,decisiveEvidenceId:decisive,conflictingRelations:[]} : {relation:"contradiction",evidenceIds,conflictingRelations:[]};}
    if(support)return {relation:"direct_support",evidenceIds,conflictingRelations:[]};
    if(active.includes("qualification"))return {relation:"qualification",evidenceIds,conflictingRelations:[]};
    return {relation:"unresolved",evidenceIds,conflictingRelations:[]};
}
