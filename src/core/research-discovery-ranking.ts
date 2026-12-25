import { resolveEffectiveSourceAuthority } from "./research-classification.js";
import { loadAuthorityRegistry, lookupAuthority } from "./source-authority-registry.js";
import { researchUrlPermission, type ResearchPermission } from "./research-fetch.js";
import { topicRelevanceScore } from "./research-extraction-quality.js";
import type { DiscoveryResult } from "../providers/research-discovery.js";
import type { ResearchQuery } from "./research-query-plan.js";

export function compareSelectedResearchCandidates(a:{score:number;owner:string|null;authorityHint:string|null;url:string},
    b:{score:number;owner:string|null;authorityHint:string|null;url:string},seenOwners:ReadonlySet<string>):number {
    const adjusted=(candidate:typeof a)=>candidate.score-(seenOwners.has(candidate.owner??"")?15:0);
    const tier=(value:string|null)=>value==="A"?3:value==="B"?2:value==="C"?1:0;
    // Authority tier is a hard ordering preference, not a small score bonus.
    return tier(b.authorityHint)-tier(a.authorityHint)||adjusted(b)-adjusted(a)||a.url.localeCompare(b.url);
}

export function normalizeDiscoveryUrl(raw:string):string|null {
    try {
        const url=new URL(raw);
        if (url.protocol!=="https:" || url.username || url.password) return null;
        url.hostname=url.hostname.toLowerCase().replace(/\.$/,"");url.hash="";
        url.pathname=url.pathname.replace(/%[0-9a-f]{2}/gi,s=>/^[\w.~-]$/.test(decodeURIComponent(s)) ? decodeURIComponent(s) : s.toUpperCase()).replace(/\/$/,"") || "/";
        for(const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
        url.searchParams.sort();return url.href;
    }catch{return null;}
}

/**
 * Navigation metadata is sufficient to reject clearly unrelated results,
 * but never sufficient to establish source authority or factual support.
 */
export function discoveryResultRelevance(result:DiscoveryResult, query:ResearchQuery, topic:string): {relevant:boolean; score:number; reason:string} {
    const text=`${result.title} ${result.snippet ?? ""} ${result.url}`;
    const topicTerms=new Set((`${topic} ${query.retrievalQuery}`.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
        .filter(term=>term.length>2 && !new Set(["why","how","what","when","where","which","can","still","work","works","part","the","and","for","with"]).has(term))
        .map(term=>term.replace(/s$/u,"")));
    const resultTerms=new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(term=>term.replace(/s$/u,"")));
    const overlap=[...topicTerms].filter(term=>resultTerms.has(term) || [...resultTerms].some(candidate=>term.length>=5 && candidate.length>=5 && (candidate.startsWith(term.slice(0,5)) || term.startsWith(candidate.slice(0,5))))).length;
    const conceptFamilies=[
        ["damage","damaged","corrupt","corrupted","unreadable","obscured","missing","degradation"],
        ["restore","restored","recovery","recover","reconstruct","reconstructed","decode","decoding","readable"],
        ["error","correction","redundancy","codeword","codewords"],
    ];
    const familyMatches=conceptFamilies.filter(family=>family.some(term=>[...resultTerms].some(candidate=>candidate===term||candidate.startsWith(term)) &&
        family.some(queryTerm=>[...topicTerms].some(topicTerm=>topicTerm===queryTerm||topicTerm.startsWith(queryTerm))))).length;
    const subjectAnchor=resultTerms.has("qr")||resultTerms.has("qrcode")||resultTerms.has("barcode")||resultTerms.has("barcodes");
    const score=topicTerms.size ? Math.round(100*overlap/topicTerms.size) : 0;
    const semanticRelevant=subjectAnchor && familyMatches>=1 && (overlap>=1 || familyMatches>=2);
    const relevant=topicTerms.size===0 ? true : (overlap>=Math.min(2,topicTerms.size) && score>=25) || semanticRelevant;
    return {relevant,score,reason:relevant ? "topic_metadata_relevant" : "irrelevant_to_research_objective"};
}
export function rankDiscoveryCandidate(result:DiscoveryResult,query:ResearchQuery,topic:string,seenDomains:string[],circular=false,permissionResolver:(url:string)=>ResearchPermission=researchUrlPermission) {
    const normalized=normalizeDiscoveryUrl(result.url);
    const permission=permissionResolver(result.url);
    const domain=normalized ? new URL(normalized).hostname : null;
    const registry=loadAuthorityRegistry();
    const authority=normalized ? resolveEffectiveSourceAuthority({id:"navigation-only",job_id:"",url:normalized,canonical_url:null,title:null,
        publisher:null,publication_date:null,content_text:"",content_sha256:"",fetched_at:null,metadata_json:null},topic,registry) : null;
    const tier=authority?.sourceTier ?? null;
    const relevance=topicRelevanceScore(query.retrievalQuery,`${result.title} ${result.snippet ?? ""} ${normalized ?? ""}`);
    const primaryPurpose=["original_source","primary_source"].includes(query.query_kind);
    const metadata=`${result.title} ${result.snippet ?? ""} ${normalized ?? ""}`.toLowerCase();
    const host=domain ?? "";
    const officialSignals=/\b(official|specification|standard|standards|technical documentation|developer documentation|manufacturer documentation|iso\/iec)\b/i.test(metadata) ? 1 : 0;
    const technicalSignals=/\b(technical|engineering|implementation|algorithm|research|paper|journal|levels?|limits?|mechanism|error correction)\b/i.test(metadata) ? 1 : 0;
    const academicOrGovernment=/\.(edu|ac)(?:\.|$)/i.test(host) || /\.gov(?:\.|$)/i.test(host) ? 1 : 0;
    const communitySignals=tier==="E" || /\b(reddit|linkedin|medium|forum|community|discussion|hackathon)\b/i.test(metadata) ? 1 : 0;
    const lowEvidenceRepository=/^(?:www\.)?(?:facebook\.com|scribd\.com|reddit\.com)$/i.test(host) ? 1 : 0;
    const genericMarketingSignals=/\b( blog|marketing|generator|template|best|free|easy|simple|explained simply|tool)\b/i.test(metadata) ? 1 : 0;
    const laneQuality=query.query_kind==="primary_source"
        ? officialSignals*18 + academicOrGovernment*12 + (tier==="A"||tier==="B" ? 12 : 0) - communitySignals*18 - genericMarketingSignals*6
        : query.query_kind==="technical"
            ? technicalSignals*14 + academicOrGovernment*12 + (tier==="A"||tier==="B" ? 8 : 0) - communitySignals*16 - genericMarketingSignals*5
            : -communitySignals*8 - genericMarketingSignals*2;
    const factors={authority:tier ? {A:50,B:40,C:20,D:10,E:-20}[tier] : 0,
        relevance:relevance/5,primaryPurpose:primaryPurpose && tier==="A" ? 20 : 0,
        providerRank:Math.max(0,10-result.rank),seenDomain:domain && (seenDomains.includes(domain) || seenDomains.some(d=>
            authority?.publisher && lookupAuthority(d,registry)?.publisher===authority.publisher)) ? -12 : 0,
        circular:circular || /\b(press release|syndicated|republished|according to)\b/i.test(result.snippet ?? "") ? -25 : 0,
        freshness:query.freshness_requirement!=="evergreen" && /\b(updated|current|latest)\b/i.test(result.title) ? 5 : 0,
        laneQuality,lowEvidenceRepository:-35*lowEvidenceRepository};
    return {normalized_url:normalized,domain,discovery_status:permission.status,authority_hint:tier,
        owner:authority?.factors.owner ?? domain,score:Object.values(factors).reduce((a,b)=>a+b,0),
        reason:permission.reason,factors};
}

/** Persists both relevance dimensions while retaining `relevance` as the legacy metadata-score alias. */
export function discoveryCandidateDiagnosticFactors(
    rankingFactors:{relevance:number;[key:string]:unknown},
    metadataRelevance:number,
    extra:Record<string,unknown>={},
):Record<string,unknown> {
    return {...rankingFactors,...extra,rankingRelevance:rankingFactors.relevance,metadataRelevance,relevance:metadataRelevance};
}
