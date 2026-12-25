import { loadAuthorityRegistry, lookupAuthority, matchesAuthorityTerms, type AuthorityRegistry } from "./source-authority-registry.js";
import { hasTraceableTechnicalPercentage } from "./research-quantities.js";
import type { ResearchVerificationPolicy } from "./research-policy.js";
import { extractExplicitPublicationDateFromText } from "./research-source.js";

export type SourceTier = "A" | "B" | "C" | "D" | "E";
export const SOURCE_CLASSIFICATION_RULES_VERSION = "source-classification-v8-claim-scoped-freshness";
export type FreshnessClass = "evergreen" | "slowly_changing" | "changing" | "fast_moving" | "breaking";
export type ClaimType = "factual" | "numerical" | "comparative" | "predictive" | "opinion" | "anecdotal";
export interface VerificationSource {
    id: string; job_id: string; url: string; canonical_url: string | null; title: string | null;
    publisher: string | null; publication_date: string | null; content_text: string;
    content_sha256: string; fetched_at: string | null; metadata_json: string | null;
}
export interface VerificationClaim {
    id: string; source_id: string; job_id: string; extraction_id: string; source_sha256: string;
    claim_text: string; evidence_text: string; importance: number; evidence_verified: number;
    coreScopeAssessment?:{decision:"core"|"supporting_detail";confidence:number;decisionVersion:string};
}
export interface SourceClassification {
    sourceId: string; publisher: string | null; publicationDate: string | null; updateDate?:string|null; sourceTier: SourceTier | null;
    classificationStatus: "classified" | "needs_review"; authorityKind: string;
    freshnessClass: FreshnessClass; confidence: number; reasoning: string;
    factors: { host: string; publisherOrigin: string; primaryScope: boolean; owner: string; originUrls: string[]; appliesTo: string[]; claimScopeTerms: string[]; classificationRulesVersion: string; registryVersion: string; publicationDateProvenance?:{kind:string;sourceContentSha256:string};sourceUpdateDateProvenance?:{kind:string;sourceContentSha256:string;sourceResponseSha256:string};documentProvenance?: PatentProvenance };
}
/** Unclassified fetch-only sources may inform discovery, but cannot spend extraction calls to create evidence claims. */
export function sourceEligibleForClaimExtraction(source:Pick<SourceClassification,"classificationStatus"|"sourceTier">):boolean {
    return source.classificationStatus==="classified"&&source.sourceTier!==null;
}
export const freshnessOrder: FreshnessClass[] = ["evergreen", "slowly_changing", "changing", "fast_moving", "breaking"];
export function stricterFreshness(a: FreshnessClass, b: FreshnessClass): FreshnessClass {
    return freshnessOrder[Math.max(freshnessOrder.indexOf(a), freshnessOrder.indexOf(b))]!;
}
export function classifyFreshness(text: string, fallback: FreshnessClass = "changing"): FreshnessClass {
    if (/\b(breaking|just announced|past 24 hours|today's outage)\b/i.test(text)) return "breaking";
    if (/\b(breach|incident|outage|launch|vulnerability|cyberattack)\b/i.test(text)) return "fast_moving";
    if (/\b(current|currently|latest|price|pricing|costs|subscription|supported regions|rollout|model capabilities|version)\b/i.test(text)) return "changing";
    // Aircraft-window mechanisms are not breaking news, but the installation,
    // pane terminology and load path are design dependent. Keep them on the
    // slowly-changing evidence window instead of classifying them as evergreen
    // physics or falling through to the generic 30-day "changing" default.
    if (/\b(aircraft|airplane|aviation|airbus|boeing|a\d{3}|b\d{3})\b/i.test(text) &&
        /\b(windows?|panes?|bleed hole|breather hole|vent hole|cabin pressure|pressure differential)\b/i.test(text)) return "slowly_changing";
    if (/\b(aircraft|airplane|aviation)\b/i.test(text) &&
        /\b(manufacturer|model|variant|design|configuration|construction|outer pane|inner pane|middle pane)\b/i.test(text)) return "slowly_changing";
    // Evergreen is reserved for plainly stated, general physical laws. An
    // aircraft-specific geometry claim above remains design dependent.
    if (/\b(pressure is force per unit area|force per unit area|newton's laws|conservation of energy|conservation of momentum)\b/i.test(text)) return "evergreen";
    if (/\b(qr codes?|error[- ]correct(?:ion|ing)|reed[- ]solomon)\b/i.test(text)) return "evergreen";
    if (/\b(standard|specification|architecture)\b/i.test(text)) return "slowly_changing";
    if (/\b(fundamental|basic|mathematical|historical|binary|networking|protocol|algorithm|electrons|photons)\b/i.test(text)) return "evergreen";
    return fallback; // Unknown claim scope remains changing; page-wide keywords are not authoritative.
}

/** Claim freshness uses the assertion first; topic context only scopes terse
 * aircraft-window engineering terms and cannot turn a general physical law
 * into a changing aircraft-design claim. */
export function classifyClaimFreshness(claimText:string,topic:string):FreshnessClass {
    const direct=classifyFreshness(claimText);
    if(direct!=="changing")return direct;
    if(/\b(current|currently|latest|price|pricing|costs|subscription|supported regions|rollout|model capabilities|version)\b/i.test(claimText))return "changing";
    // Established heat-transfer mechanisms are stable physics; a claim about a
    // particular vacuum-flask construction remains design-scoped and uses the
    // existing 18-month slowly-changing window. Current model/product claims
    // are caught above and retain the 30-day changing window.
    const thermosTopic=/\b(thermos|vacuum flask|insulated flask)\b/i.test(`${topic} ${claimText}`);
    const heatMechanism=/\b(conduction|convection|radiation)\b/i.test(claimText)&&
        /\b(heat|thermal|vacuum|flask|insulation)\b/i.test(claimText);
    if(thermosTopic&&heatMechanism)return "slowly_changing";
    if(/\b(heat transfer|thermal energy transfer)\b/i.test(claimText)&&
        /\b(conduction|convection|radiation)\b/i.test(claimText)&&
        !/\b(product|model|brand|flask|thermos|vacuum|wall|design|manufactur)\b/i.test(claimText))return "evergreen";
    const aircraftContext=/\b(airplane|aircraft|aviation)\b/i.test(topic)&&/\b(window|windows|pane|panes|airplane|aircraft|aviation)\b/i.test(topic);
    const designDependentClaim=/\b(windows?|panes?|bleed hole|breather hole|vent hole|cabin pressure|pressure differential|inner pane|outer pane|middle pane|window assembly|aircraft model|manufacturer|configuration|construction)\b/i.test(claimText);
    if(aircraftContext&&designDependentClaim)return "slowly_changing";
    const qrTechnicalContext=/\b(qr code|qr codes|error correction|reed[- ]solomon)\b/i.test(topic)&&
        /\b(codewords?|error correction|reed[- ]solomon|qr codes?)\b/i.test(claimText);
    return qrTechnicalContext?classifyFreshness(`${claimText} ${topic}`):direct;
}

export interface PatentProvenance {
    publicationNumber: string | null; jurisdiction: string | null; applicant: string | null;
    assignee: string | null; documentType: string; provenanceEstablished: boolean;
}
function patentProvenance(source: VerificationSource, url: URL): PatentProvenance {
    const identifier = /^\/patent\/((US|EP|WO|JP|CN|KR|GB|DE|FR|CA|AU)\d+[A-Z]\d?)(?:\/|$)/.exec(url.pathname);
    const field = (label: string) => new RegExp(`(?:^|\\n)${label}[ \t]*:?[ \t]*(?:\\r?\\n)?[ \t]*([^\\r\\n]{1,200})`, "i").exec(source.content_text)?.[1]?.trim() ?? null;
    const publication = field("Publication number");
    const authority = field("Authority");
    return { publicationNumber: identifier?.[1] ?? null, jurisdiction: identifier?.[2] ?? null,
        applicant: field("Applicant"), assignee: field("Original Assignee") ?? field("Current Assignee"),
        documentType: "patent_publication",
        provenanceEstablished: !!identifier && publication === identifier[1] && authority === identifier[2] };
}

// Reviewed registry decides authority. Fetched metadata/content can document
// provenance or reduce trust, but can never add a domain or authority scope.
export function classifyResearchSource(source: VerificationSource, topic = "", registry: AuthorityRegistry = loadAuthorityRegistry()): SourceClassification {
    const url = new URL(source.canonical_url ?? source.url);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const path = url.pathname.toLowerCase().replace(/\/+$/u, "") || "/";
    const registeredEntry = lookupAuthority(host, registry);
    const observedQuery=[...url.searchParams.entries()].sort(([ak,av],[bk,bv])=>ak.localeCompare(bk)||av.localeCompare(bv));
    const observedQueryKey=new URLSearchParams(observedQuery).toString();
    const scoped=registeredEntry?.scoped_rules?.find(rule=>{
        const pathMatches=rule.path_exact?rule.path_exact.includes(path)&&(!rule.query_exact||rule.query_exact.includes(observedQueryKey)):
            !rule.path_prefixes||rule.path_prefixes.some(prefix=>(path===prefix||path.startsWith(`${prefix}/`)||path.startsWith(`${prefix}.`))&&(!rule.query_exact||rule.query_exact.includes(observedQueryKey)));
        return pathMatches&&matchesAuthorityTerms(topic,rule.topic_terms)&&matchesAuthorityTerms(topic,rule.topic_context_terms);
    });
    const entry=registeredEntry?.scoped_rules?(scoped?{...registeredEntry,...scoped,scoped_rules:undefined}:undefined):registeredEntry;
    let tier: SourceTier | null = null;
    let status: SourceClassification["classificationStatus"] = "needs_review";
    let kind = entry?.authority_kind ?? "unknown";
    let confidence = 25;
    let owner = entry?.publisher ?? host;
    let primaryScope = false;
    let reason = "Authority is unresolved; trusted review is required. Unknown is not community.";
    if (entry?.authority_kind === "community") {
        tier = "E"; kind = "community"; confidence = 95; status = "classified";
        reason = "Explicit community/user-authored source; not independent factual authority.";
    } else if (entry && entry.authority_kind !== "patent_repository") {
        // Every reviewed entry's declared scope is binding. Previously topic
        // and path constraints were applied only to first-party entries, which
        // let a narrowly reviewed Tier-B publisher inherit authority outside
        // its documented technical path.
        const query=[...url.searchParams.entries()].sort(([ak,av],[bk,bv])=>ak.localeCompare(bk)||av.localeCompare(bv));
        const queryKey=new URLSearchParams(query).toString();
        const pathMatches = (entry.path_exact ? entry.path_exact.includes(path) && (!entry.query_exact || entry.query_exact.includes(queryKey)) : !entry.path_prefixes || entry.path_prefixes.some(prefix =>
            path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}.`)));
        const scope = pathMatches &&
            (!entry.topic_terms || matchesAuthorityTerms(topic, entry.topic_terms)) &&
            (!entry.topic_context_terms || matchesAuthorityTerms(topic, entry.topic_context_terms)) &&
            (!entry.path_terms || entry.path_terms.some(term => host.split(".").includes(term) || path.split("/").includes(term)));
        if (scope && entry.tier) {
            tier = entry.tier; status = "classified"; confidence = entry.confidence ?? (tier === "A" ? 95 : tier === "D" ? 85 : 90);
            primaryScope = entry.authority_kind === "official_first_party";
            reason = "Reviewed registry authority applies to the job topic; claim scope and evidence must still pass verification.";
        } else reason = "Reviewed publisher is outside the configured authority scope for this topic; review required.";
    }
    const document = kind === "patent_repository" ? patentProvenance(source,url) : undefined;
    if (document) reason = document.provenanceEstablished ?
        "Patent publication identity is recorded. A mirrored invention disclosure is not proof of general technical behavior; authority requires review." :
        "Patent repository identified, but document provenance is incomplete; authority requires review.";
    // Attribution metadata/text can reduce independence but never grant trust.
    const originUrls: string[] = [];
    const storedDateObservation=source.publication_date?null:extractExplicitPublicationDateFromText(source.content_text);
    const publicationDate=source.publication_date??storedDateObservation?.date??null;
    let updateDate:string|null=null;let sourceUpdateDateProvenance:SourceClassification["factors"]["sourceUpdateDateProvenance"];
    try {
        const metadata: unknown = JSON.parse(source.metadata_json ?? "{}");
        if (metadata && typeof metadata === "object" && "origin_urls" in metadata && Array.isArray(metadata.origin_urls)) {
            for (const value of metadata.origin_urls) if (typeof value === "string") originUrls.push(value);
        }
        if(metadata&&typeof metadata==="object"&&"source_update_date" in metadata){
            const record=(metadata as Record<string,unknown>).source_update_date;
            if(record&&typeof record==="object"){
                const date=(record as Record<string,unknown>).date;
                const kind=(record as Record<string,unknown>).kind;
                const contentHash=(record as Record<string,unknown>).sourceContentSha256;
                const responseHash=(record as Record<string,unknown>).sourceResponseSha256;
                if(typeof date==="string"&&Number.isFinite(Date.parse(date))&&typeof kind==="string"&&
                    contentHash===source.content_sha256&&typeof responseHash==="string"&&/^[a-f0-9]{64}$/i.test(responseHash)){
                    updateDate=date;sourceUpdateDateProvenance={kind,sourceContentSha256:contentHash,sourceResponseSha256:responseHash};
                }
            }
        }
    } catch { /* Unusable untrusted metadata provides no positive authority. */ }
    for (const match of source.content_text.matchAll(/(?:according to|source|press release from)\s*:?\s*(https:\/\/[^\s<>"']+)/gi)) originUrls.push(match[1]!);
    return { sourceId: source.id, publisher: entry?.publisher ?? source.publisher ?? null,
        publicationDate, updateDate, sourceTier: tier, classificationStatus: status, authorityKind: kind,
        freshnessClass: classifyFreshness(topic), confidence, reasoning: reason,
        factors: { host, owner, primaryScope, publisherOrigin: source.publisher ? "fetched_metadata" : owner === host ? "unknown" : "reviewed_domain_rule",
            originUrls: [...new Set(originUrls)].sort(), appliesTo: entry?.applies_to ?? [], claimScopeTerms: entry?.claim_terms ?? [],
            classificationRulesVersion: SOURCE_CLASSIFICATION_RULES_VERSION, registryVersion: registry.version,
            ...(storedDateObservation?{publicationDateProvenance:{kind:storedDateObservation.provenance,sourceContentSha256:source.content_sha256}}:{}),
            ...(sourceUpdateDateProvenance?{sourceUpdateDateProvenance}:{}),
            ...(document ? { documentProvenance: document } : {}) } };
}

// Canonical authority for an already-fetched source. This deliberately derives
// identity from URL/registry rather than nullable legacy provenance columns.
export function resolveEffectiveSourceAuthority(source: VerificationSource, topic = "", registry: AuthorityRegistry = loadAuthorityRegistry()): SourceClassification {
    return classifyResearchSource(source,topic,registry);
}

export function classifyResearchClaim(claim: VerificationClaim, source: SourceClassification, policy: ResearchVerificationPolicy, topic = "") {
    const text = claim.claim_text;
    const claimType: ClaimType = /\b(predict|forecast|estimate|expected to|will|could)\b/i.test(text) ? "predictive" :
        /\b(I |my |personally|anecdot|one user)\b/i.test(text) ? "anecdotal" :
        /\b(think|believe|best|worst|in my opinion)\b/i.test(text) ? "opinion" :
        /\d|\b(percent|million|billion|twice|half)\b/i.test(text) ? "numerical" :
        /\b(more than|less than|faster|slower|better|compared|versus)\b/i.test(text) ? "comparative" : "factual";
    const freshnessClass = classifyClaimFreshness(text,topic);
    // A reviewed publisher is not blanket authority for every claim. When an
    // entry declares claim terms, those terms constrain all authority kinds;
    // otherwise the entry remains publisher-scoped as before.
    const authorityScopeMatched = source.factors.claimScopeTerms.length===0 ||
        matchesAuthorityTerms(text, source.factors.claimScopeTerms);
    const sensitive = /\b(safe|safety|injury|death|medical|health|fraud|criminal|stole|dangerous)\b/i.test(text);
    const importance = Math.max(claim.importance, sensitive ? 4 : 1);
    const technicalSpecificationQuantity = claimType === "numerical" && freshnessClass === "evergreen" &&
        source.sourceTier === "A" && source.classificationStatus === "classified" && source.factors.primaryScope &&
        source.factors.originUrls.length === 0 && authorityScopeMatched &&
        hasTraceableTechnicalPercentage(text,topic);
    const empiricalStatistic = /%|percent|survey|population|million|billion|prevalence|adoption|participants?|respondents?|customers?|users?|devices?/i.test(text);
    const majorStatistic = claimType === "numerical" && importance >= 4 && empiricalStatistic && !technicalSpecificationQuantity;
    const independentRequired = (freshnessClass === "breaking" && policy.source_selection.independence_check.required_for.includes("breaking_news")) ||
        (sensitive && policy.source_selection.independence_check.required_for.includes("safety_relevant_claim")) ||
        (majorStatistic && policy.source_selection.independence_check.required_for.includes("major_statistics"));
    return { claimId: claim.id, claimType, importance, freshnessClass, authorityScopeMatched, sensitive, majorStatistic,
        technicalSpecificationQuantity,
        independentRequired, freshnessMatters: freshnessClass !== "evergreen", numericalRequired: claimType === "numerical" };
}
export type ClaimClassification = ReturnType<typeof classifyResearchClaim>;

export function sourceIsFresh(source: SourceClassification, freshness: FreshnessClass, asOf: Date, policy: ResearchVerificationPolicy): boolean {
    // A publisher-labeled update date is the freshest statement about this
    // document's reviewed content; retain publicationDate separately for
    // provenance and prefer the update date only for source-age evaluation.
    const freshnessDate=source.updateDate??source.publicationDate??null;
    if (!freshnessDate) return freshness === "evergreen";
    const date = new Date(freshnessDate);
    if (!Number.isFinite(date.getTime()) || date > asOf) return false;
    const age = policy.freshness_classes[freshness].preferred_source_age;
    const cutoff = new Date(asOf);
    if (age.years) cutoff.setUTCFullYear(cutoff.getUTCFullYear() - age.years);
    if (age.months) cutoff.setUTCMonth(cutoff.getUTCMonth() - age.months);
    if (age.days) cutoff.setUTCDate(cutoff.getUTCDate() - age.days);
    if (age.hours) cutoff.setUTCHours(cutoff.getUTCHours() - age.hours);
    return date >= cutoff || (freshness === "evergreen" && source.sourceTier !== null && ["A", "B"].includes(source.sourceTier));
}
