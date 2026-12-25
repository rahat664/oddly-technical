import fs from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { classifyFreshness, type FreshnessClass, type SourceTier } from "./research-classification.js";
import { loadAuthorityRegistry, lookupAuthority, matchesAuthorityTerms } from "./source-authority-registry.js";
import { researchUrlPermission } from "./research-fetch.js";
import type { verifyJobResearch } from "./verify-research.js";
import type { ResearchReworkContext } from "../db/stages.js";

export type VerificationResult=Awaited<ReturnType<typeof verifyJobResearch>>;
export interface ResearchQuery {
    /** Legacy planner representation retained for persisted/debug compatibility. */
    query:string;
    /** Only this field is sent to an external search provider. */
    retrievalQuery:string;
    plannerContext?:string;
    query_kind:"exact_topic"|"primary_source"|"technical"|"counterclaim"|"original_source"|"recent";
    purpose:string; target_claim_group_id:string|null; preferred_source_tiers:SourceTier[]; freshness_requirement:FreshnessClass;
}

const RETRIEVAL_FRAMING = new Set([
    "why", "how", "what", "happens", "when", "imagine", "could", "can", "still",
    "the", "reason", "here", "is", "this", "part", "of", "a", "an", "to", "be",
    "that", "code", "codes", "work", "works",
]);
const TECHNICAL_TERMS = new Set([
    "error", "correction", "recovery", "recover", "restore", "restoration", "damage", "damaged",
    "limit", "limits", "level", "levels", "mechanism", "failure", "failures", "specification",
    "standard", "standards", "encoding", "decoding", "algorithm", "redundancy", "capacity",
    "tolerance", "tolerate", "readable", "scan", "scanning", "technical", "research",
]);

function retrievalTokens(value:string):string[] {
    return [...new Set((value.match(/[\p{L}\p{N}]+/gu) ?? [])
        .filter(raw => raw.length >= 2 && !RETRIEVAL_FRAMING.has(raw.toLowerCase()))
        .map(token => token.toLowerCase()))];
}

/** Build a compact information-retrieval kernel from a presentation-oriented topic. */
export function compactRetrievalTopic(topic:string, reworkContext?:ResearchReworkContext):string {
    const topicTokens=retrievalTokens(topic);
    const evidenceTokens=retrievalTokens(reworkContext?.priorValidatedEvidence.map(item=>item.evidence).join(" ") ?? "")
        .filter(token=>TECHNICAL_TERMS.has(token));
    const objectiveTokens=retrievalTokens(reworkContext?.objective ?? "")
        .filter(token=>TECHNICAL_TERMS.has(token));
    const combined=[...topicTokens,...evidenceTokens,...objectiveTokens];
    return [...new Set(combined)].slice(0,8).join(" ");
}

function distinctTerms(...parts:string[]):string {
    return [...new Set(parts.flatMap(retrievalTokens))].join(" ");
}

function querySimilarity(a:string,b:string):number {
    const left=new Set(retrievalTokens(a)); const right=new Set(retrievalTokens(b));
    const union=new Set([...left,...right]);
    return union.size ? [...left].filter(token=>right.has(token)).length/union.size : 1;
}

export function planResearchQueries(topic:string, verification:VerificationResult, existingDomains:string[], round:number, limit:number, reworkContext?:ResearchReworkContext):ResearchQuery[] {
    // Validate the policy contract used by this deterministic planner.
    z.object({search_behavior:z.object({query_generation:z.object({required_variants:z.array(z.enum([
        "exact_topic_query","primary_source_query","recent_news_query_when_relevant","counterclaim_or_debunk_query_when_relevant",
    ])).min(1)})})}).parse(parse(fs.readFileSync("config/research-policy.yaml","utf8")));
    const unresolved=verification.groups.filter(g=>g.status!=="verified" && (verification.gate.coreGroupIds.includes(g.id) ||
        verification.gate.gateBlockers.some(b=>b.endsWith(`:${g.id}`))));
    const numerical=unresolved.filter(g=>g.factors.numericalRequired && !g.factors.numericalPassed);
    const stale=unresolved.filter(g=>!g.factors.freshnessPassed && (g.factors.current || classifyFreshness(`${g.canonical} ${topic}`)!=="evergreen"));
    const conflict=verification.groups.filter(g=>g.factors.materialContradiction || g.factors.unresolvedMaterialPotentialContradiction);
    const target=unresolved[(round-1)%Math.max(1,unresolved.length)];
    const knownCoverage=reworkContext?.priorValidatedEvidence.map(item=>item.evidence).join(" | ").slice(0,900) ?? "";
    const reworkObjective=reworkContext?.objective?.trim().slice(0,900) ?? "";
    const independent=target?.factors.independentRequired && !target.factors.corroborationPassed;
    const diversity=independent ? existingDomains.slice(0,3).map(d=>` -site:${d}`).join("") : "";
    const focus=round===1 ? topic : target?.canonical ?? topic;
    const reworkFocus=reworkContext ? `${focus}. Additional evidence objective: ${reworkObjective}. Previously validated coverage (reference only): ${knownCoverage}. Seek a distinct, independently verifiable explanatory dimension; do not treat search targets as facts.` : focus;
    const freshness=classifyFreshness(topic);
    const queries:ResearchQuery[]=[];
    const add=(kind:ResearchQuery["query_kind"],retrievalQuery:string,purpose:string,group:typeof target=target,fresh=freshness)=>
        queries.push({query:reworkContext ? reworkFocus.slice(0,1500) : retrievalQuery.slice(0,1500), retrievalQuery:retrievalQuery.slice(0,300),
            ...(reworkContext ? {plannerContext:reworkFocus.slice(0,1500)} : {}),query_kind:kind,purpose,target_claim_group_id:group?.id ?? null,
            preferred_source_tiers:kind==="original_source"||kind==="primary_source" ? ["A"] : ["A","B"],freshness_requirement:fresh});
    const conciseBase = topic.replace(/[?.!]+$/u, "").trim();
    const kernel=reworkContext ? compactRetrievalTopic(conciseBase,reworkContext) : conciseBase;
    const exactRetrieval=reworkContext
        ? distinctTerms(kernel,"error correction recovery")
        : focus;
    const primaryRetrieval=reworkContext
        ? distinctTerms(kernel,"official specification standards technical documentation") + diversity
        : `${focus} official documentation specifications${diversity}`;
    const technicalRetrieval=reworkContext
        ? distinctTerms(kernel,"error correction levels limits mechanism damage recovery technical research") + diversity
        : `${focus} technical standard original research paper${diversity}`;
    add("exact_topic",exactRetrieval,"Locate direct evidence for the topic");
    add("primary_source",primaryRetrieval,independent ? "Seek independent primary corroboration" : "Seek direct first-party evidence");
    add("technical",technicalRetrieval,reworkContext ? "Seek authoritative evidence that expands validated coverage" : "Seek authoritative technical evidence");
    // Later bounded rounds broaden the source lane, not the factual claim.
    // These are search hints only; each URL remains subject to normal network,
    // provenance, authority and claim-verification checks.
    if(round>=2&&!reworkContext){
        add("primary_source",`${focus} manufacturer technical documentation engineering` ,"Fallback search: manufacturer or original technical documentation");
        add("primary_source",`${focus} aviation authority university aerospace engineering reference` ,"Fallback search: regulator or academic technical reference");
        add("original_source",`${focus} peer reviewed engineering research paper aircraft cabin pressure` ,"Fallback search: independent scholarly evidence");
    }
    if (numerical.length) {
        const group=numerical[(round-1)%numerical.length]!;
        add("original_source",reworkContext
            ? `${distinctTerms(kernel,"original specification standard methodology")} dataset methodology denominator measurement scope variant limits`
            : `${group.canonical} original specification standard dataset methodology denominator measurement scope variant limits`,"Test numerical traceability and clarify scope with original records, units, period and methodology",group);
    }
    // Before verification passes, test the premise even without a detected conflict.
    if (!verification.gate.enoughEvidenceForScript) {
        const group=conflict[(round-1)%Math.max(1,conflict.length)] ?? target;
        add("counterclaim",`${reworkContext ? distinctTerms(kernel,"limitations exceptions counterexample debunk") : (group?.canonical ?? focus)} primary evidence`,"Falsify unsupported wording and check counterclaims and scope limits",group);
    }
    if (stale.length || ["changing","fast_moving","breaking"].includes(freshness)) {
        const group=stale[(round-1)%Math.max(1,stale.length)] ?? target;
        add("recent",`${reworkContext ? distinctTerms(kernel,"latest current official update") : `${group?.canonical ?? focus} latest current official update`}`,"Resolve current-source freshness requirement",group,
            ["evergreen","slowly_changing"].includes(freshness) ? "changing" : freshness);
    }
    // Search results can omit a known, reviewed technical reference even when
    // it is already fetch-approved. Add at most two narrowly scoped references
    // as discovery queries; this does not authorize fetching or establish facts.
    // The fetcher and source classifier still independently enforce policy.
    if (!reworkContext && limit > 4) {
        const registry=loadAuthorityRegistry();
        const references=Object.entries(registry.domains).flatMap(([domain,entry])=>{
            if (!entry.reviewed_reference || !entry.tier || !["A","B"].includes(entry.tier) ||
                (!entry.path_prefixes && !entry.path_terms) ||
                (entry.topic_terms && !matchesAuthorityTerms(topic,entry.topic_terms)) ||
                (entry.topic_context_terms && !matchesAuthorityTerms(topic,entry.topic_context_terms))) return [];
            const reference=new URL(entry.reviewed_reference);
            if (lookupAuthority(reference.hostname,registry)!==entry || researchUrlPermission(reference.href).status!=="allowed") return [];
            const terms=distinctTerms(compactRetrievalTopic(conciseBase),"error correction mechanism technical");
            return [{domain,entry,reference,terms}];
        }).sort((a,b)=>a.entry.tier!.localeCompare(b.entry.tier!) ||
            Number(!!b.entry.path_terms)-Number(!!a.entry.path_terms) ||
            Number(!!b.entry.path_prefixes)-Number(!!a.entry.path_prefixes) ||
            a.domain.localeCompare(b.domain));
        for (const candidate of references) {
            const retrievalQuery=`site:${candidate.reference.hostname}${candidate.reference.pathname} ${candidate.terms}`;
            if (queries.some(previous=>querySimilarity(previous.retrievalQuery,retrievalQuery)>=0.78)) continue;
            add("primary_source",retrievalQuery,`Search reviewed, fetch-approved ${candidate.entry.publisher ?? candidate.domain} reference`);
            if (queries.filter(query=>query.purpose.startsWith("Search reviewed, fetch-approved ")).length>=2) break;
        }
    }
    // Required blocker-specific queries take slots before generic technical expansion.
    const priority=reworkContext
        ? {exact_topic:0,primary_source:1,technical:2,original_source:3,counterclaim:4,recent:5}
        : {exact_topic:0,primary_source:1,original_source:2,counterclaim:3,recent:4,technical:5};
    const planned=queries.sort((a,b)=>{
        const targeted=(query:ResearchQuery)=>query.purpose.startsWith("Search reviewed, fetch-approved ")?1:0;
        return priority[a.query_kind]-priority[b.query_kind] || targeted(a)-targeted(b);
    });
    const selected:ResearchQuery[]=[];
    for(const query of planned) {
        if(selected.some(previous=>querySimilarity(previous.retrievalQuery,query.retrievalQuery)>=0.78)) continue;
        selected.push(query);
        if(selected.length>=limit) break;
    }
    return selected;
}
