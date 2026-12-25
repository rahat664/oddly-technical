import { applyBlockerResolution, reviewBlockerEvidence, BlockerReviewSchema, type BlockerReviewer, type BlockerResolution, type TargetedEvidence } from "./research-blocker-resolution.js";
import { loadAuthorityRegistry, type AuthorityRegistry } from "./source-authority-registry.js";
import { extendAuthorityRegistryWithAutonomousRules, getActiveAutonomousResearchSourcePolicy } from "./autonomous-research-source-policy.js";
import { failVerificationRun, recoverStaleVerifications } from "../db/research-verification-v9.js";
import { plausibleVerificationPair, verificationRepresentatives, abortable, scientificMechanismDimensionsDiffer } from "./verification-work.js";
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { loadVerificationRuntimePolicy, loadResearchSecurityPolicy, loadResearchVerificationPolicy } from "./research-policy.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { matchesSourceEvidence, normalizeSourceAttestedFootnoteMarkers, type EvidenceFootnoteNormalization } from "./research-claim.js";
import { SOURCE_CLASSIFICATION_RULES_VERSION, resolveEffectiveSourceAuthority, classifyResearchClaim, sourceIsFresh, type SourceClassification, type VerificationSource, type VerificationClaim } from "./research-classification.js";
import { assessResearchEvidence, compareResearchClaims, deterministicClaimRelation, contradictionCandidateReason, normalizeClaimText, claimNumbers,
    EvidenceAssessmentSchema, ClaimRelationSchema, RESEARCH_VERIFICATION_PROMPT_VERSION,
    type EvidenceAssessor, type ClaimComparator, type ClaimRelation } from "./research-semantics.js";
import { buildSourceIndependence, evaluateClaimGroup, buildResearchGate, VERIFICATION_RULES_VERSION, type AssessedClaim } from "./research-verification-rules.js";
import { aggregateTargetedRelations, getTargetedEvidenceRelation } from "./research-targeted-semantics.js";
import { RESEARCH_CORE_SCOPE_DECISION_VERSION, RESEARCH_CORE_SCOPE_PROMPT_VERSION, hasAircraftWindowSecondaryDetail, selectResearchCoreScope } from "./research-core-scope.js";

const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
export function humanRejectedClaimIds(db:Database.Database,jobId:string):string[]{
    const excluded=new Set<string>();
    const reviews=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated' ORDER BY id").all(jobId) as {payload_json:string}[];
    for(const event of reviews){
        try{
            const p=JSON.parse(event.payload_json);
            if(p.decision!=="reject_ambiguous"||typeof p.reviewerId!=="string"||!p.reviewerId.trim()||
                typeof p.groupId!=="string"||typeof p.verificationRunId!=="string"||!Array.isArray(p.originalClaimIds))continue;
            const priorMembers=(db.prepare("SELECT claim_id FROM research_claim_group_members WHERE run_id=? AND group_id=? ORDER BY claim_id")
                .all(p.verificationRunId,p.groupId) as {claim_id:string}[]).map(row=>row.claim_id).sort();
            const recorded:string[]=[...new Set<string>(p.originalClaimIds.filter((id:unknown):id is string=>typeof id==="string"))].sort();
            const priorRun=db.prepare("SELECT 1 FROM research_verification_runs WHERE id=? AND job_id=? AND status='completed'").get(p.verificationRunId,jobId);
            if(priorRun&&priorMembers.length&&priorMembers.join("\0")===recorded.join("\0")){
                for(const id of recorded)excluded.add(id);
                // A rejected extraction must not re-enter a later snapshot under
                // a fresh claim ID with byte-for-byte identical source wording.
                const originals=db.prepare("SELECT source_id,claim_text,evidence_text FROM research_claims WHERE job_id=? AND id IN ("+
                    recorded.map(()=>"?").join(",")+")").all(jobId,...recorded) as Array<{source_id:string;claim_text:string;evidence_text:string}>;
                for(const original of originals){
                    const repeated=db.prepare("SELECT id FROM research_claims WHERE job_id=? AND source_id=? AND claim_text=? AND evidence_text=?")
                        .all(jobId,original.source_id,original.claim_text,original.evidence_text) as {id:string}[];
                    for(const row of repeated)excluded.add(row.id);
                }
            }
        }catch{/* Invalid audit payloads never affect verification eligibility. */}
    }
    return [...excluded].sort();
}
export function verificationClassificationCacheKey(source:VerificationSource, policy:ReturnType<typeof loadResearchVerificationPolicy>,
    rules=VERIFICATION_RULES_VERSION, classificationRules=SOURCE_CLASSIFICATION_RULES_VERSION, topic="", registry:AuthorityRegistry=loadAuthorityRegistry()):string {
    return hash(JSON.stringify({source,policy,rules,classificationRules,topic,registry}));
}
export interface ResearchVerificationWorkEstimate {assessmentCalls:number;targetedAssessmentCalls:number;semanticPairCandidates:number;requiredCallsUpperBound:number;
    maxTotalCalls:number;maxGroupingCalls:number;maxContradictionCalls:number;fitsGlobalCeiling:boolean}
/** A deterministic upper-bound estimate, recorded before model assessment starts. */
export function estimateResearchVerificationWorkload(input:{claims:VerificationClaim[];sources:VerificationSource[];topic:string;
    targetedEvidence?:TargetedEvidence[];maxTotalCalls:number;maxGroupingCalls:number;maxContradictionCalls:number}):ResearchVerificationWorkEstimate {
    const sourceById=new Map(input.sources.map(source=>[source.id,source]));
    const representatives=verificationRepresentatives(input.claims);
    const assessmentKeys=new Set<string>();
    input.claims.forEach(claim=>{
        const source=sourceById.get(claim.source_id);
        if(!source||claim.evidence_verified!==1||claim.source_sha256!==source.content_sha256||hash(source.content_text)!==source.content_sha256||
            !matchesSourceEvidence(source.content_text,claim.evidence_text))return;
        const evidence=normalizeSourceAttestedFootnoteMarkers(source.content_text,claim.evidence_text).text;
        if(normalizeClaimText(claim.claim_text)===normalizeClaimText(evidence))return;
        assessmentKeys.add(JSON.stringify([claim.claim_text,evidence,source.content_sha256]));
    });
    const targetedAssessmentKeys=new Set<string>();
    for(const evidence of input.targetedEvidence??[]){
        const source=sourceById.get(evidence.source_id);
        const matchedClaim=input.claims.find(claim=>normalizeClaimText(claim.claim_text)===normalizeClaimText(evidence.target_claim_text));
        if(!matchedClaim||!source||getTargetedEvidenceRelation(evidence)!=="direct_support"||source.content_sha256!==evidence.source_sha256||
            hash(source.content_text)!==source.content_sha256||!Number.isInteger(evidence.evidence_start)||!Number.isInteger(evidence.evidence_end)||
            evidence.evidence_start<0||evidence.evidence_end<=evidence.evidence_start||
            source.content_text.slice(evidence.evidence_start,evidence.evidence_end)!==evidence.evidence_text||
            !matchesSourceEvidence(source.content_text,evidence.evidence_text))continue;
        const normalized=normalizeSourceAttestedFootnoteMarkers(source.content_text,evidence.evidence_text).text;
        targetedAssessmentKeys.add(JSON.stringify([evidence.target_claim_text,normalized,true,source.content_sha256,RESEARCH_VERIFICATION_PROMPT_VERSION,
            loadResearchVerificationPolicy(),VERIFICATION_RULES_VERSION,evidence.source_id,source.url,source.canonical_url,source.publisher,
            source.publication_date,source.fetched_at,"targeted",evidence.id]));
    }
    const unique=representatives.map((representative,index)=>representative===index?index:-1).filter(index=>index>=0);
    let semanticPairCandidates=0;
    for(let i=0;i<unique.length;i++)for(let j=i+1;j<unique.length;j++){
        const first=input.claims[unique[i]!]!,second=input.claims[unique[j]!]!;
        if(plausibleVerificationPair(first.claim_text,second.claim_text,input.topic)&&!deterministicClaimRelation(first.claim_text,second.claim_text))semanticPairCandidates++;
    }
    const targetedAssessmentCalls=targetedAssessmentKeys.size;
    const assessmentCalls=assessmentKeys.size+targetedAssessmentCalls;
    // Each unordered pair is compared at most once across grouping and
    // contradiction passes; the separate phase ceilings still apply.
    const pairCapacity=input.maxGroupingCalls+input.maxContradictionCalls;
    const requiredCallsUpperBound=assessmentCalls+Math.min(semanticPairCandidates,pairCapacity);
    return {assessmentCalls,targetedAssessmentCalls,semanticPairCandidates,requiredCallsUpperBound,maxTotalCalls:input.maxTotalCalls,
        maxGroupingCalls:input.maxGroupingCalls,maxContradictionCalls:input.maxContradictionCalls,
        fitsGlobalCeiling:requiredCallsUpperBound<=input.maxTotalCalls};
}
function inputs(db:Database.Database,jobId:string) {
    const sources=db.prepare(`SELECT id,job_id,url,canonical_url,title,publisher,publication_date,content_text,
        content_sha256,fetched_at,metadata_json FROM research_sources WHERE job_id=? AND status='fetched'
        AND content_text IS NOT NULL AND content_sha256 IS NOT NULL ORDER BY id`).all(jobId) as VerificationSource[];
    const allClaims=db.prepare(`SELECT c.id,c.job_id,c.source_id,c.extraction_id,c.claim_text,c.evidence_text,c.importance,
        c.evidence_verified,e.source_sha256 FROM research_claims c JOIN research_claim_extractions e ON e.id=c.extraction_id
        JOIN research_sources s ON s.id=c.source_id WHERE c.job_id=? AND e.status='completed' AND s.status='fetched'
        AND NOT EXISTS(SELECT 1 FROM research_targeted_extractions t WHERE t.extraction_id=e.id)
        AND e.id=(SELECT latest.id FROM research_claim_extractions latest WHERE latest.source_id=s.id AND latest.job_id=c.job_id
            AND latest.status='completed' AND NOT EXISTS(SELECT 1 FROM research_targeted_extractions t WHERE t.extraction_id=latest.id) ORDER BY latest.rowid DESC LIMIT 1) ORDER BY c.id`)
        .all(jobId) as VerificationClaim[];
    const excludedClaimIds=humanRejectedClaimIds(db,jobId);
    const rejected=new Set(excludedClaimIds);
    const scopeByClaim=new Map<string,VerificationClaim["coreScopeAssessment"]>();
    const scopeEvents=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_scope_assessments_recorded' ORDER BY id").all(jobId) as {payload_json:string}[];
    for(const row of scopeEvents){try{
        const payload=JSON.parse(row.payload_json);
        if(payload.decisionVersion!==RESEARCH_CORE_SCOPE_DECISION_VERSION||payload.promptVersion!==RESEARCH_CORE_SCOPE_PROMPT_VERSION||
            typeof payload.extractionId!=="string"||typeof payload.sourceId!=="string"||
            typeof payload.sourceSha256!=="string"||!Array.isArray(payload.assessments))continue;
        for(const item of payload.assessments){
            if(!item||typeof item!=="object"||!allClaims.some(claim=>claim.id===item.claimId&&claim.extraction_id===payload.extractionId&&
                claim.source_id===payload.sourceId&&claim.source_sha256===payload.sourceSha256)||
                !["core","supporting_detail"].includes(item.decision)||!Number.isInteger(item.confidence)||item.confidence<80||item.confidence>100||
                typeof item.claimSha256!=="string"||typeof item.evidenceSha256!=="string")continue;
            const claim=allClaims.find(candidate=>candidate.id===item.claimId)!;
            if(hash(claim.claim_text)!==item.claimSha256||hash(claim.evidence_text)!==item.evidenceSha256)continue;
            scopeByClaim.set(claim.id,{decision:item.decision,confidence:item.confidence,decisionVersion:payload.decisionVersion});
        }
    }catch{/* Invalid or stale scope events never relax core requirements. */}}
    const claims=allClaims.filter(claim=>!rejected.has(claim.id)).map(claim=>{
        const scope=scopeByClaim.get(claim.id);return {...claim,...(scope?{coreScopeAssessment:scope}:{})};
    });
    const targetedEvidence=db.prepare(`SELECT o.*,t.target_claim_text,t.source_id,t.source_sha256,
        t.target_group_id,t.target_verification_run_id FROM research_targeted_evidence o
        JOIN research_targeted_extractions t ON t.extraction_id=o.extraction_id
        JOIN research_claim_extractions e ON e.id=t.extraction_id AND e.source_id=t.source_id AND e.source_sha256=t.source_sha256
        JOIN research_sources s ON s.id=t.source_id AND s.job_id=e.job_id
        JOIN research_verification_runs tv ON tv.id=t.target_verification_run_id AND tv.job_id=e.job_id AND tv.status='completed'
        JOIN research_claim_group_verifications tgv ON tgv.run_id=tv.id AND tgv.group_id=t.target_group_id AND tgv.job_id=e.job_id
        WHERE e.job_id=? AND e.status='completed' AND s.status='fetched' AND s.content_sha256=t.source_sha256
        AND t.target_group_id IS NOT NULL AND t.target_claim_text IS NOT NULL ORDER BY o.rowid`).all(jobId) as TargetedEvidence[];
    return {sources,claims,targetedEvidence,excludedClaimIds};
}
function verificationSnapshot(db:Database.Database,jobId:string,asOf:Date){
    const job=getJobById(db,jobId);if(!job)throw new Error("verification_job_missing");
    const policy=loadResearchVerificationPolicy();
    const model=loadLlmRuntimeConfig();
    const activeSourcePolicy=getActiveAutonomousResearchSourcePolicy(db);
    const baseRegistry=loadAuthorityRegistry();
    const registry=activeSourcePolicy?extendAuthorityRegistryWithAutonomousRules(baseRegistry,activeSourcePolicy.rules):baseRegistry;
    return {...inputs(db,jobId),binding:{topic:job.topic,asOfDate:asOf.toISOString().slice(0,10),policy,rulesVersion:VERIFICATION_RULES_VERSION,
        promptVersion:RESEARCH_VERIFICATION_PROMPT_VERSION,classificationRulesVersion:SOURCE_CLASSIFICATION_RULES_VERSION,
        coreScopeDecisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION,coreScopePromptVersion:RESEARCH_CORE_SCOPE_PROMPT_VERSION,
        model:{alias:model.modelAlias,path:model.modelPath,contextTokens:model.contextTokens,parallelSlots:model.parallelSlots},registry,
        sourcePolicy:activeSourcePolicy?{policyId:activeSourcePolicy.policyId,policyVersion:activeSourcePolicy.policyVersion,policySha256:activeSourcePolicy.policySha256}:null}};
}
export function isResearchVerificationRunCurrent(db:Database.Database,jobId:string,runId:string,now:Date=new Date()):boolean{
    const row=db.prepare("SELECT status,input_sha256,as_of FROM research_verification_runs WHERE id=? AND job_id=?").get(runId,jobId) as {status:string;input_sha256:string;as_of:string}|undefined;
    if(!row||row.status!=="completed")return false;
    // Compare the exact temporal snapshot used by the run. Freshness policy is
    // evaluated at that recorded instant; currentness here detects changed
    // evidence/rules/bindings rather than making deterministic replay depend on wall time.
    try{return row.input_sha256===hash(JSON.stringify(verificationSnapshot(db,jobId,new Date(row.as_of||now.toISOString()))));}catch{return false;}
}
export interface VerifyResearchDependencies { reviewBlocker?:BlockerReviewer; assess?:EvidenceAssessor; compare?:ClaimComparator; now?:()=>Date; signal?:AbortSignal;
    limits?:Partial<ReturnType<typeof loadVerificationRuntimePolicy>>;semanticCache?:ResearchVerificationSemanticCache }
export interface ResearchVerificationSemanticCache {assessments:Map<string,ReturnType<typeof EvidenceAssessmentSchema.parse>>;relations:Map<string,ClaimRelation>}
export function createResearchVerificationSemanticCache():ResearchVerificationSemanticCache{return{assessments:new Map(),relations:new Map()};}

export async function verifyJobResearch(db:Database.Database,jobId:string,dependencies:VerifyResearchDependencies={}) {
    const totalStart=performance.now();
    const metrics={snapshot_sources:0,snapshot_extractions:0,snapshot_claims:0,claims_after_prededup:0,
        source_classification_calls:0,source_classifications_reused:0,grouping_candidate_pairs:0,grouping_prefilter_skipped_pairs:0,grouping_llm_calls:0,
        contradiction_candidate_pairs:0,contradiction_prefilter_skipped_pairs:0,contradiction_llm_calls:0,semantic_assessment_cache_hits:0,semantic_relation_cache_hits:0,total_llm_calls:0,
        elapsed_ms:{snapshot:0,classification:0,claim_classification:0,grouping:0,contradiction_detection:0,policy_evaluation:0,total_verification:0},
        work_estimate:{assessmentCalls:0,semanticPairCandidates:0,requiredCallsUpperBound:0,maxTotalCalls:0,maxGroupingCalls:0,maxContradictionCalls:0,fitsGlobalCeiling:false} as ResearchVerificationWorkEstimate};
    let phaseStart=performance.now();
    const job=getJobById(db,jobId);
    if (!job || job.status!=="running" || job.current_stage!=="research") throw new Error("Job must be running at research");
    loadResearchSecurityPolicy();
    const policy=loadResearchVerificationPolicy();
    const baseRegistry=loadAuthorityRegistry();
    const activeSourcePolicy=getActiveAutonomousResearchSourcePolicy(db);
    const registry=activeSourcePolicy?extendAuthorityRegistryWithAutonomousRules(baseRegistry,activeSourcePolicy.rules):baseRegistry;
    const configured=loadVerificationRuntimePolicy();
    const modelConfig=loadLlmRuntimeConfig();
    const modelIdentity=hash(JSON.stringify({alias:modelConfig.modelAlias,path:modelConfig.modelPath,contextTokens:modelConfig.contextTokens,parallelSlots:modelConfig.parallelSlots}));
    const limits={...configured};
    for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
        const override=dependencies.limits?.[key];
        if (override!==undefined) {
            if (!Number.isInteger(override)||override<0) throw new Error("Invalid verification limit");
            limits[key]=Math.min(limits[key],override);
        }
    }
    let snapshot!:ReturnType<typeof inputs>, inputHash!:string;
    const asOf=(dependencies.now ?? (()=>new Date()))();
    if (!Number.isFinite(asOf.getTime())) throw new Error("Invalid verification timestamp");
    const runId=randomUUID();
    db.transaction(()=>{
        recoverStaleVerifications(db,jobId,asOf,limits.stale_run_seconds);
        if (db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(jobId))
            throw new Error("verification_already_running");
        snapshot=verificationSnapshot(db,jobId,asOf); inputHash=hash(JSON.stringify(snapshot));
        metrics.work_estimate=estimateResearchVerificationWorkload({claims:snapshot.claims,sources:snapshot.sources,targetedEvidence:snapshot.targetedEvidence,topic:job.topic,
            maxTotalCalls:limits.max_total_llm_calls,maxGroupingCalls:limits.max_grouping_calls,maxContradictionCalls:limits.max_contradiction_calls});
        db.prepare(`INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,
            model,prompt_version,as_of,input_sha256,snapshot_json,started_at) VALUES(?,?,'running',?,?,?,?,?,?,?,?,?)`).run(runId,jobId,policy.version,
                JSON.stringify(policy),VERIFICATION_RULES_VERSION,modelConfig.modelAlias,
                RESEARCH_VERIFICATION_PROMPT_VERSION,asOf.toISOString(),inputHash,
                JSON.stringify({...snapshot,sourceIds:snapshot.sources.map(s=>s.id),extractionIds:[...new Set(snapshot.claims.map(c=>c.extraction_id))],
                    claimIds:snapshot.claims.map(c=>c.id),limits,authorityRegistry:registry,topic:job.topic,workEstimate:metrics.work_estimate}),asOf.toISOString());
        appendResearchEvent(db,jobId,"research_verification_started",{runId,sourceCount:snapshot.sources.length,claimCount:snapshot.claims.length,workEstimate:metrics.work_estimate});
    })();
    const controller=new AbortController();
    const interrupt=()=>{
        metrics.elapsed_ms.total_verification=performance.now()-totalStart;
        try { failVerificationRun(db,runId,"verification_interrupted",metrics); } finally { controller.abort(); }
    };
    process.on("SIGINT",interrupt); process.on("SIGTERM",interrupt);
    dependencies.signal?.addEventListener("abort",interrupt,{once:true});
    if (dependencies.signal?.aborted) interrupt();
    const active=()=>{
        if (controller.signal.aborted || !db.prepare("SELECT 1 FROM research_verification_runs WHERE id=? AND status='running'").get(runId))
            throw new Error("verification_interrupted");
    };
    let incomplete=false;
    const spend=(phase:"assessment"|"grouping"|"contradiction")=>{
        active();
        if (metrics.total_llm_calls>=limits.max_total_llm_calls ||
            (phase==="grouping" && metrics.grouping_llm_calls>=limits.max_grouping_calls) ||
            (phase==="contradiction" && metrics.contradiction_llm_calls>=limits.max_contradiction_calls)) { incomplete=true; return false; }
        metrics.total_llm_calls++;
        if (phase==="grouping") metrics.grouping_llm_calls++;
        if (phase==="contradiction") metrics.contradiction_llm_calls++;
        return true;
    };
    try {
        active();
        metrics.snapshot_sources=snapshot!.sources.length;
        metrics.snapshot_claims=snapshot!.claims.length;
        metrics.snapshot_extractions=new Set(snapshot!.claims.map(c=>c.extraction_id)).size;
        const representatives=verificationRepresentatives(snapshot!.claims);
        metrics.claims_after_prededup=new Set(representatives).size;
        metrics.elapsed_ms.snapshot=performance.now()-phaseStart;
        phaseStart=performance.now();
        const sourceById=new Map(snapshot.sources.map((s)=>[s.id,s]));
        const classes=new Map<string,SourceClassification>();
        const cacheKeys=new Map<string,string>();
        for (const source of snapshot.sources) {
            // Classification is trusted deterministic code (zero LLM calls).
            // Include metadata and complete policy/rules identity, not only the content hash.
            const cacheKey=verificationClassificationCacheKey(source,policy,undefined,undefined,job.topic,registry);
            cacheKeys.set(source.id,cacheKey);
            const cached=db.prepare(`SELECT c.* FROM research_source_classifications c JOIN research_verification_runs r ON r.id=c.run_id
                WHERE c.source_id=? AND c.source_sha256=? AND r.status='completed' AND r.policy_version=? AND r.rules_version=?
                AND c.classification_rules_version=? AND json_extract(c.factors_json,'$.cacheKey')=? ORDER BY c.rowid DESC LIMIT 1`)
                .get(source.id,source.content_sha256,policy.version,VERIFICATION_RULES_VERSION,SOURCE_CLASSIFICATION_RULES_VERSION,cacheKey) as {
                    publisher:string|null;publication_date:string|null;source_tier:SourceClassification["sourceTier"];
                    classification_status:SourceClassification["classificationStatus"];authority_kind:string;freshness_class:SourceClassification["freshnessClass"];confidence:number;reasoning:string;factors_json:string;
                }|undefined;
            const effective=resolveEffectiveSourceAuthority(source,job.topic,registry);
            const cacheMatchesAuthority=!!cached && cached.source_tier===effective.sourceTier && cached.authority_kind===effective.authorityKind &&
                cached.classification_status===effective.classificationStatus && cached.publisher===effective.publisher;
            if (cached && cacheMatchesAuthority) {
                metrics.source_classifications_reused++;
                const {cacheKey:_cache,...factors}=JSON.parse(cached.factors_json);
                classes.set(source.id,{sourceId:source.id,publisher:cached.publisher,publicationDate:cached.publication_date,
                    updateDate:effective.updateDate??null,sourceTier:cached.source_tier,classificationStatus:cached.classification_status,authorityKind:cached.authority_kind,
                    freshnessClass:cached.freshness_class,confidence:cached.confidence,reasoning:cached.reasoning,factors});
            } else classes.set(source.id,effective);
        }
        db.transaction(()=>{
            const insert=db.prepare(`INSERT INTO research_source_classifications(id,run_id,job_id,source_id,source_sha256,
                publisher,publication_date,source_tier,freshness_class,confidence,reasoning,factors_json,classification_status,authority_kind,classification_rules_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
            for (const source of snapshot.sources) {
                const c=classes.get(source.id)!;
                insert.run(`${runId}:${source.id}`,runId,jobId,source.id,source.content_sha256,c.publisher,c.publicationDate,
                    c.sourceTier,c.freshnessClass,c.confidence,c.reasoning,JSON.stringify({...c.factors,cacheKey:cacheKeys.get(source.id)}),c.classificationStatus,c.authorityKind,SOURCE_CLASSIFICATION_RULES_VERSION);
            }
            appendResearchEvent(db,jobId,"research_sources_classified",{runId,sourceCount:snapshot.sources.length});
        })();
        metrics.elapsed_ms.classification=performance.now()-phaseStart;
        phaseStart=performance.now();
        const assessed:AssessedClaim[]=[];
        const assessmentCache=new Map<string,ReturnType<typeof EvidenceAssessmentSchema.parse>>();
        const assess=dependencies.assess ?? assessResearchEvidence;
        for (const claim of snapshot.claims) {
            const source=sourceById.get(claim.source_id);
            if (!source) throw new Error("verification_source_missing");
            const sc=classes.get(source.id)!;
            const evidenceMatch=claim.evidence_verified===1 && claim.source_sha256===source.content_sha256 &&
                hash(source.content_text)===source.content_sha256 && matchesSourceEvidence(source.content_text,claim.evidence_text);
            const evidenceNormalization:EvidenceFootnoteNormalization=evidenceMatch ?
                normalizeSourceAttestedFootnoteMarkers(source.content_text,claim.evidence_text) : {text:claim.evidence_text,removedMarkers:[]};
            const assessmentClaim=evidenceNormalization.text===claim.evidence_text ? claim : {...claim,evidence_text:evidenceNormalization.text};
            const exact=normalizeClaimText(claim.claim_text)===normalizeClaimText(evidenceNormalization.text);
            const assessmentKey=JSON.stringify([claim.claim_text,evidenceNormalization.text,evidenceMatch,source.content_sha256,RESEARCH_VERIFICATION_PROMPT_VERSION,
                policy.version,VERIFICATION_RULES_VERSION,modelIdentity,source.id,source.url,source.canonical_url,source.publisher,source.publication_date,
                source.fetched_at,sc.sourceTier,sc.classificationStatus,sc.authorityKind]);
            let assessment=assessmentCache.get(assessmentKey);
            if(!assessment){
                assessment=dependencies.semanticCache?.assessments.get(assessmentKey);
                if(assessment)metrics.semantic_assessment_cache_hits++;
                else {
                    assessment=EvidenceAssessmentSchema.parse(!evidenceMatch ? {directness:"unsupported",reasoning:"Evidence match or extraction snapshot integrity failed."} :
                        exact ? {directness:"direct",reasoning:evidenceNormalization.removedMarkers.length ?
                            "The source excerpt matches the claim after resolving a source-attested inline footnote marker; raw evidence and offsets remain unchanged." :
                            "The excerpt states the exact proposition; this is not factual verification."} : spend("assessment") ? await abortable(assess(assessmentClaim,controller.signal),controller.signal) :
                        {directness:"partial",reasoning:"Verification call budget exhausted; direct support unresolved."});
                    if(evidenceMatch&&assessment.reasoning!=="Verification call budget exhausted; direct support unresolved.")
                        dependencies.semanticCache?.assessments.set(assessmentKey,assessment);
                }
            }
            assessmentCache.set(assessmentKey,assessment);
            assessed.push({claim,source,sourceClassification:sc,classification:classifyResearchClaim(claim,sc,policy,job.topic),assessment,evidenceMatch,
                ...(evidenceNormalization.removedMarkers.length?{evidenceNormalization}: {})});
        }
        metrics.elapsed_ms.claim_classification=performance.now()-phaseStart;
        phaseStart=performance.now();
        const independence=buildSourceIndependence(snapshot.sources,classes);
        const comparisons:{first:number;second:number;result:ClaimRelation}[]=[];
        const relationByPair=new Map<string,ClaimRelation>();
        const groupingPrefilterSkipped=new Set<number>();
        const compare=dependencies.compare ?? compareResearchClaims;
        const uncertain:ClaimRelation={relation:"uncertain",sameScope:false,confidence:0,sameOrigin:false,
            originEvidenceFirst:"",originEvidenceSecond:"",reasoning:"Verification comparison budget exhausted."};
        const getRelation=async(a:number,b:number,phase:"grouping"|"contradiction"):Promise<ClaimRelation>=>{
            const key=[Math.min(a,b),Math.max(a,b)].join(":");
            const cached=relationByPair.get(key);
            if (cached && !(phase==="contradiction" && cached.reasoning===uncertain.reasoning)) return cached;
            if (cached) comparisons.splice(comparisons.findIndex(p=>p.first===a && p.second===b),1);
            const first=assessed[a]!,second=assessed[b]!;
            const deterministic=deterministicClaimRelation(first.claim.claim_text,second.claim.claim_text);
            const semanticKey=hash(JSON.stringify([RESEARCH_VERIFICATION_PROMPT_VERSION,VERIFICATION_RULES_VERSION,policy.version,modelIdentity,
                first.claim.claim_text,first.claim.evidence_text,first.source.content_sha256,hash(first.source.content_text),
                first.source.id,first.source.url,first.source.canonical_url,first.source.publisher,first.source.fetched_at,
                first.sourceClassification.sourceTier,first.sourceClassification.classificationStatus,first.sourceClassification.authorityKind,
                second.claim.claim_text,second.claim.evidence_text,second.source.content_sha256,hash(second.source.content_text),
                second.source.id,second.source.url,second.source.canonical_url,second.source.publisher,second.source.fetched_at,
                second.sourceClassification.sourceTier,second.sourceClassification.classificationStatus,second.sourceClassification.authorityKind]));
            const reusable=deterministic?undefined:dependencies.semanticCache?.relations.get(semanticKey);
            let result=ClaimRelationSchema.parse(deterministic ?? (reusable ? (metrics.semantic_relation_cache_hits++,reusable) : spend(phase) ?
                await abortable(compare(first.claim,second.claim,first.source,second.source,controller.signal),controller.signal) : uncertain));
            if (result.confidence<85 || (!result.sameScope && ["equivalent","contradicts"].includes(result.relation))) result={...result,relation:"uncertain"};
            if (result.relation==="equivalent" && JSON.stringify(claimNumbers(first.claim.claim_text))!==JSON.stringify(claimNumbers(second.claim.claim_text)))
                result={...result,relation:"uncertain",reasoning:"Numerical mismatch prevents accepting semantic equivalence."};
            if (result.sameOrigin && result.confidence>=85 && result.originEvidenceFirst && result.originEvidenceSecond &&
                matchesSourceEvidence(first.source.content_text,result.originEvidenceFirst) && matchesSourceEvidence(second.source.content_text,result.originEvidenceSecond))
                independence.join(first.source.id,second.source.id);
            else result={...result,sameOrigin:false};
            if(!deterministic&&!reusable&&result.reasoning!==uncertain.reasoning)dependencies.semanticCache?.relations.set(semanticKey,result);
            comparisons.push({first:a,second:b,result}); relationByPair.set(key,result); return result;
        };
        // Incremental complete-link groups. Exact duplicates share comparison work,
        // but remain distinct members with their original provenance and assessments.
        const clusters:number[][]=[];
        for (let i=0;i<assessed.length;i++) {
            const duplicate=representatives[i]!;
            if (duplicate!==i) { clusters.find(c=>c.includes(duplicate))!.push(i); continue; }
            let joined=false;
            for (const members of clusters) {
                const representative=assessed[members[0]!]!.claim;
                if (scientificMechanismDimensionsDiffer(assessed[i]!.claim.claim_text,representative.claim_text)) {
                    metrics.grouping_prefilter_skipped_pairs++;groupingPrefilterSkipped.add(i);groupingPrefilterSkipped.add(members[0]!);continue;
                }
                if (!plausibleVerificationPair(assessed[i]!.claim.claim_text,representative.claim_text,job.topic) &&
                    !deterministicClaimRelation(assessed[i]!.claim.claim_text,representative.claim_text)) {
                    metrics.grouping_prefilter_skipped_pairs++;groupingPrefilterSkipped.add(i);groupingPrefilterSkipped.add(members[0]!);continue;
                }
                let equivalent=true;
                for (const j of members.filter(j=>representatives[j]===j)) {
                    metrics.grouping_candidate_pairs++;
                    if ((await getRelation(j,i,"grouping")).relation!=="equivalent") { equivalent=false; break; }
                }
                if (equivalent) { members.push(i); joined=true; break; }
            }
            if (!joined) clusters.push([i]);
        }
        metrics.elapsed_ms.grouping=performance.now()-phaseStart;
        phaseStart=performance.now();
        // Check plausible opposing propositions across groups, reusing comparisons
        // already made during grouping. No repeated model calls for the same pair.
        for (let a=0;a<assessed.length;a++) if (representatives[a]===a)
            for (let b=a+1;b<assessed.length;b++) if (representatives[b]===b && !clusters.some(c=>c.includes(a)&&c.includes(b))) {
                if (!plausibleVerificationPair(assessed[a]!.claim.claim_text,assessed[b]!.claim.claim_text,job.topic) &&
                    !deterministicClaimRelation(assessed[a]!.claim.claim_text,assessed[b]!.claim.claim_text)) {metrics.contradiction_prefilter_skipped_pairs++;continue;}
                metrics.contradiction_candidate_pairs++;
                await getRelation(a,b,"contradiction");
            }
        metrics.elapsed_ms.contradiction_detection=performance.now()-phaseStart;
        phaseStart=performance.now();
        // Group identity is derived solely from current snapshot members. Historical
        // equivalence decisions must not choose today's canonical claim or membership.
        const groupDefinitions=clusters.map((members)=>{
            const canonical=members.map(i=>assessed[i]!.claim.claim_text)
                .sort((a,b)=>normalizeClaimText(a).localeCompare(normalizeClaimText(b)))[0]!;
            const id=`claim-group:${hash(`${jobId}:${normalizeClaimText(canonical)}`)}`;
            return {id,canonical,members};
        });
        const separateCorePressureFunctionExists=assessed.some(item=>{
            const selected=selectResearchCoreScope(job.topic,[{claimText:item.claim.claim_text,importance:item.classification.importance,
                sensitive:item.classification.sensitive,numericalRequired:item.classification.numericalRequired,
                ...(item.claim.coreScopeAssessment?{scopeAssessment:item.claim.coreScopeAssessment}:{})}]);
            return selected.isCore&&selected.reason==="essential_aircraft_window_vent_pressure_function"&&
                !hasAircraftWindowSecondaryDetail(item.claim.claim_text);
        });
        const groupOf=(index:number)=>groupDefinitions.find((g)=>g.members.includes(index))!;
        const directAliases=(index:number)=>assessed.filter((item,i)=>representatives[i]===representatives[index] &&
            item.evidenceMatch && item.assessment.directness==="direct");
        const contradictions=comparisons.filter((p)=>p.result.relation==="contradicts" &&
            directAliases(p.first).length>0 && directAliases(p.second).length>0);
        const materialPair=(p:{first:number;second:number})=>[p.first,p.second].some(index=>
            directAliases(index).some(i=>i.classification.importance>=4 || i.classification.sensitive));
        const candidates=comparisons.filter(p=>contradictionCandidateReason(
            assessed[p.first]!.claim.claim_text,assessed[p.second]!.claim.claim_text,p.result)!==null &&
            directAliases(p.first).length>0 && directAliases(p.second).length>0);
        const conflictRecords=[...contradictions,...candidates].map(p=>({...p,
            id:`${runId}:${hash(assessed[p.first]!.claim.id+assessed[p.second]!.claim.id)}`,
            candidate: p.result.relation!=="contradicts",
            candidateReason:contradictionCandidateReason(assessed[p.first]!.claim.claim_text,assessed[p.second]!.claim.claim_text,p.result),
        }));
        const resolutions=new Map<string,BlockerResolution>();
        const targetedConflicts:{id:string;groupId:string;evidenceId:string}[]=[];
        const blockerReviews=new Map<string,{evidenceId:string;review:ReturnType<typeof BlockerReviewSchema.parse>;decision:string}[]>();
        for(const definition of groupDefinitions){
            const items=definition.members.map(i=>assessed[i]!);
            const eligible=snapshot.targetedEvidence.filter(evidence=>items.some(i=>normalizeClaimText(i.claim.claim_text)===normalizeClaimText(evidence.target_claim_text)))
                .map(evidence=>({evidence,source:sourceById.get(evidence.source_id),authority:classes.get(evidence.source_id),relation:getTargetedEvidenceRelation({...evidence,target_claim_text:definition.canonical})}))
                .filter(item=>item.source && item.authority && ["A","B"].includes(item.authority.sourceTier ?? "") && item.authority.confidence>=80 && hash(item.source.content_text)===item.evidence.source_sha256) as
                {evidence:TargetedEvidence;source:VerificationSource;authority:SourceClassification;relation:ReturnType<typeof getTargetedEvidenceRelation>}[];
            const byExtraction=new Map<string,typeof eligible>();
            for(const item of eligible){const key=`${item.evidence.extraction_id}:${item.evidence.source_id}`;byExtraction.set(key,[...(byExtraction.get(key) ?? []),item]);}
            for(const candidates of byExtraction.values()){
                const aggregate=aggregateTargetedRelations(candidates.map(item=>({evidenceId:item.evidence.id,relation:item.relation})));
                if(aggregate.conflictingRelations.length){
                    const conflictEvidence=candidates.find(item=>item.relation===aggregate.conflictingRelations[0]) ?? candidates[0]!;
                    targetedConflicts.push({id:`${runId}:targeted:aggregate:${conflictEvidence.evidence.id}`,groupId:definition.id,evidenceId:conflictEvidence.evidence.id});
                    continue;
                }
                const selected=aggregate.decisiveEvidenceId ? candidates.find(item=>item.evidence.id===aggregate.decisiveEvidenceId)! :
                    aggregate.relation==="unresolved" ? candidates[0]! : undefined;
                if(!selected)continue;
                if(!spend("assessment"))break;
                const review=BlockerReviewSchema.parse(await abortable((dependencies.reviewBlocker ?? reviewBlockerEvidence)(definition.canonical,selected.evidence.evidence_text,controller.signal),controller.signal));
                const baseDecision=applyBlockerResolution(items,selected.evidence,selected.source,selected.authority,review,policy,asOf);
                const decision=baseDecision ? {...baseDecision,aggregateRelation:aggregate.relation,aggregateEvidenceIds:aggregate.evidenceIds} : baseDecision;
                blockerReviews.set(definition.id,[...(blockerReviews.get(definition.id) ?? []),{evidenceId:selected.evidence.id,review,
                    decision:decision?.removable ? decision.resolution : decision ? "unresolved_conflict" : `aggregate_${aggregate.relation}_not_eligible`}]);
                if(decision?.removable){resolutions.set(definition.id,decision);break;}
                if(decision)targetedConflicts.push({id:`${runId}:targeted:${selected.evidence.id}`,groupId:definition.id,evidenceId:selected.evidence.id});
            }
        }
        const conflictResolved=(p:{first:number;second:number})=>resolutions.has(groupOf(p.first).id)||resolutions.has(groupOf(p.second).id);
        const groups:any[]=[];
        for(const definition of groupDefinitions){
            const opposing=new Set<string>();
            for (const p of contradictions.filter(p=>!conflictResolved(p))) {
                if (definition.members.includes(p.first)) for (const item of directAliases(p.second)) opposing.add(item.source.id);
                if (definition.members.includes(p.second)) for (const item of directAliases(p.first)) opposing.add(item.source.id);
            }
            const unresolved=comparisons.filter(p=>p.result.relation==="uncertain" &&
                (definition.members.includes(p.first)||definition.members.includes(p.second)));
            const potentialPairs=candidates.filter(p=>!conflictResolved(p) && (definition.members.includes(p.first)||definition.members.includes(p.second)));
            const localConflicts=targetedConflicts.filter(p=>p.groupId===definition.id && !resolutions.has(definition.id));
            const potential=potentialPairs.length>0 || localConflicts.length>0;
            const items=definition.members.map((i)=>assessed[i]!);
            const targetedEvidenceBindings:{evidenceId:string;sourceId:string;claimText:string;relation:string;directness:string;accepted:boolean;reason:string;targetGroupId?:string|undefined;targetVerificationRunId?:string|undefined}[]=[];
            const supplemental:AssessedClaim[]=[];
            const memberTexts=new Set(items.map(item=>normalizeClaimText(item.claim.claim_text)));
            for(const evidence of snapshot.targetedEvidence.filter(row=>row.target_group_id===definition.id&&memberTexts.has(normalizeClaimText(row.target_claim_text)))){
                const source=sourceById.get(evidence.source_id),sourceClass=classes.get(evidence.source_id);
                if(!source||!sourceClass)continue;
                const relation=getTargetedEvidenceRelation(evidence);
                const template=items.find(item=>normalizeClaimText(item.claim.claim_text)===normalizeClaimText(evidence.target_claim_text));
                if(!template)continue;
                const anchored=source.content_sha256===evidence.source_sha256&&hash(source.content_text)===source.content_sha256&&
                    Number.isInteger(evidence.evidence_start)&&Number.isInteger(evidence.evidence_end)&&evidence.evidence_start>=0&&
                    evidence.evidence_end>evidence.evidence_start&&source.content_text.slice(evidence.evidence_start,evidence.evidence_end)===evidence.evidence_text&&
                    matchesSourceEvidence(source.content_text,evidence.evidence_text);
                if(relation!="direct_support"||!anchored||!(["A","B"].includes(sourceClass.sourceTier??"")&&sourceClass.classificationStatus==="classified"&&sourceClass.confidence>=80)){
                    targetedEvidenceBindings.push({evidenceId:evidence.id,sourceId:source.id,claimText:evidence.target_claim_text,relation,directness:"not_assessed",accepted:false,
                        targetGroupId:evidence.target_group_id,targetVerificationRunId:evidence.target_verification_run_id,
                        reason:!anchored?"source_hash_or_excerpt_anchor_mismatch":relation!=="direct_support"?"targeted_relation_not_direct_support":"source_authority_not_eligible"});
                    continue;
                }
                const claim:VerificationClaim={id:`targeted-evidence:${evidence.id}`,job_id:jobId,source_id:source.id,extraction_id:evidence.extraction_id,
                    source_sha256:evidence.source_sha256,claim_text:evidence.target_claim_text,evidence_text:evidence.evidence_text,
                    importance:template.classification.importance,evidence_verified:1};
                const classification=classifyResearchClaim(claim,sourceClass,policy,job.topic);
                if(!classification.authorityScopeMatched){targetedEvidenceBindings.push({evidenceId:evidence.id,sourceId:source.id,claimText:claim.claim_text,relation,directness:"not_assessed",accepted:false,
                    targetGroupId:evidence.target_group_id,targetVerificationRunId:evidence.target_verification_run_id,reason:"claim_outside_source_scope"});continue;}
                const evidenceNormalization=normalizeSourceAttestedFootnoteMarkers(source.content_text,evidence.evidence_text);
                const normalizedClaim=evidenceNormalization.text===evidence.evidence_text?claim:{...claim,evidence_text:evidenceNormalization.text};
                const assessmentKey=JSON.stringify([claim.claim_text,evidenceNormalization.text,true,source.content_sha256,RESEARCH_VERIFICATION_PROMPT_VERSION,
                    policy.version,VERIFICATION_RULES_VERSION,modelIdentity,source.id,source.url,source.canonical_url,source.publisher,source.publication_date,
                    source.fetched_at,sourceClass.sourceTier,sourceClass.classificationStatus,sourceClass.authorityKind,"targeted",evidence.id]);
                let assessment=assessmentCache.get(assessmentKey);
                if(!assessment){
                    assessment=dependencies.semanticCache?.assessments.get(assessmentKey);
                    if(assessment)metrics.semantic_assessment_cache_hits++;
                    else {
                        assessment=spend("assessment")?EvidenceAssessmentSchema.parse(await abortable(assess(normalizedClaim,controller.signal),controller.signal)):
                            {directness:"partial",reasoning:"Verification call budget exhausted; targeted direct support unresolved."};
                        if(assessment.reasoning!=="Verification call budget exhausted; targeted direct support unresolved.")dependencies.semanticCache?.assessments.set(assessmentKey,assessment);
                    }
                    assessmentCache.set(assessmentKey,assessment);
                }
                const fresh=sourceIsFresh(sourceClass,classification.freshnessClass,asOf,policy);
                const evidenceMatch=anchored&&assessment.directness==="direct";
                const accepted=evidenceMatch&&fresh&&classification.authorityScopeMatched&&sourceClass.classificationStatus==="classified"&&
                    ["A","B"].includes(sourceClass.sourceTier??"")&&sourceClass.confidence>=80;
                targetedEvidenceBindings.push({evidenceId:evidence.id,sourceId:source.id,claimText:claim.claim_text,relation,directness:assessment.directness,
                    targetGroupId:evidence.target_group_id,targetVerificationRunId:evidence.target_verification_run_id,
                    accepted,reason:!anchored?"source_hash_or_excerpt_anchor_mismatch":assessment.directness!=="direct"?"semantic_assessment_not_direct":
                        !classification.authorityScopeMatched?"claim_outside_source_scope":!fresh?"source_not_fresh":
                        sourceClass.classificationStatus!=="classified"||!["A","B"].includes(sourceClass.sourceTier??"")||sourceClass.confidence<80?"source_authority_not_eligible":"accepted"});
                supplemental.push({claim,source,sourceClassification:sourceClass,classification,assessment,evidenceMatch,
                    ...(evidenceNormalization.removedMarkers.length?{evidenceNormalization}:{})});
            }
            const evaluationItems=[...items,...supplemental];
            // Importance is supplied by extraction, but cannot alone make an
            // incidental/off-topic claim core. Record the deterministic selection.
            const selectedScope=selectResearchCoreScope(job.topic,items.map(i=>({claimText:i.claim.claim_text,importance:i.classification.importance,
                sensitive:i.classification.sensitive,numericalRequired:i.classification.numericalRequired,
                ...(i.claim.coreScopeAssessment?{scopeAssessment:i.claim.coreScopeAssessment}:{})})),
                {essentialFunctionCoveredBySeparateCoreClaim:separateCorePressureFunctionExists});
            const coreReasons=selectedScope.isCore?[selectedScope.reason]:[];
            const resolution=resolutions.get(definition.id);
            const evaluation=evaluateClaimGroup(evaluationItems,[...opposing],{
                    groupingUncertain:unresolved.length>0||definition.members.some(index=>groupingPrefilterSkipped.has(index)), semanticComparisonRequired:potential,
                    contradictionRecordIds:[...conflictRecords.filter(p=>!conflictResolved(p) && (definition.members.includes(p.first)||definition.members.includes(p.second))).map(p=>p.id),...localConflicts.map(p=>p.id)].sort(),
                    semanticComparisonResolved:!potential, unresolvedPotentialContradiction:potential,
                    materialContradiction:contradictions.some(p=>!conflictResolved(p) && materialPair(p) && (definition.members.includes(p.first)||definition.members.includes(p.second))),
                    unresolvedMaterialPotentialContradiction:potentialPairs.some(materialPair) || localConflicts.length>0,
                },independence,policy,asOf);
            groups.push({...definition,coreReasons:resolution ? [] : coreReasons,originalCoreReasons:coreReasons,resolution,memberClaimIds:items.map((i)=>i.claim.id),
                supportingSourceIds:[...new Set(evaluationItems.filter((i)=>i.evidenceMatch && i.assessment.directness==="direct").map((i)=>i.source.id))].sort(),
                verifierApprovedSourceIds:[...new Set(evaluationItems.filter((i)=>i.evidenceMatch && i.assessment.directness==="direct"&&
                    i.classification.authorityScopeMatched&&i.sourceClassification.classificationStatus==="classified"&&
                    ["A","B"].includes(i.sourceClassification.sourceTier??"")&&i.sourceClassification.confidence>=80&&
                    sourceIsFresh(i.sourceClassification,i.classification.freshnessClass,asOf,policy)).map((i)=>i.source.id))].sort(),
                contradictingSourceIds:[...opposing].sort(),...evaluation,
                status:resolution ? "rejected" : evaluation.status,
                reasoning:resolution ? `${evaluation.reasoning.replace("No detected contradiction or admitted contradiction candidate in this run.", "No unresolved contradiction after publication omission.")} Resolution: ${resolution.resolution}. ${resolution.reasoning}` : evaluation.reasoning,
                factors:{...evaluation.factors,humanReviewRequired:resolution ? false : evaluation.factors.humanReviewRequired,originalCoreReasons:coreReasons,
                    verifierApprovedSourceIds:[...new Set(evaluationItems.filter((i)=>i.evidenceMatch&&i.assessment.directness==="direct"&&
                        i.classification.authorityScopeMatched&&i.sourceClassification.classificationStatus==="classified"&&
                        ["A","B"].includes(i.sourceClassification.sourceTier??"")&&i.sourceClassification.confidence>=80&&
                        sourceIsFresh(i.sourceClassification,i.classification.freshnessClass,asOf,policy)).map(i=>i.source.id))].sort(),
                    claimScopeDecision:selectedScope.decision,
                    publicationRelevance:resolution ? "removable" : "required_or_supporting",coreScopeConfidence:selectedScope.confidence,
                    coreScopeDecisionVersion:selectedScope.decisionVersion,coreScopeMethod:selectedScope.method,targetedEvidenceBindings,
                    resolution:resolution?.resolution ?? null,blockerReviews:blockerReviews.get(definition.id) ?? []},
            });
        }
        const gate=buildResearchGate(groups,incomplete);
        metrics.elapsed_ms.policy_evaluation=performance.now()-phaseStart;
        metrics.elapsed_ms.total_verification=performance.now()-totalStart;
        db.transaction(()=>{
            active();
            if (hash(JSON.stringify(verificationSnapshot(db,jobId,asOf)))!==inputHash) throw new Error("verification_inputs_changed");
            const currentJob=getJobById(db,jobId);
            if (currentJob?.status!=="running" || currentJob.current_stage!=="research") throw new Error("verification_job_changed");
            const claimInsert=db.prepare(`INSERT INTO research_claim_classifications(run_id,claim_id,source_classification_id,
                claim_type,importance,independent_required,freshness_matters,numerical_required,factors_json) VALUES(?,?,?,?,?,?,?,?,?)`);
            for (const item of assessed) {
                const c=item.classification;
                claimInsert.run(runId,item.claim.id,`${runId}:${item.source.id}`,c.claimType,c.importance,+c.independentRequired,
                    +c.freshnessMatters,+c.numericalRequired,JSON.stringify({...c,assessment:item.assessment,evidenceMatch:item.evidenceMatch,
                        ...(item.evidenceNormalization?{evidenceNormalization:item.evidenceNormalization}:{}),
                        independentOrigin:independence.find(item.source.id)}));
            }
            for (const g of groups) {
                db.prepare("INSERT OR IGNORE INTO research_claim_groups(id,job_id,canonical_claim_text) VALUES(?,?,?)").run(g.id,jobId,g.canonical);
                db.prepare(`INSERT INTO research_claim_group_verifications(run_id,group_id,job_id,verification_status,confidence,reasoning,factors_json)
                    VALUES(?,?,?,?,?,?,?)`).run(runId,g.id,jobId,g.status,g.confidence,g.reasoning,JSON.stringify({...g.factors,coreReasons:g.coreReasons,isCore:g.coreReasons.length>0}));
                if(g.resolution)db.prepare(`INSERT INTO research_claim_group_resolutions(run_id,group_id,evidence_id,resolution,original_core_reasons_json,final_publication_relevance,reasoning,factors_json)
                    VALUES(?,?,?,?,?,'removable',?,?)`).run(runId,g.id,g.resolution.evidenceId,g.resolution.resolution,JSON.stringify(g.originalCoreReasons),g.resolution.reasoning,JSON.stringify(g.resolution));
                for (const claimId of g.memberClaimIds) db.prepare("INSERT INTO research_claim_group_members(run_id,group_id,claim_id) VALUES(?,?,?)").run(runId,g.id,claimId);
                for (const [role,ids] of [["supporting",g.verifierApprovedSourceIds],["contradicting",g.contradictingSourceIds]] as const)
                    for (const id of ids) db.prepare("INSERT INTO research_claim_group_sources(run_id,group_id,source_id,role) VALUES(?,?,?,?)").run(runId,g.id,id,role);
            }
            for (const p of comparisons) db.prepare(`INSERT INTO research_claim_relations(run_id,first_claim_id,second_claim_id,relation,factors_json)
                VALUES(?,?,?,?,?)`).run(runId,assessed[p.first]!.claim.id,assessed[p.second]!.claim.id,p.result.relation,
                    JSON.stringify({...p.result,admittedContradictionRecordId:conflictRecords.find(r=>r.first===p.first && r.second===p.second)?.id ?? null,
                        admittedCandidateReason:conflictRecords.find(r=>r.first===p.first && r.second===p.second)?.candidateReason ?? null}));
            for (const p of conflictRecords) {
                const first=assessed[p.first]!,second=assessed[p.second]!;
                const severity=first.classification.sensitive||second.classification.sensitive ? "high" :
                    materialPair(p) ? "material" : "low";
                db.prepare(`INSERT INTO research_contradictions(id,run_id,group_id,opposing_group_id,supporting_source_ids_json,
                    contradicting_source_ids_json,disagreement,severity,resolution_status,human_review_required)
                    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(p.id,runId,
                        groupOf(p.first).id,groupOf(p.second).id,JSON.stringify([...new Set(directAliases(p.first).map(i=>i.source.id))]),JSON.stringify([...new Set(directAliases(p.second).map(i=>i.source.id))]),
                        ` ${p.candidate ? "Potential contradiction candidate ("+p.candidateReason+")" : "Confirmed incompatible claims"}: "${first.claim.claim_text}" versus "${second.claim.claim_text}". ${p.result.reasoning}`,severity,conflictResolved(p)?"resolved":"unresolved",conflictResolved(p)?0:1);
            }
            for(const conflict of targetedConflicts.filter(c=>!resolutions.has(c.groupId)))db.prepare(`INSERT INTO research_targeted_conflicts(id,run_id,group_id,evidence_id,severity,resolution_status)
                VALUES(?,?,?,?,'material','unresolved')`).run(conflict.id,runId,conflict.groupId,conflict.evidenceId);
            // Validate against persisted CURRENT-RUN records before committing the
            // gate. No historical relation/member/source rows participate here.
            const persistedConflicts=db.prepare(`SELECT id,group_id,opposing_group_id,severity FROM research_contradictions
                WHERE run_id=? AND resolution_status='unresolved' UNION ALL SELECT id,group_id,group_id AS opposing_group_id,severity FROM research_targeted_conflicts WHERE run_id=? AND resolution_status='unresolved'`).all(runId,runId) as
                {id:string;group_id:string;opposing_group_id:string;severity:string}[];
            for (const g of groups) {
                const records=persistedConflicts.filter(r=>r.group_id===g.id || r.opposing_group_id===g.id);
                const material=records.some(r=>r.severity!=="low");
                if (JSON.stringify(records.map(r=>r.id).sort())!==JSON.stringify(g.factors.contradictionRecordIds) ||
                    (records.length>0)!==(g.factors.contradiction || g.factors.unresolvedPotentialContradiction) ||
                    material!==(g.factors.materialContradiction || g.factors.unresolvedMaterialPotentialContradiction) ||
                    gate.gateBlockers.includes(`unresolved_material_contradiction:${g.id}`)!==material)
                    throw new Error("verification_contradiction_invariant_failed");
            }
            if (gate.materialContradictionsUnresolved!==persistedConflicts.some(r=>r.severity!=="low"))
                throw new Error("verification_contradiction_invariant_failed");
            db.prepare("UPDATE research_verification_runs SET status='completed',summary_json=?,metrics_json=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'")
                .run(JSON.stringify(gate),JSON.stringify(metrics),runId);
            appendResearchEvent(db,jobId,"research_verification_completed",{runId,groupCount:groups.length,
                contradictionCount:conflictRecords.length,gatePassed:gate.enoughEvidenceForScript,
                coreGroupIds:gate.coreGroupIds,nonCoreGroupIds:gate.nonCoreGroupIds,gateBlockers:gate.gateBlockers,incomplete,metrics});
        })();
        return {runId,gate,groups,metrics,incomplete,sourceClassifications:[...classes.values()]};
    } catch (error) {
        metrics.elapsed_ms.total_verification=performance.now()-totalStart;
        const safeErrors=["verification_claim_limit_exceeded","verification_source_missing","verification_inputs_changed","verification_job_changed","verification_interrupted","verification_contradiction_invariant_failed"];
        const message=error instanceof Error && safeErrors.includes(error.message) ? error.message : "verification_analysis_or_persistence_failed";
        db.transaction(()=>{
            const changed=db.prepare("UPDATE research_verification_runs SET status='failed',error=?,metrics_json=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'")
                .run(message,JSON.stringify(metrics),runId);
            if (changed.changes) appendResearchEvent(db,jobId,"research_verification_failed",{runId,error:message,metrics});
        })();
        throw new Error(`Research verification failed: ${message} (${runId})`);
    } finally {
        process.removeListener("SIGINT",interrupt); process.removeListener("SIGTERM",interrupt);
        dependencies.signal?.removeEventListener("abort",interrupt);
    }
}
export function getLatestResearchVerification(db:Database.Database,jobId:string) {
    return db.prepare("SELECT * FROM research_verification_runs WHERE job_id=? ORDER BY rowid DESC LIMIT 1").get(jobId);
}
