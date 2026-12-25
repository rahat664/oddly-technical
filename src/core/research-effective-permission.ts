import type Database from "better-sqlite3";
import crypto from "node:crypto";
import { normalizeDiscoveryUrl } from "./research-discovery-ranking.js";
import { researchUrlPermission, type ResearchPermission } from "./research-fetch.js";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { getActiveAutonomousResearchSourcePolicy, matchAutonomousResearchSourceRule } from "./autonomous-research-source-policy.js";

export type EffectiveResearchPermission = ResearchPermission;

function boundedUnclassifiedCandidatePermission(db:Database.Database,jobId:string,active:NonNullable<ReturnType<typeof getActiveAutonomousResearchSourcePolicy>>,normalized:string,reserve:boolean,researchStageRunId:string):EffectiveResearchPermission{
    const discovery=active.discovery;
    if(!discovery.enabled)return {status:"approval_required",reason:"domain_not_allowed"};
    const url=new URL(normalized);
    if(url.protocol!=="https:"||url.port||url.username||url.password||url.hash)return {status:"blocked_by_policy",reason:"automatic_source_url_not_canonical_https"};
    const urlSha256=crypto.createHash("sha256").update(normalized).digest("hex");
    const decide=()=>{
        const rows=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type IN ('autonomous_source_candidate_admitted','autonomous_source_candidate_held')").all(jobId) as {payload_json:string}[];
        const seen=new Map<string,{decision:string;reasonCode?:string}>(),admittedUrls=new Set<string>(),hosts=new Set<string>();
        for(const row of rows){try{const p=JSON.parse(row.payload_json);if(p.policyId!==active.policyId||p.policyVersion!==active.policyVersion||p.policySha256!==active.policySha256)continue;if(typeof p.urlSha256==="string"){seen.set(p.urlSha256,{decision:String(p.decision??"held"),...(typeof p.reasonCode==="string"?{reasonCode:p.reasonCode}:{})});if(p.decision==="admitted")admittedUrls.add(p.urlSha256);}if(p.decision==="admitted"&&typeof p.host==="string")hosts.add(p.host);}catch{/* malformed diagnostics never grant extra budget */}}
        const prior=seen.get(urlSha256);if(prior)return prior.decision==="admitted"?{status:"allowed",reason:"approved_bounded_unclassified_source_discovery"} as const:{status:"approval_required",reason:prior.reasonCode??"source_discovery_candidate_held"} as const;
        const reason=admittedUrls.size>=discovery.maxUrlsPerJob?"source_discovery_url_budget_exhausted":!hosts.has(url.hostname)&&hosts.size>=discovery.maxDistinctHostsPerJob?"source_discovery_host_budget_exhausted":null;
        if(reserve)appendResearchEvent(db,jobId,reason?"autonomous_source_candidate_held":"autonomous_source_candidate_admitted",{
            researchStageRunId,policyId:active.policyId,policyVersion:active.policyVersion,policySha256:active.policySha256,
            host:url.hostname.toLowerCase(),path:url.pathname,urlSha256,sourceType:"unclassified_public_web_candidate",
            sourceAuthorityGranted:false,claimEvidenceVerified:false,decision:reason?"held":"admitted",...(reason?{reasonCode:reason}:{})});
        return reason?{status:"approval_required" as const,reason}:{status:"allowed" as const,reason:"approved_bounded_unclassified_source_discovery"};
    };
    if(!reserve)return decide();
    const tx=db.transaction(decide);
    return tx.immediate();
}

function effectivePermission(db:Database.Database,jobId:string,researchStageRunId:string,rawUrl:string,reserve:boolean):EffectiveResearchPermission{
    const baseline = researchUrlPermission(rawUrl);
    if (baseline.status !== "approval_required" || baseline.reason !== "domain_not_allowed") return baseline;
    const normalized = normalizeDiscoveryUrl(rawUrl);
    if (!normalized) return baseline;
    const review = db.prepare(`SELECT decision FROM research_candidate_reviews
        WHERE job_id=? AND research_stage_run_id=? AND normalized_url=?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(jobId,researchStageRunId,normalized) as {decision:"approved"|"rejected"}|undefined;
    if (review?.decision === "approved") return {status:"allowed",reason:"reviewed_candidate_exact_url"};
    if (review?.decision === "rejected") return {status:"blocked_by_policy",reason:"operator_rejected_candidate"};
    const topic=(getJobById(db,jobId)?.topic ?? "");
    const active=getActiveAutonomousResearchSourcePolicy(db);
    const rule=active&&matchAutonomousResearchSourceRule(active.rules,normalized,topic);
    if(rule){
        const url=new URL(normalized);
        if(reserve)appendResearchEvent(db,jobId,"autonomous_source_rule_matched",{researchStageRunId,policyId:active!.policyId,policyVersion:active!.policyVersion,
            policySha256:active!.policySha256,ruleId:rule.id,host:url.hostname.toLowerCase(),path:url.pathname,sourceType:rule.sourceType,
            authorityTier:rule.tier,decision:"network_allowed_pending_claim_verification"});
        return {status:"allowed",reason:`approved_autonomous_source_rule:${rule.id}`};
    }
    if(active?.discovery.enabled){
        const admitted=boundedUnclassifiedCandidatePermission(db,jobId,active,normalized,reserve,researchStageRunId);
        if(admitted.status==="allowed")return admitted;
        if(admitted.reason!=="domain_not_allowed")return admitted;
    }
    return baseline;
}

/** Non-mutating permission preview for ranking and display; never consumes policy quota or writes audit. */
export function previewResearchEffectiveUrlPermission(db:Database.Database,jobId:string,researchStageRunId:string,rawUrl:string):EffectiveResearchPermission{
    return effectivePermission(db,jobId,researchStageRunId,rawUrl,false);
}

/** Durable authorization at the point a source is actually selected for network access. */
export function researchEffectiveUrlPermission(db: Database.Database, jobId: string, researchStageRunId: string, rawUrl: string): EffectiveResearchPermission {
    return effectivePermission(db,jobId,researchStageRunId,rawUrl,true);
}
