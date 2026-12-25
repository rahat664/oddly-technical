import { extractBlockerEvidence } from "./research-targeted-extraction.js";
import { topicRelevanceScore } from "./research-extraction-quality.js";
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { configuredDiscoveryProvider, DiscoveryResultSchema, type DiscoveryProvider, type DiscoveryResult } from "../providers/research-discovery.js";
import { DiscoveryConfigSchema, loadDiscoveryConfig, type DiscoveryConfig } from "./research-discovery-config.js";
import { researchBudget, spendResearchBudget, withResearchBudgetOperation, withPhaseLlmAttemptLedger, withResearchStageRunBudgetLedger, type ResearchBudget } from "./research-budget.js";
import { ResearchStageRunBudgetLedger, hasResearchStageBudgetLedgerSchema } from "../db/research-stage-budget-ledger.js";
import type { ResearchPhaseLedger } from "./research-phase-ledger.js";
import { planResearchQueries, type VerificationResult } from "./research-query-plan.js";
import { compareSelectedResearchCandidates, discoveryCandidateDiagnosticFactors, discoveryResultRelevance, normalizeDiscoveryUrl, rankDiscoveryCandidate } from "./research-discovery-ranking.js";
import { fetchResearchSource } from "./research-source.js";
import { DensoHostRequestGuard, researchUrlPermission, ResearchFetchError, type ResearchFetchDependencies } from "./research-fetch.js";
import { previewResearchEffectiveUrlPermission, researchEffectiveUrlPermission } from "./research-effective-permission.js";
import { buildApprovedPolicySourceSeeds, getActiveAutonomousResearchSourcePolicy } from "./autonomous-research-source-policy.js";
import { researchFetchHistory } from "./research-fetch-history.js";
import { extractClaimsFromSource } from "./extract-research-claims.js";
import { createResearchVerificationSemanticCache, isResearchVerificationRunCurrent, verifyJobResearch } from "./verify-research.js";
import { abortable } from "./verification-work.js";
import { DiscoveryProviderError } from "../providers/discovery-provider-error.js";
import { getResearchReworkContext, type ResearchReworkContext } from "../db/stages.js";
import { normalizeClaimText } from "./research-semantics.js";
import { buildResearchGate } from "./research-verification-rules.js";
import { loadAuthorityRegistry } from "./source-authority-registry.js";
import { extendAuthorityRegistryWithAutonomousRules } from "./autonomous-research-source-policy.js";
import { resolveEffectiveSourceAuthority, sourceEligibleForClaimExtraction, type VerificationSource } from "./research-classification.js";
import { hasResearchSourceCaptureSchema } from "../db/research-source-captures-v15.js";

export interface DiscoveryRound {
    round:number; queries:number; candidates:number; duplicates:number; allowed:number; approvalRequired:number;
    fetched:number; claims:number; verificationRunId:string; gatePassed:boolean; blockers:string[];
    irrelevant:number;
    planningVerificationRunId:string; initialBlockers:string[]; verifiedGroupIds:string[]; existingDomains:string[];
    providerError?:string;
}
export type ReworkDiscoveryOutcome="meaningful_new_coverage"|"pending_relevant_candidate_approval"|"discovery_exhausted_no_effective_coverage";
export interface DiscoveryDependencies {
    config?:DiscoveryConfig; provider?:DiscoveryProvider; signal?:AbortSignal;
    fetchSource?:(db:Database.Database,jobId:string,url:string,fetchDependencies?:ResearchFetchDependencies)=>Promise<{id:string}>;
    extract?:(db:Database.Database,jobId:string,sourceId:string)=>Promise<{claims:unknown[]}>;
    verify?:(db:Database.Database,jobId:string)=>Promise<VerificationResult>;
    targetedExtract?:typeof extractBlockerEvidence;
    progress?:(round:DiscoveryRound)=>void;
    reworkContext?:ResearchReworkContext;
    phaseLlm?:{ledger:ResearchPhaseLedger;attemptId:string;artifactRoot:string};
    /** Injected only by production stage orchestration or the bounded research CLI. */
    stageRunBudgetLedger?:ResearchStageRunBudgetLedger;
    /** Internal, opt-in safeguard for a separately authorized isolated invocation. */
    densoHostRequestGuard?:{enabled:true};
}
interface PrioritySourcePreparation {attempted:number;fetched:number;extracted:number;reusedExtractions:number;existingSourcesProcessed:number;blocked:number;sourceIds:string[]}
export async function preparePriorityPolicySources(input:{db:Database.Database;jobId:string;runId:string;stageRunId:string|null;topic:string;seeds:ReturnType<typeof buildApprovedPolicySourceSeeds>;
    config:DiscoveryConfig;usage:ResearchBudget;signal?:AbortSignal;permissionForUrl:(url:string)=>ReturnType<typeof researchUrlPermission>;
    sourceRegistry:ReturnType<typeof extendAuthorityRegistryWithAutonomousRules>;fetchSource:NonNullable<DiscoveryDependencies["fetchSource"]>;
    extract:NonNullable<DiscoveryDependencies["extract"]>;densoHostRequestGuard?:DensoHostRequestGuard}):Promise<PrioritySourcePreparation>{
    const result:PrioritySourcePreparation={attempted:0,fetched:0,extracted:0,reusedExtractions:0,existingSourcesProcessed:0,blocked:0,sourceIds:[]};
    const {db,jobId,runId}=input;
    const pending:{candidateId:string|null;sourceId:string;source:VerificationSource;priorExtractionIds:Set<string>;existing:boolean}[]=[];
    const seen=(db.prepare("SELECT url,canonical_url FROM research_sources WHERE job_id=? AND status='fetched'").all(jobId) as {url:string;canonical_url:string|null}[])
        .flatMap(row=>[row.url,row.canonical_url]).filter((url):url is string=>!!url).map(normalizeDiscoveryUrl).filter((url):url is string=>!!url);
    const tierRank={A:0,B:1} as const;const processedSourceIds=new Set<string>();
    for(const seed of [...input.seeds].sort((a,b)=>tierRank[a.tier]-tierRank[b.tier]||a.url.localeCompare(b.url))){
        input.signal?.throwIfAborted();
        const normalized=normalizeDiscoveryUrl(seed.url);if(!normalized||processedSourceIds.has(normalized))continue;
        processedSourceIds.add(normalized);
        const permission=input.permissionForUrl(seed.url);if(permission.status!=="allowed"){result.blocked++;continue;}
        const existingRows=db.prepare("SELECT id,url,canonical_url,content_text,content_sha256 FROM research_sources WHERE job_id=? AND status='fetched'").all(jobId) as
            Array<{id:string;url:string;canonical_url:string|null;content_text:string|null;content_sha256:string|null}>;
        const existing=existingRows.find(row=>[row.url,row.canonical_url].some(value=>value&&normalizeDiscoveryUrl(value)===normalized));
        if(existing){
            // A policy seed can name an already fetched URL whose bytes were
            // refreshed. Re-evaluate the current immutable content version
            // without network access; URL deduplication must not suppress its
            // first compatible full claim extraction.
            result.attempted++;result.existingSourcesProcessed++;result.sourceIds.push(existing.id);
            if(typeof existing.content_text!=="string"||typeof existing.content_sha256!=="string"||
                createHash("sha256").update(existing.content_text,"utf8").digest("hex")!==existing.content_sha256){result.blocked++;continue;}
            if(hasResearchSourceCaptureSchema(db)){
                const latest=db.prepare("SELECT content_sha256 FROM research_source_captures WHERE job_id=? AND source_id=? ORDER BY version DESC LIMIT 1")
                    .get(jobId,existing.id) as {content_sha256:string}|undefined;
                if(latest&&latest.content_sha256!==existing.content_sha256){result.blocked++;continue;}
            }
            const source=db.prepare(`SELECT id,job_id,url,canonical_url,title,publisher,publication_date,content_text,content_sha256,fetched_at,metadata_json
                FROM research_sources WHERE id=? AND job_id=? AND status='fetched'`).get(existing.id,jobId) as VerificationSource|undefined;
            if(!source)continue;
            const authority=resolveEffectiveSourceAuthority(source,input.topic,input.sourceRegistry);
            if(!sourceEligibleForClaimExtraction(authority)){result.blocked++;continue;}
            const priorExtractionIds=new Set((db.prepare("SELECT id FROM research_claim_extractions WHERE job_id=? AND source_id=? AND source_sha256=? AND status='completed'")
                .all(jobId,existing.id,source.content_sha256) as Array<{id:string}>).map(row=>row.id));
            appendResearchEvent(db,jobId,"research_policy_seed_existing_source_selected",{runId,sourceId:existing.id,
                sourceSha256:source.content_sha256,policyRuleId:seed.ruleId,captureReprocessed:true,networkRequestPerformed:false});
            pending.push({candidateId:null,sourceId:existing.id,source,priorExtractionIds,existing:true});
            continue;
        }
        if(seen.includes(normalized))continue;
        const fetchedCount=(db.prepare("SELECT COUNT(*) n FROM research_sources WHERE job_id=? AND status='fetched'").get(jobId) as {n:number}).n;
        if(input.usage.network>=input.usage.maxNetwork||fetchedCount>=input.config.max_total_sources)break;
        if(input.stageRunId){const history=researchFetchHistory(db,jobId,input.stageRunId,seed.url);
            if(history.disposition==="terminal_for_stage"||history.disposition==="backoff"){result.blocked++;continue;}}
        result.attempted++;
        const queryId=randomUUID(),candidateId=randomUUID();
        db.prepare(`INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,target_claim_group_id,preferred_source_tiers,freshness_requirement)
            VALUES(?,?,?,1,?,'primary_source',?,NULL,?,'evergreen')`).run(queryId,runId,jobId,seed.url,`Approved source rule ${seed.ruleId}`,JSON.stringify([seed.tier]));
        db.prepare(`INSERT INTO research_discovery_candidates(id,research_run_id,query_id,url,normalized_url,domain,title,snippet,provider,provider_rank,discovered_at,
            discovery_status,authority_hint,score,reason,factors_json) VALUES(?,?,?,?,?,?,?,?,'approved_policy_rule',0,?,'allowed',?,1000,'active_topic_scoped_authority_rule',?)`)
            .run(candidateId,runId,queryId,seed.url,normalized,new URL(normalized).hostname,seed.publisher,`Active source policy rule ${seed.ruleId}`,
                new Date().toISOString(),seed.tier,JSON.stringify({approvedPolicyRuleId:seed.ruleId,authorityTier:seed.tier,sourceType:seed.sourceType,preparedBeforeVerification:true}));
        db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,reason) VALUES(?,?,?,'fetch_attempt','priority_authoritative_source_preparation')")
            .run(randomUUID(),runId,candidateId);
        try{
            const fetchDependencies:ResearchFetchDependencies={...(input.signal?{signal:input.signal}:{}),permission:input.permissionForUrl,
                beforeRequest:url=>{if(seen.includes(normalizeDiscoveryUrl(url.href)??""))throw new ResearchFetchError("Source canonical URL already fetched for this job");},
                ...(input.densoHostRequestGuard?{densoHostRequestGuard:input.densoHostRequestGuard}:{})};
            const fetched=await input.fetchSource(db,jobId,seed.url,fetchDependencies);
            result.fetched++;result.sourceIds.push(fetched.id);seen.push(normalized);
            db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,'fetched',?,'priority_source_ready_before_verification')")
                .run(randomUUID(),runId,candidateId,fetched.id);
            const source=db.prepare(`SELECT id,job_id,url,canonical_url,title,publisher,publication_date,content_text,content_sha256,fetched_at,metadata_json
                FROM research_sources WHERE id=? AND job_id=? AND status='fetched'`).get(fetched.id,jobId) as VerificationSource|undefined;
            if(!source)continue;
            const authority=resolveEffectiveSourceAuthority(source,input.topic,input.sourceRegistry);
            if(!sourceEligibleForClaimExtraction(authority)){result.blocked++;continue;}
            const priorExtractionIds=new Set((db.prepare("SELECT id FROM research_claim_extractions WHERE job_id=? AND source_id=? AND source_sha256=? AND status='completed'")
                .all(jobId,fetched.id,source.content_sha256) as Array<{id:string}>).map(row=>row.id));
            pending.push({candidateId,sourceId:fetched.id,source,priorExtractionIds,existing:false});
        }catch(error){
            result.blocked++;
            db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,reason) VALUES(?,?,?,'fetch_failed',?)")
                .run(randomUUID(),runId,candidateId,input.usage.exhausted?"network_budget_exhausted":error instanceof Error?error.message.slice(0,120):"fetch_failed");
            if(input.usage.exhausted)break;
        }
    }
    // All authorized Tier A/B source bodies are now present before spending
    // extraction or verification calls. Extraction remains tier ordered.
    for(const item of pending){
        if(input.usage.exhausted)break;
        try{
            const extraction=await withResearchBudgetOperation("source_extraction",()=>input.extract(db,jobId,item.sourceId),item.sourceId);
            result.extracted+=extraction.claims.length;
            const extractionId="extractionId" in extraction&&typeof extraction.extractionId==="string"?extraction.extractionId:null;
            const reused=extractionId!==null&&item.priorExtractionIds.has(extractionId);
            if(reused)result.reusedExtractions++;
            if(item.candidateId)db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,'extracted',?,?)")
                .run(randomUUID(),runId,item.candidateId,item.sourceId,reused?"validated_extraction_reuse":"priority_source_extraction_completed");
            if(item.existing)appendResearchEvent(db,jobId,"research_policy_seed_existing_source_extraction_completed",{runId,sourceId:item.sourceId,
                sourceSha256:item.source.content_sha256,extractionId,
                outcome:reused?"compatible_extraction_reused":"new_compatible_extraction_created",claimCount:extraction.claims.length});
        }catch(error){
            db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,'extraction_failed',?,?)")
                .run(randomUUID(),runId,item.candidateId,item.sourceId,input.usage.exhausted?"llm_budget_exhausted":error instanceof Error?error.message.slice(0,120):"extraction_failed");
        }
    }
    return result;
}

function researchClaimTokens(text:string):Set<string> {
    const stop=new Set("a an the and or is are was were has have in on at to of for with from by can could may will not no qr code codes error correction restore restoration data level levels total which that this".split(" "));
    return new Set((normalizeClaimText(text).match(/[\p{L}\p{N}]+/gu) ?? []).filter(token=>!stop.has(token)).map(token=>token.replace(/s$/u,"")));
}

/**
 * A newly persisted row is not automatically new coverage. Extraction retries
 * can reproduce an earlier claim with a fresh ID. Keep this deterministic and
 * conservative: exact normalized text, or near-identical substantive token
 * coverage, is an existing proposition. Validation remains the authority for
 * whether a genuinely new proposition is trusted.
 */
export function semanticallyDuplicateResearchClaim(candidate:string, existing:string[]):boolean {
    const candidateNormalized=normalizeClaimText(candidate);
    const candidateTokens=researchClaimTokens(candidate);
    return existing.some(previous=>{
        if(candidateNormalized===normalizeClaimText(previous))return true;
        const previousTokens=researchClaimTokens(previous);
        if(!candidateTokens.size || !previousTokens.size)return false;
        const shared=[...candidateTokens].filter(token=>previousTokens.has(token)).length;
        const union=new Set([...candidateTokens,...previousTokens]).size;
        const smaller=Math.min(candidateTokens.size,previousTokens.size);
        return shared/union>=0.86 || shared/smaller>=0.92;
    });
}

/**
 * Rework gate view: an unverified current group that is only a conservative
 * duplicate of an accepted source-validation proposition must not shadow the
 * carried-forward authoritative group. This is scoped to exact rework context;
 * contradictions, changed qualifiers, and material differences remain blockers.
 */
export function suppressRedundantReworkCoreGroups(verification:VerificationResult,reworkContext:ResearchReworkContext|undefined):VerificationResult {
    if(!reworkContext)return verification;
    const baseline=reworkContext.priorValidatedEvidence.map(item=>item.evidence);
    const redundant=new Set(verification.groups.filter(group=>{
        if(group.status==="verified")return false;
        if(group.factors.materialContradiction||group.factors.unresolvedMaterialPotentialContradiction)return false;
        return baseline.some(text=>semanticallyDuplicateResearchClaim(group.canonical,[text]));
    }).map(group=>group.id));
    if(!redundant.size)return verification;
    const effectiveGroups=verification.groups.filter(group=>!redundant.has(group.id));
    const rawGate=buildResearchGate(effectiveGroups as any, false);
    const baselineSatisfiesCore=baseline.length>0 && rawGate.coreGroupIds.length===0;
    const gateBlockers=baselineSatisfiesCore ? rawGate.gateBlockers.filter(item=>item!=="no_core_groups") : rawGate.gateBlockers;
    const gate={...rawGate,
        coreClaimsVerified:baselineSatisfiesCore || rawGate.coreClaimsVerified,
        freshnessRequirementsSatisfied:baselineSatisfiesCore || rawGate.freshnessRequirementsSatisfied,
        gateBlockers,
        humanReviewRequired:gateBlockers.length>0,
        enoughEvidenceForScript:gateBlockers.length===0,
    };
    return {...verification,groups:effectiveGroups,gate};
}

export function countReworkFindingsSinceValidation(db:Database.Database,jobId:string,reworkContext:ResearchReworkContext|undefined):number {
    if(!reworkContext)return 0;
    const validation=db.prepare("SELECT finished_at FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status IN ('completed','blocked')")
        .get(reworkContext.sourceResearchValidationStageRunId,jobId) as {finished_at:string|null}|undefined;
    if(!validation?.finished_at)return 0;
    const claims=db.prepare(`SELECT c.claim_text,c.created_at,c.rowid
        FROM research_claims c JOIN research_claim_extractions e ON e.id=c.extraction_id AND e.status='completed'
        WHERE c.job_id=? ORDER BY c.created_at,c.rowid`).all(jobId) as {claim_text:string;created_at:string;rowid:number}[];
    const prior=claims.filter(claim=>claim.created_at<=validation.finished_at!);
    const newCoverage:string[]=[];
    for(const claim of claims.filter(claim=>claim.created_at>validation.finished_at!)){
        if(semanticallyDuplicateResearchClaim(claim.claim_text,[...prior.map(item=>item.claim_text),...newCoverage]))continue;
        newCoverage.push(claim.claim_text);
    }
    return newCoverage.length;
}

/** Serializes the active-run check and insert so separate CLI processes cannot both start discovery. */
export function beginResearchDiscoveryRun(db:Database.Database,input:{runId:string;jobId:string;researchStageRunId:string|null;config:DiscoveryConfig;budgetPolicy?:{policyId:string;version:number;definitionSha256:string}}):void {
    const begin=db.transaction(()=>{
        if(db.prepare("SELECT id FROM research_discovery_runs WHERE job_id=? AND status='running'").get(input.jobId))
            throw new Error("Research discovery already running for this job");
        db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json) VALUES(?,?,?,'running',?)")
            .run(input.runId,input.jobId,input.researchStageRunId,JSON.stringify({...input.config,...(input.budgetPolicy?{budgetPolicy:input.budgetPolicy}:{})}));
    });
    begin.immediate();
}

/**
 * Extraction and verification have separate operation ceilings. When extraction
 * reaches its own ceiling, a current verifier pass may still safely evaluate the
 * completed extraction checkpoints, provided both the invocation-wide and
 * verification-specific budgets still admit work.
 */
export function canVerifyAfterSourceExtractionBudgetExhaustion(usage:ResearchBudget):boolean {
    if(usage.exhausted!=='llm'||usage.exhaustedOperation!=="source_extraction")return false;
    if(usage.llm>=usage.maxLlm)return false;
    const limit=usage.maxLlmCallsByOperation?.verification_initial;
    const attempts=usage.llmAttemptsByOperation?.verification_initial?.attempts??0;
    return limit===undefined||attempts<limit;
}

export async function discoverJobResearch(db:Database.Database,jobId:string,deps:DiscoveryDependencies={}) {
    const config=DiscoveryConfigSchema.parse(deps.config ?? loadDiscoveryConfig());
    if(config.max_llm_calls>64 && !deps.phaseLlm)throw new Error("research_llm_budget_override_requires_phase_4c4h_isolated_ledger");
    if(config.max_llm_calls>128)throw new Error("research_llm_budget_override_exceeds_phase_allowance");
    if(deps.densoHostRequestGuard?.enabled && !deps.phaseLlm)throw new Error("denso_host_request_guard_requires_phase_4c4h_isolated_context");
    if(deps.densoHostRequestGuard?.enabled && deps.fetchSource)throw new Error("denso_host_request_guard_custom_fetcher_not_supported");
    deps.phaseLlm?.ledger.assertAttemptBindings({attemptId:deps.phaseLlm.attemptId,jobId,database:db,artifactRoot:deps.phaseLlm.artifactRoot});
    const job=getJobById(db,jobId);
    if (!job || job.status!=="running" || job.current_stage!=="research") throw new Error("Job must be running at research");
    const activeResearch = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string}[];
    const reworkContext=deps.reworkContext ?? (activeResearch.length===1 ? getResearchReworkContext(db,jobId,activeResearch[0]!.id) : undefined);
    const researchStageRunId=activeResearch.length===1 ? activeResearch[0]!.id : null;
    const permissionForUrl=(url:string)=>researchStageRunId ? researchEffectiveUrlPermission(db,jobId,researchStageRunId,url) : researchUrlPermission(url);
    const previewPermissionForUrl=(url:string)=>researchStageRunId ? previewResearchEffectiveUrlPermission(db,jobId,researchStageRunId,url) : researchUrlPermission(url);
    const runId=randomUUID();
    const densoHostRequestGuard=deps.densoHostRequestGuard?.enabled ? new DensoHostRequestGuard(runId,diagnostic=>{
        const eventType=!diagnostic.admitted ? "research_protected_host_request_rejected" : diagnostic.phase==="reservation" ?
            "research_protected_host_request_admitted" : diagnostic.failureCategory ?
                "research_protected_host_request_failed" : "research_protected_host_response_received";
        appendResearchEvent(db,jobId,eventType,{
            invocationId:diagnostic.invocationId,targetHostname:diagnostic.targetHostname,attemptNumber:diagnostic.attemptNumber,
            phase:diagnostic.phase,
            transportAdmitted:diagnostic.admitted,transportDenied:!diagnostic.admitted,failureCategory:diagnostic.failureCategory,
            redirectHop:diagnostic.redirectHop,remainingAllowance:diagnostic.remainingAllowance,
        });
    }) : undefined;
    const ledgerPolicy=deps.stageRunBudgetLedger&&researchStageRunId?deps.stageRunBudgetLedger.policy(researchStageRunId):undefined;
    if(researchStageRunId&&hasResearchStageBudgetLedgerSchema(db)&&!deps.stageRunBudgetLedger)throw new Error("research_stage_run_budget_ledger_context_required");
    const durableUsage=deps.stageRunBudgetLedger&&researchStageRunId?deps.stageRunBudgetLedger.usage(researchStageRunId):undefined;
    const configuredOperationLimits=config.max_llm_calls_by_operation??{topic_evaluation:8,verification_initial:40,targeted_extraction:8,
        verification_after_local_review:12,source_extraction:8,verification_after_source_extraction:40,model_readiness:4,provider_health:2,llm_inference:8,other:8};
    // Once a stage run has an immutable policy binding, its versioned limits are
    // authoritative. The legacy YAML limits remain the fallback for isolated
    // discovery tests/tools and are not allowed to silently cap an approved v2.
    const effectiveOperationLimits=ledgerPolicy?Object.fromEntries(Object.entries(ledgerPolicy.operationLimits).map(([operation,limit])=>[
        operation,Math.max(0,limit-(durableUsage?.byOperation[operation]??0)),
    ])):configuredOperationLimits;
    const usage:ResearchBudget={llm:0,network:0,maxLlm:Math.min(config.max_llm_calls,ledgerPolicy?Math.max(0,ledgerPolicy.globalLimit-(durableUsage?.globalUsed??0)):config.max_llm_calls),maxNetwork:config.max_network_requests,
        maxLlmCallsByOperation:effectiveOperationLimits as Record<string,number>,llmAttemptsByOperation:{}};
    const semanticCache=createResearchVerificationSemanticCache();
    if(deps.signal)Object.defineProperty(usage,"signal",{value:deps.signal,enumerable:false});
    beginResearchDiscoveryRun(db,{runId,jobId,researchStageRunId,config,...(ledgerPolicy?{budgetPolicy:{policyId:ledgerPolicy.policyId,version:ledgerPolicy.version,definitionSha256:ledgerPolicy.definitionSha256}}:{})});
    const rounds:DiscoveryRound[]=[];
    const selected:{id:string;url:string;score:number;owner:string|null;authorityHint:string|null}[]=[];
    const reviewedSeeds=db.prepare(`SELECT id,url,normalized_url,reason FROM research_reviewed_source_seeds
        WHERE job_id=? AND research_stage_run_id=? ORDER BY created_at,id`).all(jobId,activeResearch.length===1 ? activeResearch[0]!.id : "") as {id:string;url:string;normalized_url:string;reason:string}[];
    const activeSourcePolicy=getActiveAutonomousResearchSourcePolicy(db);
    const approvedPolicySeeds=activeSourcePolicy?buildApprovedPolicySourceSeeds(activeSourcePolicy.rules,job.topic):[];
    const sourceRegistry=activeSourcePolicy?extendAuthorityRegistryWithAutonomousRules(loadAuthorityRegistry(),activeSourcePolicy.rules):loadAuthorityRegistry();
    const localReview={existingSourcesReviewed:0,targetedReextractions:0,evidenceFound:0,blockersResolvedLocally:0,resolutionsCreated:0,targetedEvidenceRelations:[] as string[],targetedEvidenceCounts:{} as Record<string,number>,targetedEligibleEvidenceCounts:{} as Record<string,number>,targetedSourceAuthorities:[] as string[],externalDiscoveryRequired:false};
    const prioritySourcePreparation:PrioritySourcePreparation={attempted:0,fetched:0,extracted:0,reusedExtractions:0,existingSourcesProcessed:0,blocked:0,sourceIds:[]};
    let verification:VerificationResult|undefined;
    const persistedReworkFindingCount=countReworkFindingsSinceValidation(db,jobId,reworkContext);
    const active=()=>{
        deps.signal?.throwIfAborted();
        const current=getJobById(db,jobId);
        if (current?.status!=="running" || current.current_stage!=="research") throw new Error("Research job changed during discovery");
    };
    let verificationFinalizationAttempted=false;
    const finish=async(stopReason:string)=>{
        let verificationSnapshotCurrent=false;
        const hasPersistedVerification=!!verification?.runId&&!!db.prepare("SELECT 1 FROM research_verification_runs WHERE id=? AND job_id=?").get(verification.runId,jobId);
        if(verification&&hasPersistedVerification)verificationSnapshotCurrent=isResearchVerificationRunCurrent(db,jobId,verification.runId);
        else verificationSnapshotCurrent=!!verification&&!!deps.verify;
        if(verification&&hasPersistedVerification&&!verificationSnapshotCurrent&&!verificationFinalizationAttempted&&!usage.exhausted){
            verificationFinalizationAttempted=true;
            try{
                const finalVerify=deps.verify??((db:Database.Database,id:string)=>verifyJobResearch(db,id,{semanticCache,...(deps.signal?{signal:deps.signal}:{})}));
                verification=suppressRedundantReworkCoreGroups(await withResearchBudgetOperation("verification_after_local_review",()=>finalVerify(db,jobId)),reworkContext);
                verificationSnapshotCurrent=isResearchVerificationRunCurrent(db,jobId,verification.runId);
                appendResearchEvent(db,jobId,"research_stale_verification_snapshot_rechecked",{runId,verificationRunId:verification.runId,
                    snapshotCurrent:verificationSnapshotCurrent,reason:"research_evidence_changed_after_verification"});
            }catch(error){
                if(usage.exhausted)stopReason=`${usage.exhausted}_budget_exhausted`;
                else appendResearchEvent(db,jobId,"research_stale_verification_snapshot_recheck_failed",{runId,reason:error instanceof Error&&error.message.includes("verification_already_running")?"verification_already_running":"verification_failed"});
                verificationSnapshotCurrent=false;
            }
        }
        if(verification&&!verificationSnapshotCurrent&&stopReason==="gate_passed")stopReason="verification_snapshot_stale";
        const currentRunFindingCount=rounds.reduce((n,r)=>n+r.claims,0)+localReview.evidenceFound;
        const meaningfulNewCoverage=rounds.some(round=>round.fetched>0 && round.claims>0) || prioritySourcePreparation.extracted>0 || localReview.evidenceFound>0 || persistedReworkFindingCount>0;
        const relevantPendingApprovalCount=rounds.reduce((sum,round)=>sum+round.approvalRequired,0);
        const reworkOutcome:ReworkDiscoveryOutcome|undefined=reworkContext
            ? meaningfulNewCoverage ? "meaningful_new_coverage"
                : relevantPendingApprovalCount>0 ? "pending_relevant_candidate_approval"
                : "discovery_exhausted_no_effective_coverage"
            : undefined;
        const result={runId,stopReason,verificationRunId:verification?.runId ?? null,gate:verification?.gate ?? null,rounds,usage,localReview,prioritySourcePreparation,
            verificationSnapshotCurrent,genericResearchGatePassed:verificationSnapshotCurrent&&(verification?.gate.enoughEvidenceForScript ?? false),reworkDiscoveryPerformed:!!reworkContext,
            relevantPendingApprovalCount,newFetchedSourceCount:prioritySourcePreparation.fetched+rounds.reduce((n,r)=>n+r.fetched,0),newFindingCount:currentRunFindingCount+prioritySourcePreparation.extracted+persistedReworkFindingCount,
            persistedReworkFindingCount,
            meaningfulNewCoverage,reworkOutcome};
        for(const pending of selected)db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,reason) VALUES(?,?,?,'not_fetched',?)")
            .run(randomUUID(),runId,pending.id,stopReason);
        db.prepare("UPDATE research_discovery_runs SET status='completed',result_json=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(JSON.stringify(result),runId);
        appendResearchEvent(db,jobId,"research_discovery_completed",{runId,stopReason,verificationRunId:result.verificationRunId,
            verificationSnapshotCurrent,gatePassed:result.genericResearchGatePassed,usage});
        return result;
    };
    const run=()=>researchBudget.run(usage,async()=>{
        try {
            active();
            const verify=deps.verify ?? ((db:Database.Database,id:string)=>verifyJobResearch(db,id,{semanticCache,...(deps.signal ? {signal:deps.signal}: {})}));
            if(approvedPolicySeeds.length){
                Object.assign(prioritySourcePreparation,await preparePriorityPolicySources({db,jobId,runId,stageRunId:researchStageRunId,topic:job.topic,
                    seeds:approvedPolicySeeds,config,usage,sourceRegistry,permissionForUrl,fetchSource:deps.fetchSource??
                        ((db,id,url,fetchDependencies)=>fetchResearchSource(db,id,url,fetchDependencies)),extract:deps.extract??
                        ((db,id,sourceId)=>extractClaimsFromSource(db,id,sourceId,undefined,{reuseCompleted:true})),
                    ...(deps.signal?{signal:deps.signal}:{}),...(densoHostRequestGuard?{densoHostRequestGuard}:{})}));
                appendResearchEvent(db,jobId,"research_priority_sources_prepared",{...prioritySourcePreparation});
            }
            if(usage.exhausted&&!canVerifyAfterSourceExtractionBudgetExhaustion(usage))return finish(`${usage.exhausted}_budget_exhausted`);
            if(usage.exhaustedOperation==="source_extraction"&&canVerifyAfterSourceExtractionBudgetExhaustion(usage))
                appendResearchEvent(db,jobId,"research_verification_after_extraction_budget_exhaustion",{
                    runId,stageRunId:researchStageRunId,reason:"source_extraction_budget_exhausted_with_completed_checkpoints",
                    extractionCalls:usage.llmAttemptsByOperation?.source_extraction?.attempts??0,
                    verificationCallsRemaining:Math.max(0,(usage.maxLlmCallsByOperation?.verification_initial??0)-
                        (usage.llmAttemptsByOperation?.verification_initial?.attempts??0)),
                    globalCallsRemaining:Math.max(0,usage.maxLlm-usage.llm),
                });
            // Establish the first current gate only after topic-matched Tier A/B
            // evidence has been fetched and extracted. Prior gate results are
            // never substituted for this current-snapshot verification.
            verification=suppressRedundantReworkCoreGroups(await withResearchBudgetOperation("verification_initial",()=>verify(db,jobId)),reworkContext);
            // A script-recovery run may first extract claims from already-fetched
            // source material. Once that post-validation extraction is genuinely
            // present and the current verifier passes, local evidence has consumed
            // the rework objective; do not issue unnecessary discovery traffic.
            if (verification.gate.enoughEvidenceForScript && reworkContext && persistedReworkFindingCount>0)
                return finish("gate_passed_with_new_local_evidence");
            // Otherwise a rework run consumes its bounded search objective even
            // when the carried-forward evidence alone satisfies the generic gate.
            if (verification.gate.enoughEvidenceForScript && !reworkContext) return finish("gate_passed");
            if (usage.exhausted) return finish(`${usage.exhausted}_budget_exhausted`);
            const reviewExisting=async(onlySourceId?:string,candidateId?:string)=>{
                const locallyReviewedTargets=new Set<string>();
                const sources=db.prepare("SELECT id,content_text,content_sha256 FROM research_sources WHERE job_id=? AND status='fetched' AND content_text IS NOT NULL").all(jobId) as {id:string;content_text:string;content_sha256:string}[];
                const targets=verification!.groups.filter(g=>g.status!=="verified" && verification!.gate.gateBlockers.some(b=>b.endsWith(`:${g.id}`)));
                for(const target of targets){
                    const ranked=sources.filter(s=>(!onlySourceId || s.id===onlySourceId) &&
                        verification!.sourceClassifications.some(c=>c.sourceId===s.id && ["A","B"].includes(c.sourceTier ?? "") && c.confidence>=80) &&
                        (candidateId || topicRelevanceScore(target.canonical,s.content_text)>0))
                        .sort((a,b)=>topicRelevanceScore(target.canonical,b.content_text)-topicRelevanceScore(target.canonical,a.content_text)||a.id.localeCompare(b.id));
                    for(const source of ranked){
                        active();
                        if(localReview.targetedReextractions>=config.max_targeted_extractions || usage.exhausted || (verification!.gate.enoughEvidenceForScript && !reworkContext))return;
                        if(db.prepare("SELECT 1 FROM research_targeted_extractions WHERE research_run_id=? AND target_group_id=? AND source_id=? AND source_sha256=?").get(runId,target.id,source.id,source.content_sha256)){
                            if(candidateId)db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,'local_review_reused',?,'already_targeted_in_current_cycle_no_network_fetch')").run(randomUUID(),runId,candidateId,source.id);
                            continue;
                        }
                        localReview.existingSourcesReviewed++;localReview.targetedReextractions++;
                        try{
                            const result=await withResearchBudgetOperation("targeted_extraction",()=> (deps.targetedExtract ?? extractBlockerEvidence)(db,jobId,source.id,{
                                researchRunId:runId,verificationRunId:verification!.runId,groupId:target.id,target:target.canonical,topic:job.topic,
                                purpose:target.factors.numericalRequired ? "scope_clarification" : "falsification",
                                trigger:candidateId ? "duplicate_candidate" : "existing_source",maxChunks:config.max_targeted_chunks}),source.id);
                            localReview.evidenceFound+=result.observations;
                            if(result.observations)locallyReviewedTargets.add(target.id);
                            for(const row of db.prepare("SELECT COALESCE(detail_kind,kind) AS relation,COUNT(*) AS count FROM research_targeted_evidence WHERE extraction_id=? GROUP BY COALESCE(detail_kind,kind)").all(result.extractionId) as {relation:string;count:number}[])
                                localReview.targetedEvidenceCounts[row.relation]=(localReview.targetedEvidenceCounts[row.relation] ?? 0)+row.count;
                            if(candidateId)db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,'locally_reviewed',?,'trusted_duplicate_targeted_stored_content')").run(randomUUID(),runId,candidateId,source.id);
                            if(result.observations && !usage.exhausted){
                                // The bounded local-review batch is verified once below,
                                // avoiding repeated semantic regrouping between excerpts.
                                const sourceAuthority=verification!.sourceClassifications.find(classification=>classification.sourceId===source.id);
                                if(sourceAuthority){const stored=(db.prepare("SELECT source_tier FROM research_sources WHERE id=?").get(source.id) as {source_tier:string|null}|undefined)?.source_tier ?? "null";localReview.targetedSourceAuthorities.push(`${source.id}:stored_tier=${stored},effective_tier=${sourceAuthority.sourceTier ?? "null"},authority_source=${sourceAuthority.reasoning.includes("registry") ? "registry" : "classification"}`);}
                                for(const row of db.prepare("SELECT COALESCE(detail_kind,kind) AS relation,COUNT(*) AS count FROM research_targeted_evidence WHERE extraction_id=? GROUP BY COALESCE(detail_kind,kind)").all(result.extractionId) as {relation:string;count:number}[]){
                                    if(sourceAuthority && ["A","B"].includes(sourceAuthority.sourceTier ?? "") && sourceAuthority.confidence>=80)localReview.targetedEligibleEvidenceCounts[row.relation]=(localReview.targetedEligibleEvidenceCounts[row.relation] ?? 0)+row.count;
                                }
                            }
                        }catch(error){
                            appendResearchEvent(db,jobId,"research_blocker_local_review_failed",{runId,sourceId:source.id,groupId:target.id,reason:usage.exhausted ? "llm_budget_exhausted" : "local_review_failed"});
                            if(usage.exhausted)return;
                        }
                    }
                }
                if(localReview.targetedReextractions && locallyReviewedTargets.size && !usage.exhausted){
                    const before=verification!.gate.gateBlockers.length;
                    verification=suppressRedundantReworkCoreGroups(await withResearchBudgetOperation("verification_after_local_review",()=>verify(db,jobId)),reworkContext);
                    localReview.blockersResolvedLocally+=Math.max(0,before-verification.gate.gateBlockers.length);
                    for(const targetId of locallyReviewedTargets){
                        const resolved=verification.groups.find(group=>group.id===targetId)?.resolution;
                        if(resolved){localReview.resolutionsCreated++;localReview.targetedEvidenceRelations.push(resolved.review?.relation ?? resolved.resolution);}
                    }
                }
            };
            await reviewExisting();
            if(verification.gate.enoughEvidenceForScript && !reworkContext)return finish("gate_passed");
            if(usage.exhausted)return finish(`${usage.exhausted}_budget_exhausted`);
            localReview.externalDiscoveryRequired=true;
            const provider=deps.provider ?? configuredDiscoveryProvider(config);
            const fetchedCount=()=> (db.prepare("SELECT COUNT(*) AS n FROM research_sources WHERE job_id=? AND status='fetched'").get(jobId) as {n:number}).n;
            const seen=new Map<string,string>();
            // Only a successfully fetched source establishes source-level
            // coverage. Failed fetch rows are historical attempts and must be
            // eligible for reconsideration in a later append-only run.
            for(const row of db.prepare("SELECT id,url,canonical_url FROM research_sources WHERE job_id=? AND status='fetched'").all(jobId) as {id:string;url:string;canonical_url:string|null}[])
                for(const url of [row.url,row.canonical_url]) { const key=url && normalizeDiscoveryUrl(url);if(key)seen.set(key,row.id); }
            // Historical candidate rows and fetch-attempt actions are not
            // source coverage. They remain immutable, while a later run may
            // reevaluate the URL under current policy and retry the fetch.
            const relevantApprovalCandidates=new Set<string>();
            let anyRelevantCandidate=false;
            let anyFetchCompleted=false;
            let anySecurityRejected=false;
            let anyEligibleCandidate=false;
            for(let round=1;round<=config.max_rounds;round++) {
                active();
                if(fetchedCount()>=config.max_total_sources) return finish("source_budget_exhausted");
                if(usage.network>=usage.maxNetwork) return finish("network_budget_exhausted");
                const domains=(db.prepare("SELECT DISTINCT domain FROM research_sources WHERE job_id=? AND status='fetched'").all(jobId) as {domain:string|null}[]).flatMap(r=>r.domain?[r.domain]:[]);
                const queries=planResearchQueries(job.topic,verification,domains,round,config.max_queries_per_round,reworkContext);
                const unresolvedCore=verification.groups.filter(g=>verification!.gate.coreGroupIds.includes(g.id) && g.status!=="verified");
                const originalEvidenceOnly=unresolvedCore.length>0 && unresolvedCore.every(g=>g.factors.numericalRequired && !g.factors.numericalPassed);
                const stats:DiscoveryRound={round,queries:queries.length,candidates:0,duplicates:0,allowed:0,approvalRequired:0,fetched:0,claims:0,irrelevant:0,
                    verificationRunId:verification.runId,gatePassed:false,blockers:verification.gate.gateBlockers,
                    planningVerificationRunId:verification.runId,initialBlockers:verification.gate.gateBlockers,
                    verifiedGroupIds:verification.groups.filter(g=>g.status==="verified").map(g=>g.id).sort(),existingDomains:domains};
                const fingerprints=new Set<string>();
                let providerFailures=0;
                if(round===1) {
                    for(const seed of reviewedSeeds) {
                        active();
                        const queryId=randomUUID();
                        const seedQuery={query:job.topic,retrievalQuery:job.topic,query_kind:"exact_topic" as const,purpose:"reviewed_canonical_source",target_claim_group_id:null,preferred_source_tiers:["A","B"] as ("A"|"B")[],freshness_requirement:"evergreen" as const};
                        db.prepare(`INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,target_claim_group_id,preferred_source_tiers,freshness_requirement)
                            VALUES(?,?,?,?,?,?,?,?,?,?)`).run(queryId,runId,jobId,round,seedQuery.retrievalQuery,seedQuery.query_kind,seedQuery.purpose,null,JSON.stringify(seedQuery.preferred_source_tiers),seedQuery.freshness_requirement);
                        const result:DiscoveryResult={url:seed.url,title:`${job.topic} reviewed canonical source`,snippet:"Reviewed canonical source; normal relevance and security checks apply.",rank:1,provider:"reviewed_seed",discovered_at:new Date().toISOString()};
                        const id=randomUUID();stats.candidates++;
                        const ranked=rankDiscoveryCandidate(result,seedQuery,job.topic,domains,false,previewPermissionForUrl);
                        const relevance=discoveryResultRelevance(result,seedQuery,job.topic);
                        const duplicate=ranked.normalized_url ? seen.get(ranked.normalized_url) : undefined;
                        const status=duplicate ? "duplicate" : relevance.relevant ? ranked.discovery_status : "blocked_by_policy";
                        if(duplicate)stats.duplicates++; else if(!relevance.relevant)stats.irrelevant++; else if(status==="allowed")stats.allowed++; else if(status==="approval_required")stats.approvalRequired++;
                        if(ranked.normalized_url && !duplicate)seen.set(ranked.normalized_url,id);
                        db.prepare(`INSERT INTO research_discovery_candidates(id,research_run_id,query_id,url,normalized_url,domain,title,snippet,provider,provider_rank,discovered_at,
                            discovery_status,duplicate_of,authority_hint,score,reason,factors_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                            .run(id,runId,queryId,seed.url,ranked.normalized_url,ranked.domain,result.title,result.snippet,result.provider,result.rank,result.discovered_at,status,duplicate ?? null,ranked.authority_hint,ranked.score,
                                duplicate ? "already_seen_url" : relevance.reason,JSON.stringify(discoveryCandidateDiagnosticFactors(ranked.factors,relevance.score,{reviewedSeedId:seed.id,reviewedSeedReason:seed.reason})));
                        if(status==="allowed" && ranked.normalized_url && !duplicate) selected.push({id,url:seed.url,score:ranked.score,owner:ranked.owner,authorityHint:ranked.authority_hint});
                        if(status!=="allowed" || duplicate) db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,reason) VALUES(?,?,?,'not_selected',?)")
                            .run(randomUUID(),runId,id,duplicate ? "already_fetched_canonical_url" : status);
                    }
                    for(const seed of approvedPolicySeeds){
                        active();
                        const normalized=normalizeDiscoveryUrl(seed.url);
                        if(!normalized)continue;
                        const duplicate=seen.get(normalized);
                        if(duplicate){
                            const queryId=randomUUID();
                            db.prepare(`INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,target_claim_group_id,preferred_source_tiers,freshness_requirement)
                                VALUES(?,?,?,?,?,?,?,?,?,?)`).run(queryId,runId,jobId,round,seed.url,"primary_source",`Approved source rule ${seed.ruleId}`,null,JSON.stringify([seed.tier]),"evergreen");
                            const candidateId=randomUUID();
                            db.prepare(`INSERT INTO research_discovery_candidates(id,research_run_id,query_id,url,normalized_url,domain,title,snippet,provider,provider_rank,discovered_at,
                                discovery_status,duplicate_of,authority_hint,score,reason,factors_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                                .run(candidateId,runId,queryId,seed.url,normalized,new URL(normalized).hostname,seed.publisher,`Active source policy rule ${seed.ruleId}`,"approved_policy_rule",0,new Date().toISOString(),"duplicate",duplicate,seed.tier,1000,"already_fetched_canonical_url",JSON.stringify({approvedPolicyRuleId:seed.ruleId,authorityTier:seed.tier}));
                            db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,'duplicate',?,?)")
                                .run(randomUUID(),runId,candidateId,duplicate,"approved_policy_source_already_fetched");
                            continue;
                        }
                        const permission=permissionForUrl(seed.url);
                        if(permission.status!=="allowed")continue;
                        const queryId=randomUUID();
                        db.prepare(`INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,target_claim_group_id,preferred_source_tiers,freshness_requirement)
                            VALUES(?,?,?,?,?,?,?,?,?,?)`).run(queryId,runId,jobId,round,seed.url,"primary_source",`Approved source policy rule ${seed.ruleId}`,null,JSON.stringify([seed.tier]),"evergreen");
                        const candidateId=randomUUID();
                        db.prepare(`INSERT INTO research_discovery_candidates(id,research_run_id,query_id,url,normalized_url,domain,title,snippet,provider,provider_rank,discovered_at,
                            discovery_status,duplicate_of,authority_hint,score,reason,factors_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                            .run(candidateId,runId,queryId,seed.url,normalized,new URL(normalized).hostname,seed.publisher,`Active source policy rule ${seed.ruleId}`,"approved_policy_rule",0,new Date().toISOString(),"allowed",null,seed.tier,1000,"active_topic_scoped_authority_rule",JSON.stringify({approvedPolicyRuleId:seed.ruleId,authorityTier:seed.tier,sourceType:seed.sourceType}));
                        stats.candidates++;stats.allowed++;
                        selected.push({id:candidateId,url:seed.url,score:1000,owner:seed.publisher,authorityHint:seed.tier});
                    }
                }
                for(const query of queries) {
                    active();if(usage.exhausted || (verification.gate.enoughEvidenceForScript && !reworkContext))break;
                    const queryId=randomUUID();
                    db.prepare(`INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,target_claim_group_id,preferred_source_tiers,freshness_requirement)
                        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(queryId,runId,jobId,round,query.retrievalQuery,query.query_kind,query.purpose,query.target_claim_group_id,JSON.stringify(query.preferred_source_tiers),query.freshness_requirement);
                    appendResearchEvent(db,jobId,"research_discovery_query_started",{runId,queryId,provider:provider.name,round});
                    const signal=deps.signal ? AbortSignal.any([deps.signal,AbortSignal.timeout(config.provider_timeout_ms)]) : AbortSignal.timeout(config.provider_timeout_ms);
                    let results;
                    try {
                        spendResearchBudget("network");
                        results=z.array(DiscoveryResultSchema).max(config.max_results_per_query).parse(await abortable(provider.search(query.retrievalQuery,{limit:config.max_results_per_query,signal}),signal));
                    } catch (error) {
                        providerFailures++;
                        if(error instanceof DiscoveryProviderError)stats.providerError=error.message;
                        appendResearchEvent(db,jobId,"research_discovery_query_failed",{runId,queryId,reason:usage.exhausted ? "network_budget_exhausted" :
                            error instanceof DiscoveryProviderError ? error.code : "provider_error_or_invalid_response"});
                        continue;
                    }
                    for(const result of results) {
                        const id=randomUUID();stats.candidates++;
                        const fingerprint=`${result.title} ${result.snippet ?? ""}`.toLowerCase().replace(/\s+/g," ").trim();
                        // First-pass discovery preserves its established candidate
                        // behavior. Rework runs use the stricter objective gate so
                        // unrelated hits cannot become approval work.
                        const relevance=discoveryResultRelevance(result,query,job.topic);
                        // Unrelated search metadata cannot consume exact-URL or host admission budget.
                        const ranked=rankDiscoveryCandidate(result,query,job.topic,domains,fingerprint.length>20 && fingerprints.has(fingerprint),
                            url=>relevance.relevant?previewPermissionForUrl(url):researchUrlPermission(url));
                        fingerprints.add(fingerprint);
                        const duplicate=ranked.normalized_url ? seen.get(ranked.normalized_url) : undefined;
                        const status=duplicate ? "duplicate" : relevance.relevant ? ranked.discovery_status : "blocked_by_policy";
                        if(!duplicate && relevance.relevant)anyRelevantCandidate=true;
                        if(duplicate)stats.duplicates++;
                        else if(!relevance.relevant)stats.irrelevant++;
                        else if(status==="allowed"){stats.allowed++;anyEligibleCandidate=true;}
                        else if(status==="approval_required"){stats.approvalRequired++;relevantApprovalCandidates.add(id);}
                        else if(status==="blocked_by_policy")anySecurityRejected=true;
                        if(ranked.normalized_url && !duplicate)seen.set(ranked.normalized_url,id);
                        // Invalid/credential URLs are represented without embedded secrets.
                        const safeUrl=ranked.normalized_url ?? "[rejected URL]";
                        db.prepare(`INSERT INTO research_discovery_candidates(id,research_run_id,query_id,url,normalized_url,domain,title,snippet,provider,provider_rank,discovered_at,
                            discovery_status,duplicate_of,authority_hint,score,reason,factors_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                            .run(id,runId,queryId,safeUrl,ranked.normalized_url,ranked.domain,result.title,result.snippet ?? null,provider.name,result.rank,result.discovered_at,
                                status,duplicate ?? null,ranked.authority_hint,ranked.score,duplicate ? "already_seen_url" : relevance.reason,JSON.stringify(discoveryCandidateDiagnosticFactors(ranked.factors,relevance.score)));
                        if (!duplicate && !relevance.relevant) {
                            db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,reason) VALUES(?,?,?,'not_selected',?)")
                                .run(randomUUID(),runId,id,originalEvidenceOnly?"original_evidence_required":"irrelevant_to_research_objective");
                        }
                        if(duplicate && ranked.score>0){
                            await reviewExisting(duplicate,id);
                            stats.verificationRunId=verification.runId;stats.gatePassed=verification.gate.enoughEvidenceForScript;stats.blockers=verification.gate.gateBlockers;
                            if(stats.gatePassed && !reworkContext)break;
                        }
                        if(status==="allowed" && ranked.normalized_url) {
                            const useful=ranked.score>0 && (!originalEvidenceOnly || ranked.authority_hint==="A" || ranked.authority_hint==="B");
                            if(useful)selected.push({id,url:ranked.normalized_url,score:ranked.score,owner:ranked.owner,authorityHint:ranked.authority_hint});
                            else db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,reason) VALUES(?,?,?,'not_selected',?)")
                                .run(randomUUID(),runId,id,originalEvidenceOnly ? "original_evidence_required" : "low_expected_evidence_value");
                        }
                    }
                }
                const owners=new Set<string>();
                const action=(id:string,outcome:string,sourceId:string|null,reason:string)=>db.prepare(`INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,?,?,?)`)
                    .run(randomUUID(),runId,id,outcome,sourceId,reason);
                let attempts=0;
                while((!verification.gate.enoughEvidenceForScript || !!reworkContext) && selected.length && attempts<config.max_sources_per_round && fetchedCount()<config.max_total_sources && !usage.exhausted) {
                    active();
                    selected.sort((a,b)=>compareSelectedResearchCandidates(a,b,owners));
                    const candidate=selected.shift()!;
                    const remainingCore=verification.groups.filter(g=>verification!.gate.coreGroupIds.includes(g.id) && g.status!=="verified");
                    if(remainingCore.length && remainingCore.every(g=>g.factors.numericalRequired && !g.factors.numericalPassed) &&
                        candidate.authorityHint!=="A" && candidate.authorityHint!=="B") {
                        action(candidate.id,"not_selected",null,"original_evidence_required");continue;
                    }
                    const alreadyFetched=(url:string)=> (db.prepare("SELECT url,canonical_url FROM research_sources WHERE job_id=? AND status='fetched'").all(jobId) as {url:string;canonical_url:string|null}[])
                        .some(s=>[s.url,s.canonical_url].some(u=>u && normalizeDiscoveryUrl(u)===normalizeDiscoveryUrl(url)));
                    if(alreadyFetched(candidate.url)){action(candidate.id,"duplicate",null,"already_fetched_canonical_url");continue;}
                    if (researchStageRunId) {
                        const history=researchFetchHistory(db,jobId,researchStageRunId,candidate.url);
                        if (history.disposition === "terminal_for_stage" || history.disposition === "backoff") {
                            action(candidate.id,"not_selected",null,history.reason);continue;
                        }
                    }
                    if(usage.network>=usage.maxNetwork){usage.exhausted="network";break;}
                    // Reserve bounded source admission only after ranking,
                    // deduplication, history checks and request-budget checks.
                    const permission=permissionForUrl(candidate.url);
                    if(permission.status!=="allowed") {action(candidate.id,permission.status,null,permission.reason);continue;}
                    action(candidate.id,"fetch_attempt",null,"ranked_permitted_candidate");attempts++;
                    let source;
                    try {
                        const fetchDependencies:ResearchFetchDependencies={...(deps.signal ? {signal:deps.signal}: {}), permission:permissionForUrl,
                            ...(permission.reason==="approved_bounded_unclassified_source_discovery"?{enforceRobots:true}:{}),
                            beforeRequest:url=>{if(alreadyFetched(url.href))throw new ResearchFetchError("Source canonical URL already fetched for this job");},
                            ...(densoHostRequestGuard ? {densoHostRequestGuard}: {}),
                        };
                        source=await (deps.fetchSource ?? ((db,id,url,fetchDeps)=>fetchResearchSource(db,id,url,fetchDeps)))(db,jobId,candidate.url,fetchDependencies);
                        stats.fetched++;anyFetchCompleted=true;owners.add(candidate.owner ?? "");
                        action(candidate.id,"fetched",source.id,"safe_fetch_completed");
                    } catch(error) {
                        const rejected=db.prepare("SELECT id FROM research_sources WHERE job_id=? AND url=? AND status='rejected'").get(jobId,candidate.url) as {id:string}|undefined;
                        const hostBudgetDenied=error instanceof Error && error.message.includes("source_host_request_budget_exhausted");
                        action(candidate.id,rejected ? "blocked_by_policy" : "fetch_failed",rejected?.id ?? null,
                            hostBudgetDenied ? "source_host_request_budget_exhausted" : usage.exhausted ? "network_budget_exhausted" : rejected ? "ssrf_or_redirect_policy_rejected" : "fetch_failed");continue;
                    }
                    const fetchedSource=db.prepare(`SELECT id,job_id,url,canonical_url,title,publisher,publication_date,content_text,content_sha256,fetched_at,metadata_json
                        FROM research_sources WHERE id=? AND job_id=? AND status='fetched'`).get(source.id,jobId) as VerificationSource|undefined;
                    if(fetchedSource){
                        const authority=resolveEffectiveSourceAuthority(fetchedSource,job.topic,sourceRegistry);
                        if(!sourceEligibleForClaimExtraction(authority)){
                            action(candidate.id,"fetched_unclassified",source.id,"unclassified_fetch_only_not_used_for_claim_extraction");
                            continue;
                        }
                    }
                    try {
                        const extraction=await withResearchBudgetOperation("source_extraction",()=> (deps.extract ??
                            ((db,id,sourceId)=>extractClaimsFromSource(db,id,sourceId,undefined,{reuseCompleted:true})))(db,jobId,source.id),source.id);
                        stats.claims+=extraction.claims.length;action(candidate.id,"extracted",source.id,"extraction_completed");
                    }catch{action(candidate.id,"extraction_failed",source.id,usage.exhausted ? "llm_budget_exhausted" : "extraction_rejected");}
                    active();
                    if(usage.exhausted)break;
                    // Every post-fetch verification is still part of the
                    // same exact rework lineage. Keep the effective gate
                    // view consistent with the initial and local-review
                    // paths so a redundant current group cannot reappear as
                    // a blocker after a seeded/search fetch.
                    verification=suppressRedundantReworkCoreGroups(await withResearchBudgetOperation("verification_after_source_extraction",()=>verify(db,jobId)),reworkContext);
                    stats.verificationRunId=verification.runId;stats.gatePassed=verification.gate.enoughEvidenceForScript;stats.blockers=verification.gate.gateBlockers;
                    if(stats.gatePassed && !reworkContext)break;
                }
                rounds.push(stats);
                db.prepare("INSERT INTO research_discovery_rounds(research_run_id,round,verification_run_id,result_json) VALUES(?,?,?,?)")
                    .run(runId,round,stats.verificationRunId,JSON.stringify(stats));
                appendResearchEvent(db,jobId,"research_discovery_round_completed",{runId,...stats});deps.progress?.(stats);
                if(stats.gatePassed && !reworkContext)return finish("gate_passed");
                if(usage.exhausted)return finish(`${usage.exhausted}_budget_exhausted`);
                if(fetchedCount()>=config.max_total_sources)return finish("source_budget_exhausted");
                // Search-result authorization holds are candidate-local. Continue
                // through the configured bounded rounds so one restricted host
                // cannot prevent evaluation of other eligible sources.
                if(stats.fetched===0 && round<config.max_rounds && (stats.approvalRequired>0 || stats.candidates>0))continue;
                if(stats.fetched===0 && !reworkContext && stats.candidates===0 && providerFailures>0)return finish("provider_unavailable");
                if(stats.fetched===0 && round===config.max_rounds){
                    if(anyFetchCompleted)return finish("insufficient_verified_evidence");
                    if(relevantApprovalCandidates.size && !anyEligibleCandidate)return finish("approval_required");
                    if(anySecurityRejected && !anyEligibleCandidate)return finish("no_eligible_sources");
                    if(anyRelevantCandidate && !anyEligibleCandidate)return finish("no_eligible_sources");
                    return finish(stats.candidates===0 ? (providerFailures>0 ? "provider_unavailable" : "no_results") : "no_eligible_sources");
                }
                if(stats.fetched===0 && round<config.max_rounds)continue;
            }
            if(anyFetchCompleted && verification && !verification.gate.enoughEvidenceForScript)return finish("insufficient_verified_evidence");
            return finish("round_budget_exhausted");
        }catch(error){
            if(usage.exhausted)return finish(`${usage.exhausted}_budget_exhausted`);
            const message=error instanceof DiscoveryProviderError || error instanceof Error && /provider.*(configured|approval)/i.test(error.message) ? error.message : deps.signal?.aborted ? "Research discovery interrupted" : "Research discovery failed; inspect audit records";
            db.prepare("UPDATE research_discovery_runs SET status='failed',result_json=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(JSON.stringify({error:message,usage}),runId);
            throw new Error(message);
        }
    });
    const budgetedRun=deps.stageRunBudgetLedger&&researchStageRunId
        ? ()=>withResearchStageRunBudgetLedger(deps.stageRunBudgetLedger!,researchStageRunId,runId,jobId,run)
        : run;
    return deps.phaseLlm
        ? await withPhaseLlmAttemptLedger(deps.phaseLlm.ledger,deps.phaseLlm.attemptId,budgetedRun)
        : await budgetedRun();
}


