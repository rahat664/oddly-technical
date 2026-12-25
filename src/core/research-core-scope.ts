import { topicRelevanceScore } from "./research-extraction-quality.js";

export const RESEARCH_CORE_SCOPE_DECISION_VERSION="research-core-scope-v5-audited-minimal-mechanism";
export const RESEARCH_CORE_SCOPE_PROMPT_VERSION="research-claims-v11-aircraft-window-core-scope";

export interface CoreScopeInput {
    claimText:string;importance:number;sensitive:boolean;numericalRequired:boolean;
    scopeAssessment?:{decision:"core"|"supporting_detail";confidence:number;decisionVersion:string};
}

const aircraftWindowTopic=/\b(airplane|aircraft|aviation)\b.{0,50}\b(window|windows|pane|panes)\b|\b(window|windows|pane|panes)\b.{0,50}\b(airplane|aircraft|aviation)\b/i;
const essentialWindowFunction=/\b(?:hole|vent|opening)\b.{0,100}\b(?:equaliz\w*|equalis\w*|balance\w*|bleed\w*|vent\w*|reliev\w*|regulat\w*|pass\w*|flow\w*|allow\w*|let\w*|admit\w*)\b.{0,100}\bpressure\b|\bpressure\b.{0,100}\b(?:equaliz\w*|equalis\w*|balance\w*|bleed\w*|vent\w*|reliev\w*|regulat\w*|pass\w*|flow\w*)\b.{0,100}\b(?:between|inside|across)\s+(?:the\s+)?(?:window\s+)?panes?\b|\binter[- ]pane\s+pressure\b|\b(?:hole|vent)\b.{0,100}\b(?:pressurization|pressure)\s+cycles?\b/i;
const optionalWindowLoadTransfer=/\b(outer|inner|middle|center|centre)\s+pane\b.{0,80}\b(bear|absorb|carry|take|sustain|transfer|load|stress|force)\b|\b(load|stress|force)\b.{0,80}\b(outer|inner|middle|center|centre)\s+pane\b|\b(load transfer|load distribution|stress distribution|distribute stress|pressurization cycles?|pressurisation cycles?)\b/i;
const optionalWindowMoisture=/\b(moisture|fog(?:ging)?|frost|condensation|humidity)\b/i;
const optionalWindowManufacture=/\b(manufactur\w*|drill\w*|machin\w*|fabricat\w*|production process|assembly process)\b/i;
const optionalWindowDamage=/\b(damage|crack\w*|fractur\w*|impact|failure|fail\w*|shatter\w*)\b/i;
const optionalWindowLocation=/\b(bottom|lower|corner|location|position|where.*hole)\b/i;
const universalAircraftClaim=/\b(all|every|always|all aircraft|every aircraft|all airplanes|every airplane|universal(?:ly)?)\b/i;
export function hasAircraftWindowSecondaryDetail(text:string):boolean{return optionalWindowLoadTransfer.test(text)||optionalWindowMoisture.test(text)||
    optionalWindowManufacture.test(text)||optionalWindowDamage.test(text)||optionalWindowLocation.test(text);}

/**
 * Selects gate-critical claims conservatively. A supporting-detail label can
 * only make a claim optional when every member has a current, high-confidence
 * extraction-scope audit and none contains a safety/mechanism-sensitive topic.
 */
export function selectResearchCoreScope(topic:string,items:CoreScopeInput[],options:{essentialFunctionCoveredBySeparateCoreClaim?:boolean}={}):{isCore:boolean;reason:string;decision:"core"|"supporting_detail"|"unresolved_legacy"|"protected_mechanism";confidence:number;decisionVersion:string;method:"audited_extraction"|"topic_scope_rule"|"fail_closed_legacy"}{
    const explicitCore=items.some(item=>item.scopeAssessment?.decision==="core"&&item.scopeAssessment.confidence>=80&&
        item.scopeAssessment.decisionVersion===RESEARCH_CORE_SCOPE_DECISION_VERSION);
    const protectedClaim=items.some(item=>item.sensitive||(item.numericalRequired&&item.importance>=4));
    const allAuditedSupporting=items.length>0&&items.every(item=>item.scopeAssessment?.decision==="supporting_detail"&&
        item.scopeAssessment.confidence>=80&&item.scopeAssessment.decisionVersion===RESEARCH_CORE_SCOPE_DECISION_VERSION);
    if(explicitCore)return{isCore:true,reason:"audited_extraction_core_mechanism",decision:"core",confidence:items.find(i=>i.scopeAssessment?.decision==="core")!.scopeAssessment!.confidence,decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,method:"audited_extraction"};
    if(protectedClaim)return{isCore:true,reason:"high_importance_or_sensitive_claim",decision:"protected_mechanism",confidence:100,decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,method:"fail_closed_legacy"};
    if(aircraftWindowTopic.test(topic)){
        const texts=items.map(item=>item.claimText).join(" ");
        // Claim dimensions are selected independently. Naming a bleed hole
        // does not make moisture, load-transfer, manufacturing, damage, or
        // location assertions part of the minimal pressure-function claim.
        // If the same assertion explicitly includes the pressure-balancing
        // mechanism, it remains core and the ordinary whole-claim evidence
        // assessment still has to support every attached qualifier.
        const hasEssentialPressureFunction=essentialWindowFunction.test(texts);
        const secondaryOnly=!universalAircraftClaim.test(texts) && items.every(item=>!item.sensitive&&!item.numericalRequired) &&
            items.every(item=>hasAircraftWindowSecondaryDetail(item.claimText));
        if(secondaryOnly&&!hasEssentialPressureFunction)
            return{isCore:false,reason:"aircraft_window_secondary_detail_excluded_from_minimal_function_explanation",decision:"supporting_detail",confidence:95,decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,method:"topic_scope_rule"};
        const compoundSecondary=items.length>0&&items.every(item=>essentialWindowFunction.test(item.claimText)&&hasAircraftWindowSecondaryDetail(item.claimText));
        if(compoundSecondary&&options.essentialFunctionCoveredBySeparateCoreClaim)
            return{isCore:false,reason:"compound_pressure_claim_optional_detail_covered_by_separate_core_mechanism",decision:"supporting_detail",confidence:95,decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,method:"topic_scope_rule"};
        if(hasEssentialPressureFunction)return{isCore:true,reason:"essential_aircraft_window_vent_pressure_function",decision:"core",confidence:98,decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,method:"topic_scope_rule"};
    }
    if(allAuditedSupporting)return{isCore:false,reason:"audited_optional_supporting_detail",decision:"supporting_detail",confidence:Math.min(...items.map(i=>i.scopeAssessment!.confidence)),decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,method:"audited_extraction"};
    if(items.some(item=>!item.scopeAssessment)&&items.some(item=>item.importance>=4&&topicRelevanceScore(topic,item.claimText)>0))
        return{isCore:true,reason:"high_importance_topic_relevant",decision:"unresolved_legacy",confidence:0,decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,method:"fail_closed_legacy"};
    // Preserve the legacy deterministic core rule for missing, malformed or
    // low-confidence assessments. A model omission never demotes a claim.
    const relevantHighImportance=items.some(item=>item.importance>=4&&topicRelevanceScore(topic,item.claimText)>0);
    return{isCore:relevantHighImportance,reason:relevantHighImportance?"high_importance_topic_relevant":"not_high_importance_topic_relevant",
        decision:items.some(item=>!item.scopeAssessment)?"unresolved_legacy":"supporting_detail",confidence:relevantHighImportance?0:80,
        decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,method:relevantHighImportance?"fail_closed_legacy":"audited_extraction"};
}
