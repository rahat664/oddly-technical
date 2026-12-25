import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { appendResearchEvent } from "../db/research-audit.js";
import type { OperatorPrincipal } from "../operator/api/auth.js";
import { getResearchSourceRefreshReadiness } from "./research-source-refresh.js";
import { inspectResearchExecutionWorkers } from "../db/operator-research-execution-recovery.js";
import { hasResearchSourceCaptureSchema } from "../db/research-source-captures-v15.js";

export type ResearchClaimReviewDecision = "accept_for_normal_verification" | "reject_ambiguous" | "require_clarification";
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const jsonObject = (value: string): Record<string, unknown> => {
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; }
  catch { return {}; }
};

function currentResearchBinding(db: Database.Database, jobId: string, stageRunId: string) {
  const job = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(jobId) as {status:string;current_stage:string|null}|undefined;
  const stage = db.prepare("SELECT id,status FROM stage_runs WHERE id=? AND job_id=? AND stage='research'").get(stageRunId,jobId) as {id:string;status:string}|undefined;
  if (job?.status !== "running" || job.current_stage !== "research" || stage?.status !== "running") throw new Error("claim_review_requires_exact_active_research_stage");
  return stage;
}

export function getOperatorResearchClaimReviews(db: Database.Database, jobId: string, options:{isAdmin?:boolean;inspectWorkers?:typeof inspectResearchExecutionWorkers}={}) {
  const job = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(jobId) as {status:string;current_stage:string|null}|undefined;
  if (!job || job.current_stage !== "research") return {stageRunId:null,verificationRunId:null,reviewAvailable:false,groups:[]};
  const activeStage = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string}|undefined;
  const stage = activeStage ?? db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string}|undefined;
  const completedDiscovery=stage?db.prepare("SELECT result_json FROM research_discovery_runs WHERE job_id=? AND research_stage_run_id=? AND status='completed' ORDER BY rowid DESC LIMIT 1").get(jobId,stage.id) as {result_json:string|null}|undefined:undefined;
  let linkedVerificationId:string|null=null;
  try { linkedVerificationId=completedDiscovery?.result_json ? JSON.parse(completedDiscovery.result_json).verificationRunId ?? null : null; } catch { linkedVerificationId=null; }
  const verification = linkedVerificationId?db.prepare("SELECT id,summary_json,rules_version,as_of,snapshot_json FROM research_verification_runs WHERE id=? AND job_id=? AND status='completed'").get(linkedVerificationId,jobId) as {id:string;summary_json:string|null;rules_version:string;as_of:string;snapshot_json:string|null}|undefined:undefined;
  if (!verification) return {stageRunId:activeStage?.id??null,verificationRunId:null,reviewAvailable:false,groups:[]};
  const gate=verification.summary_json?jsonObject(verification.summary_json):{};
  const verifiedSnapshot=verification.snapshot_json?jsonObject(verification.snapshot_json):{};
  const snapshotTargetIds=new Set(Array.isArray(verifiedSnapshot.targetedEvidence)?verifiedSnapshot.targetedEvidence
    .map((item:unknown)=>item&&typeof item==="object"?(item as Record<string,unknown>).id:null)
    .filter((id:unknown):id is string=>typeof id==="string"):[]);
  const refreshReadinessCache=new Map<string,ReturnType<typeof getResearchSourceRefreshReadiness>>();
  const refreshReadiness=(sourceId:string)=>{let value=refreshReadinessCache.get(sourceId);if(!value){value=getResearchSourceRefreshReadiness(db,jobId,sourceId,options);refreshReadinessCache.set(sourceId,value);}return value;};
  const captureSchemaReady=hasResearchSourceCaptureSchema(db);
  const rows = db.prepare(`SELECT g.id AS groupId,g.canonical_claim_text AS canonicalClaim,v.verification_status AS status,
      v.confidence,v.reasoning,v.factors_json AS factorsJson
    FROM research_claim_groups g JOIN research_claim_group_verifications v ON v.group_id=g.id AND v.job_id=g.job_id
    WHERE g.job_id=? AND v.run_id=? ORDER BY g.id`).all(jobId,verification.id) as Array<{groupId:string;canonicalClaim:string;status:string;confidence:number;reasoning:string;factorsJson:string}>;
  const groups = rows.flatMap(row => {
    const factors = jsonObject(row.factorsJson);
    if (factors.isCore !== true || factors.humanReviewRequired !== true || row.status === "verified") return [];
    const members = db.prepare(`SELECT c.id AS claimId,c.claim_text AS claimText,c.evidence_text AS evidenceText,
        c.confidence AS extractionConfidence,c.verification_status AS claimStatus,c.source_id AS sourceId,
        e.source_sha256 AS extractionSourceSha256,
        s.title AS sourceTitle,s.url AS sourceUrl,s.canonical_url AS canonicalUrl,s.content_sha256 AS sourceSha256,
        s.content_text AS sourceContent,s.status AS sourceStatus,sc.source_tier AS sourceTier,
        sc.source_sha256 AS classificationSourceSha256,sc.freshness_class AS freshnessClass,sc.confidence AS sourceClassificationConfidence,sc.reasoning AS sourceClassificationReason,
      EXISTS(SELECT 1 FROM research_claim_group_sources gs WHERE gs.run_id=m.run_id AND gs.group_id=m.group_id AND gs.source_id=s.id AND gs.role='supporting') AS verifierSupportingRelation
      FROM research_claim_group_members m JOIN research_claims c ON c.id=m.claim_id AND c.job_id=?
      JOIN research_claim_extractions e ON e.id=c.extraction_id AND e.job_id=c.job_id AND e.source_id=c.source_id
      LEFT JOIN research_sources s ON s.id=c.source_id AND s.job_id=c.job_id
      LEFT JOIN research_source_classifications sc ON sc.run_id=? AND sc.source_id=s.id AND sc.job_id=c.job_id
      WHERE m.run_id=? AND m.group_id=? ORDER BY c.id`).all(jobId,verification.id,verification.id,row.groupId) as Array<any>;
    const evidence = members.map(member => {
      // Evidence is checked against the immutable content snapshot named by
      // the extraction, not the mutable current-source pointer. A newer
      // capture can supersede this evidence without corrupting its history.
      const capture=captureSchemaReady?db.prepare(`SELECT id,version,content_text,content_sha256 FROM research_source_captures
        WHERE job_id=? AND source_id=? AND content_sha256=? ORDER BY version DESC LIMIT 1`)
        .get(jobId,member.sourceId,member.extractionSourceSha256) as {id:string;version:number;content_text:string;content_sha256:string}|undefined:undefined;
      const latestCapture=captureSchemaReady?db.prepare(`SELECT id,version,content_sha256 FROM research_source_captures
        WHERE job_id=? AND source_id=? ORDER BY version DESC LIMIT 1`).get(jobId,member.sourceId) as {id:string;version:number;content_sha256:string}|undefined:undefined;
      // Legacy sources without a capture row remain reviewable only while the
      // current source still has the exact extraction hash.
      const evidenceContent=capture?.content_text??(member.extractionSourceSha256===member.sourceSha256?member.sourceContent:null);
      const evidenceContentHash=capture?.content_sha256??(evidenceContent===null?null:member.sourceSha256);
      const hashMatches=typeof evidenceContent==="string"&&typeof evidenceContentHash==="string"&&
        sha256(evidenceContent)===evidenceContentHash&&evidenceContentHash===member.extractionSourceSha256;
      const evidenceAnchored=hashMatches&&typeof member.evidenceText==="string"&&member.evidenceText.length>0&&evidenceContent!.includes(member.evidenceText);
      const extractionHashMatches=hashMatches;
      const classificationHashMatches=typeof member.classificationSourceSha256==="string"&&
        member.classificationSourceSha256===member.extractionSourceSha256;
      const sourceBindingMatches=extractionHashMatches&&classificationHashMatches;
      const currentSourceHashMatches=typeof member.sourceContent==="string"&&typeof member.sourceSha256==="string"&&
        sha256(member.sourceContent)===member.sourceSha256;
      const currentCaptureMatches=latestCapture?latestCapture.content_sha256===member.extractionSourceSha256:
        currentSourceHashMatches&&member.extractionSourceSha256===member.sourceSha256;
      const currentSourceMatchesLatestCapture=!latestCapture||latestCapture.content_sha256===member.sourceSha256;
      const superseded=!!member.extractionSourceSha256&&(!currentCaptureMatches||!currentSourceMatchesLatestCapture);
      return {claimId:member.claimId,claimText:member.claimText,evidenceExcerpt:member.evidenceText,extractionConfidence:member.extractionConfidence,
        claimVerificationStatus:member.claimStatus,source:{id:member.sourceId,title:member.sourceTitle,url:member.canonicalUrl??member.sourceUrl,
          sha256:member.extractionSourceSha256,status:member.sourceStatus,hashMatches,evidenceAnchored,extractionHashMatches,classificationHashMatches,
          currentSourceSha256:member.sourceSha256,currentContentSha256:member.sourceSha256,currentSourceHashMatches,captureId:capture?.id??null,captureVersion:capture?.version??null,
          currentCaptureId:latestCapture?.id??null,currentCaptureVersion:latestCapture?.version??null,currentCaptureMatches,
          currentSourceMatchesLatestCapture,
          supersededByNewerCapture:superseded,
          sourceBindingMatches,verifierSupportingRelation:member.verifierSupportingRelation===1,sourceTier:member.sourceTier,
          freshnessClass:member.freshnessClass,classificationConfidence:member.sourceClassificationConfidence,
          classificationReason:member.sourceClassificationReason,
          refreshReadiness:member.sourceId?refreshReadiness(member.sourceId):null}};
    });
    const prior = db.prepare("SELECT id,payload_json,created_at FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated' ORDER BY id DESC").all(jobId) as Array<{id:number;payload_json:string;created_at:string}>;
    const existing = prior.find(event => { const payload=jsonObject(event.payload_json); return payload.groupId===row.groupId && payload.verificationRunId===verification.id; });
    const priorDecision = existing ? jsonObject(existing.payload_json) : null;
    const verifierFactors=factors;
    const targetBindings=Array.isArray(verifierFactors.targetedEvidenceBindings)?verifierFactors.targetedEvidenceBindings:[];
    const captureProjection=captureSchemaReady?`tc.id AS captureId,tc.version AS captureVersion,tc.content_text AS captureContent,tc.content_sha256 AS captureSha256,
        lc.version AS currentCaptureVersion,lc.content_sha256 AS currentCaptureSha256,`:`NULL AS captureId,NULL AS captureVersion,NULL AS captureContent,NULL AS captureSha256,
        NULL AS currentCaptureVersion,NULL AS currentCaptureSha256,`;
    const captureJoins=captureSchemaReady?`LEFT JOIN research_source_captures tc ON tc.id=(SELECT c.id FROM research_source_captures c WHERE c.job_id=e.job_id AND c.source_id=t.source_id AND c.content_sha256=t.source_sha256 ORDER BY c.version DESC LIMIT 1)
      LEFT JOIN research_source_captures lc ON lc.id=(SELECT c.id FROM research_source_captures c WHERE c.job_id=e.job_id AND c.source_id=t.source_id ORDER BY c.version DESC LIMIT 1)`:"";
    const targetedEvidence=(db.prepare(`SELECT t.extraction_id AS extractionId,t.target_verification_run_id AS targetVerificationRunId,
        t.target_group_id AS targetGroupId,t.target_claim_text AS targetClaimText,t.source_id AS sourceId,t.source_sha256 AS targetSourceSha256,
        o.id AS evidenceId,o.kind,o.detail_kind AS detailKind,o.evidence_text AS evidenceText,o.evidence_start AS evidenceStart,
        o.evidence_end AS evidenceEnd,s.content_text AS sourceContent,s.content_sha256 AS currentSourceSha256,s.status AS sourceStatus,
        ${captureProjection}e.source_sha256 AS extractionSourceSha256
      FROM research_targeted_extractions t JOIN research_targeted_evidence o ON o.extraction_id=t.extraction_id
      JOIN research_claim_extractions e ON e.id=t.extraction_id AND e.job_id=? AND e.source_id=t.source_id AND e.source_sha256=t.source_sha256
      JOIN research_sources s ON s.id=t.source_id AND s.job_id=e.job_id
      ${captureJoins}
      WHERE t.target_group_id=? AND t.target_claim_text=? ORDER BY o.rowid`).all(jobId,row.groupId,row.canonicalClaim) as Array<any>).map(item=>{
        const historicalContent=typeof item.captureContent==="string"?item.captureContent:
          item.targetSourceSha256===item.currentSourceSha256?item.sourceContent:null;
        const historicalHash=typeof item.captureSha256==="string"?item.captureSha256:
          item.targetSourceSha256===item.currentSourceSha256?item.currentSourceSha256:null;
        const hashMatches=typeof historicalContent==="string"&&typeof historicalHash==="string"&&
          historicalHash===item.targetSourceSha256&&item.extractionSourceSha256===item.targetSourceSha256&&sha256(historicalContent)===historicalHash;
        const excerptAnchored=hashMatches&&typeof item.evidenceText==="string"&&item.evidenceText.length>0&&
          historicalContent!.slice(item.evidenceStart,item.evidenceEnd)===item.evidenceText;
        const supersededByNewerCapture=typeof item.currentCaptureSha256==="string"?item.currentCaptureSha256!==item.targetSourceSha256:
          item.currentSourceSha256!==item.targetSourceSha256;
        const verifierBinding=targetBindings.find((binding:Record<string,unknown>)=>binding.evidenceId===item.evidenceId);
        return {evidenceId:item.evidenceId,extractionId:item.extractionId,targetVerificationRunId:item.targetVerificationRunId,
          targetGroupId:item.targetGroupId,targetClaimText:item.targetClaimText,sourceId:item.sourceId,kind:item.kind,detailKind:item.detailKind,
          sourceHashMatches:hashMatches,excerptAnchored,sourceStatus:item.sourceStatus,captureId:item.captureId??null,captureVersion:item.captureVersion??null,
          currentCaptureVersion:item.currentCaptureVersion??null,supersededByNewerCapture,
          includedInVerification:snapshotTargetIds.has(item.evidenceId),
          refreshReadiness:item.sourceId?refreshReadiness(item.sourceId):null,
          verifierDisposition:verifierBinding?{accepted:verifierBinding.accepted===true,reason:verifierBinding.reason??"unspecified"}:{accepted:false,reason:"not_recorded_by_this_verification"}};
      });
    return [{groupId:row.groupId,canonicalClaim:row.canonicalClaim,status:row.status,confidence:row.confidence,reasoning:row.reasoning,
      concerns:{humanReviewRequired:factors.humanReviewRequired===true,minimumEvidence:factors.minimumEvidence===true,
        freshnessPassed:factors.freshnessPassed===true,independentSourceCount:Array.isArray(factors.independentIds)?factors.independentIds.length:0,
        freshSourceCount:Array.isArray(factors.freshSourceIds)?factors.freshSourceIds.length:0,
        contradictionDetected:factors.contradiction===true,unresolvedPotentialContradiction:factors.unresolvedPotentialContradiction===true,
        factualVerificationUncertain:factors.factualVerificationUncertain===true,groupingUncertain:factors.groupingUncertain===true,
        coreReasons:factors.coreReasons??factors.originalCoreReasons??[],
        gateBlockers:Array.isArray(gate.gateBlockers)?gate.gateBlockers.filter((item:unknown)=>typeof item==="string"&&item.includes(row.groupId)):[]},
      evidence,targetedEvidence,
      evidenceIntegrityValid:evidence.length>0&&evidence.every(item=>item.source.status==="fetched"&&item.source.hashMatches&&item.source.evidenceAnchored&&item.source.sourceBindingMatches),
      acceptedSupportAvailable:Array.isArray(factors.directSourceIds)&&factors.directSourceIds.length>0,
      review:existing?{eventId:existing.id,reviewId:priorDecision?.reviewId??null,decision:priorDecision?.decision??null,reviewerId:priorDecision?.reviewerId??null,reviewedAt:existing.created_at}:null}];
  });
  return {stageRunId:activeStage?.id??null,verificationRunId:verification.id,verificationRulesVersion:verification.rules_version,verifiedAt:verification.as_of,reviewAvailable:Boolean(activeStage),groups};
}

export function reviewOperatorResearchClaim(db: Database.Database,input:{jobId:string;stageRunId:string;verificationRunId:string;groupId:string;decision:ResearchClaimReviewDecision;rationale:string;supersedesReviewId?:string;operator:OperatorPrincipal}) {
  const rationale=input.rationale.trim();
  if(rationale.length<12||rationale.length>2000)throw new Error("claim_review_rationale_must_be_12_to_2000_characters");
  if(!["accept_for_normal_verification","reject_ambiguous","require_clarification"].includes(input.decision))throw new Error("claim_review_decision_invalid");
  return db.transaction(()=>{
    currentResearchBinding(db,input.jobId,input.stageRunId);
    const packet=getOperatorResearchClaimReviews(db,input.jobId);
    if(packet.stageRunId!==input.stageRunId||packet.verificationRunId!==input.verificationRunId)throw new Error("claim_review_verification_binding_mismatch");
    const group=packet.groups.find(item=>item.groupId===input.groupId);
    if(!group)throw new Error("claim_review_group_not_eligible");
    if(!group.evidenceIntegrityValid)throw new Error("claim_review_source_or_evidence_integrity_invalid");
    const existingRows=db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated' ORDER BY id DESC").all(input.jobId) as Array<{id:number;payload_json:string}>;
    const existing=existingRows.find(row=>{const payload=jsonObject(row.payload_json);return payload.groupId===input.groupId&&payload.verificationRunId===input.verificationRunId;});
    const priorPayload=existing?jsonObject(existing.payload_json):null;
    if(existing&&priorPayload?.decision===input.decision&&priorPayload?.reviewerId===input.operator.id&&priorPayload?.rationale===rationale&&priorPayload?.supersedesReviewId===input.supersedesReviewId)return {eventId:existing.id,decision:input.decision,idempotent:true,verificationChanged:false,stageAdvanced:false};
    if(existing&&(!input.supersedesReviewId||input.supersedesReviewId!==priorPayload?.reviewId))throw new Error("claim_review_decision_already_recorded_for_verification; explicit_current_review_supersession_required");
    if(!existing&&input.supersedesReviewId)throw new Error("claim_review_supersession_target_not_found");
    const claimIds=group.evidence.map(item=>item.claimId).sort();
    const eventId=appendResearchEvent(db,input.jobId,"research_claim_group_human_adjudicated",{
      actor:"operator",operatorId:input.operator.id,reviewId:randomUUID(),reviewerId:input.operator.id,reviewerUsername:input.operator.username,groupId:input.groupId,
      researchStageRunId:input.stageRunId,verificationRunId:input.verificationRunId,decision:input.decision,rationale,
      originalClaimIds:claimIds,...(existing?{supersedesReviewId:priorPayload?.reviewId,supersedesEventId:existing.id,supersededDecision:priorPayload?.decision}:{}),
      effect:input.decision==="reject_ambiguous"?"excluded_from_future_normal_verification_snapshots_only":
        existing?"supersedes_prior_disposition_only; audit_only_normal_verification_requirements_remain":"audit_only_normal_verification_requirements_remain",
    });
    return {eventId,decision:input.decision,idempotent:false,verificationChanged:false,stageAdvanced:false};
  })();
}
