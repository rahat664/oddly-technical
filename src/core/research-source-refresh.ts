import crypto, { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { assertActiveOperator, type OperatorPrincipal } from "../operator/api/auth.js";
import { getJobById } from "../db/jobs.js";
import { hasResearchSourceCaptureSchema } from "../db/research-source-captures-v15.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { inspectResearchExecutionWorkers, type ResearchWorkerInspection } from "../db/operator-research-execution-recovery.js";
import { getActiveAutonomousResearchSourcePolicy, matchAutonomousResearchSourceRule } from "./autonomous-research-source-policy.js";
import { extractReadableText, extractExplicitUpdateDateFromHtml } from "./research-source.js";
import { fetchResearchHtml, type ResearchFetchDependencies } from "./research-fetch.js";

const sha256=(value:string)=>crypto.createHash("sha256").update(value,"utf8").digest("hex");
const activeRefreshes=new Set<string>();
const refreshInstanceId=randomUUID();
const HEX=/^[a-f0-9]{64}$/u;

export type ResearchSourceRefreshRequest={jobId:string;sourceId:string;expectedContentSha256:string;policyId:string;policyVersion:number;
  policySha256:string;requestId:string;rationale:string;confirmation:string;operator:OperatorPrincipal;
  inspectWorkers?:typeof inspectResearchExecutionWorkers;fetchDependencies?:ResearchFetchDependencies;now?:()=>Date};
export type ResearchSourceRefreshReadiness={eligible:boolean;reasons:string[];jobId:string;sourceId:string;url:string|null;
  schemaReady:boolean;policy:{id:string;version:number;sha256:string}|null;currentContentSha256:string|null;
  publicationDate:string|null;updateDate:string|null;updateDateProvenance:string|null;worker:{state:"absent"|"present"|"unknown";processIds:number[]};
  latestOperation:{id:string;status:string;createdAt:string;captureId:string|null}|null;latestCapture:{id:string;version:number;contentSha256:string;responseSha256:string|null;publicationDate:string|null;updateDate:string|null;capturedAt:string}|null};

function currentSource(db:Database.Database,jobId:string,sourceId:string){return db.prepare(`SELECT id,job_id,url,canonical_url,title,publisher,publication_date,fetched_at,http_status,
  content_text,content_sha256,status,metadata_json,content_type,content_bytes FROM research_sources WHERE id=? AND job_id=?`).get(sourceId,jobId) as any;}
function sourceUpdateMetadata(metadataJson:string|null){try{return JSON.parse(metadataJson??"{}").source_update_date??null}catch{return null}}
function sourceRule(db:Database.Database,jobId:string,source:any){
  const active=getActiveAutonomousResearchSourcePolicy(db);if(!active||!source)return null;
  const topic=getJobById(db,jobId)?.topic??"";
  const rule=matchAutonomousResearchSourceRule(active.rules,source.url,topic);
  return rule?{active,rule}:null;
}
function hasActiveResearchOperations(db:Database.Database,jobId:string){
  const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map(row=>row.name));
  if(!["operator_executions","research_discovery_runs","research_verification_runs"].every(name=>tables.has(name)))return true;
  return Boolean(db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND stage='research' AND status IN('queued','executing','running') LIMIT 1").get(jobId))||
    Boolean(db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running' LIMIT 1").get(jobId))||
    Boolean(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running' LIMIT 1").get(jobId));
}
function workerForJob(db:Database.Database,jobId:string,inspect:typeof inspectResearchExecutionWorkers){
  const stage=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string}|undefined;
  return stage?inspect(jobId,stage.id):{state:"unknown" as const,processIds:[]};
}

export function getResearchSourceRefreshReadiness(db:Database.Database,jobId:string,sourceId:string,options:{isAdmin?:boolean;inspectWorkers?:typeof inspectResearchExecutionWorkers}={}):ResearchSourceRefreshReadiness{
  const reasons:string[]=[];const source=currentSource(db,jobId,sourceId);const job=getJobById(db,jobId);
  const schemaReady=hasResearchSourceCaptureSchema(db);if(!schemaReady)reasons.push("additive_research_source_capture_schema_required");
  if(hasActiveResearchOperations(db,jobId))reasons.push("research_worker_schema_unavailable_or_active_operation");
  if(options.isAdmin===false)reasons.push("administrator_required");
  if(!job||job.status!=="running"||job.current_stage!=="research")reasons.push("job_not_at_research");
  if(!source||source.status!=="fetched"||typeof source.content_text!=="string"||!source.content_sha256)reasons.push("source_not_fetched");
  else if(sha256(source.content_text)!==source.content_sha256)reasons.push("current_source_content_hash_invalid");
  const binding=source?sourceRule(db,jobId,source):null;
  if(!binding)reasons.push("source_not_authorized_by_exact_active_policy_rule");
  const worker=workerForJob(db,jobId,options.inspectWorkers??inspectResearchExecutionWorkers);
  if(worker.state==="present")reasons.push("active_research_worker");else if(worker.state==="unknown")reasons.push("research_worker_state_unknown");
  if(hasActiveResearchOperations(db,jobId))reasons.push("active_research_discovery_or_verification");
  if(schemaReady&&db.prepare("SELECT 1 FROM research_source_refresh_operations WHERE job_id=? AND status='running' LIMIT 1").get(jobId))reasons.push("source_refresh_already_running");
  const metadata=sourceUpdateMetadata(source?.metadata_json??null);
  const latestOperation=schemaReady?db.prepare("SELECT id,status,created_at AS createdAt,result_capture_id AS captureId FROM research_source_refresh_operations WHERE job_id=? AND source_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(jobId,sourceId) as any:null;
  const latestCapture=schemaReady?db.prepare(`SELECT id,version,content_sha256 AS contentSha256,response_sha256 AS responseSha256,
      publication_date AS publicationDate,update_date AS updateDate,created_at AS capturedAt
    FROM research_source_captures WHERE job_id=? AND source_id=? ORDER BY version DESC LIMIT 1`).get(jobId,sourceId) as any:null;
  if(source&&latestCapture&&latestCapture.contentSha256!==source.content_sha256)reasons.push("current_source_pointer_does_not_match_latest_immutable_capture");
  return {eligible:reasons.length===0,reasons,jobId,sourceId,url:source?.url??null,schemaReady,
    policy:binding?{id:binding.active.policyId,version:binding.active.policyVersion,sha256:binding.active.policySha256}:null,
    currentContentSha256:source?.content_sha256??null,publicationDate:source?.publication_date??null,
    updateDate:typeof metadata?.date==="string"?metadata.date:null,updateDateProvenance:typeof metadata?.kind==="string"?metadata.kind:null,
    worker,latestOperation:latestOperation?{id:latestOperation.id,status:latestOperation.status,createdAt:latestOperation.createdAt,captureId:latestOperation.captureId}:null,
    latestCapture:latestCapture??null};
}

function operationMatches(row:any,input:ResearchSourceRefreshRequest){return row.job_id===input.jobId&&row.source_id===input.sourceId&&
  row.expected_content_sha256===input.expectedContentSha256&&row.policy_id===input.policyId&&row.policy_version===input.policyVersion&&
  row.policy_sha256===input.policySha256&&row.operator_id===input.operator.id;}
function sanitizeError(error:unknown):string{
  const raw=error instanceof Error?error.message:"source_refresh_failed";
  if(/Research (?:HTTP status \d+|source contains too little readable text|Content-Length exceeds response limit|streaming response exceeds size limit|response has no body|redirect limit exceeded|policy document redirects|robots policy disallows automated access|robots policy specifies a crawl delay)/i.test(raw))return raw.slice(0,100);
  if(/Unsafe|unsafe|not permitted|HTTPS|content type|content encoding|DNS|redirect|timeout|aborted/i.test(raw))return "source_refresh_security_or_transport_rejected";
  return "source_refresh_failed";
}

export async function refreshAuthorizedResearchSource(db:Database.Database,input:ResearchSourceRefreshRequest){
  assertActiveOperator(db,input.operator);
  if(!HEX.test(input.expectedContentSha256)||!HEX.test(input.policySha256)||!Number.isInteger(input.policyVersion)||input.policyVersion<1||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(input.requestId)||input.confirmation!=="REFRESH EXACT RESEARCH SOURCE"||input.rationale.trim().length<12)
    throw new Error("source_refresh_confirmation_or_binding_invalid");
  if(!hasResearchSourceCaptureSchema(db))throw new Error("research_source_capture_schema_required");

  const prior=db.prepare("SELECT * FROM research_source_refresh_operations WHERE request_id=?").get(input.requestId) as any;
  if(prior){if(!operationMatches(prior,input))throw new Error("source_refresh_idempotency_key_binding_mismatch");
    if(prior.status==="running")throw new Error("source_refresh_already_running");
    if(prior.status!=="succeeded"&&prior.status!=="unchanged")throw new Error("source_refresh_prior_attempt_terminal_without_capture");
    let saved:any;try{saved=JSON.parse(prior.result_json??"")}catch{throw new Error("source_refresh_prior_result_unavailable")}
    if(!saved||saved.operationId!==prior.id||saved.captureId!==prior.result_capture_id)throw new Error("source_refresh_prior_result_binding_invalid");
    return {...saved,idempotent:true};}

  const source=currentSource(db,input.jobId,input.sourceId);const job=getJobById(db,input.jobId);
  if(!job||job.status!=="running"||job.current_stage!=="research")throw new Error("source_refresh_job_not_at_research");
  if(!source||source.status!=="fetched"||typeof source.content_text!=="string"||source.content_sha256!==input.expectedContentSha256||sha256(source.content_text)!==source.content_sha256)
    throw new Error("source_refresh_stale_or_invalid_source_hash");
  const active=getActiveAutonomousResearchSourcePolicy(db);
  if(!active||active.policyId!==input.policyId||active.policyVersion!==input.policyVersion||active.policySha256!==input.policySha256)
    throw new Error("source_refresh_active_policy_binding_mismatch");
  const topic=job.topic;const url=source.url;
  if(!matchAutonomousResearchSourceRule(active.rules,url,topic))throw new Error("source_refresh_requires_exact_policy_authorization");
  const inspect=input.inspectWorkers??inspectResearchExecutionWorkers;const worker=workerForJob(db,input.jobId,inspect);
  if(worker.state!=="absent")throw new Error(worker.state==="present"?"source_refresh_active_research_worker":"source_refresh_worker_state_unknown");
  if(hasActiveResearchOperations(db,input.jobId))throw new Error("source_refresh_worker_schema_unavailable_or_active_operation");
  const running=db.prepare("SELECT id,worker_pid,worker_instance_id FROM research_source_refresh_operations WHERE job_id=? AND status='running' LIMIT 1").get(input.jobId) as any;
  if(running){
    const sameProcess=running.worker_instance_id===refreshInstanceId&&activeRefreshes.has(running.id);
    const priorPidAlive=Number.isInteger(running.worker_pid)&&(()=>{try{process.kill(running.worker_pid,0);return true}catch{return false}})();
    if(sameProcess||priorPidAlive)throw new Error("source_refresh_already_running");
    // A stale reservation from a process that is no longer alive is explicitly
    // finalized as interrupted before this separately confirmed request reserves.
    const interruptedAt=(input.now?.()??new Date()).toISOString();
    db.transaction(()=>{
      db.prepare("UPDATE research_source_refresh_operations SET status='interrupted',finished_at=?,error_code='worker_process_ended' WHERE id=? AND status='running'").run(interruptedAt,running.id);
      appendResearchEvent(db,input.jobId,"research_source_refresh_interrupted",{operationId:running.id,sourceId:input.sourceId,reason:"worker_process_ended"});
    }).immediate();
  }

  const id=randomUUID(),now=(input.now?.()??new Date()).toISOString();
  db.transaction(()=>{
    assertActiveOperator(db,input.operator);
    const latest=currentSource(db,input.jobId,input.sourceId);const latestPolicy=getActiveAutonomousResearchSourcePolicy(db);
    if(!latest||latest.status!=="fetched"||latest.content_sha256!==input.expectedContentSha256||sha256(latest.content_text??"")!==latest.content_sha256)
      throw new Error("source_refresh_stale_or_invalid_source_hash");
    if(!latestPolicy||latestPolicy.policyId!==input.policyId||latestPolicy.policyVersion!==input.policyVersion||latestPolicy.policySha256!==input.policySha256||
      !matchAutonomousResearchSourceRule(latestPolicy.rules,latest.url,job.topic))throw new Error("source_refresh_active_policy_binding_mismatch");
    if(hasActiveResearchOperations(db,input.jobId)||db.prepare("SELECT 1 FROM research_source_refresh_operations WHERE job_id=? AND status='running'").get(input.jobId))
      throw new Error("source_refresh_conflicting_worker");
    db.prepare(`INSERT INTO research_source_refresh_operations(id,request_id,job_id,source_id,expected_content_sha256,policy_id,policy_version,policy_sha256,
      operator_id,rationale,source_url,worker_pid,worker_instance_id,status,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'running',?)`).run(id,input.requestId,input.jobId,input.sourceId,input.expectedContentSha256,input.policyId,
        input.policyVersion,input.policySha256,input.operator.id,input.rationale.trim(),url,process.pid,refreshInstanceId,now);
    appendResearchEvent(db,input.jobId,"research_source_refresh_reserved",{operationId:id,requestId:input.requestId,sourceId:input.sourceId,
      sourceUrl:url,expectedContentSha256:input.expectedContentSha256,policyId:input.policyId,policyVersion:input.policyVersion,
      policySha256:input.policySha256,operatorId:input.operator.id,rationale:input.rationale.trim(),sourceIdentityPreserved:true});
  }).immediate();
  activeRefreshes.add(id);
  try{
    const exactPermission=(raw:string)=>{
      try{const target=new URL(raw);const allowed=Boolean(matchAutonomousResearchSourceRule(active.rules,target.href,topic));
        return {status:allowed?"allowed" as const:"blocked_by_policy" as const,reason:allowed?"exact_active_source_policy_rule":"redirect_target_not_exactly_authorized"};}
      catch{return {status:"blocked_by_policy" as const,reason:"invalid_redirect_target"};}
    };
    const fetched=await fetchResearchHtml(url,{...input.fetchDependencies,permission:exactPermission,enforceRobots:true});
    if(!matchAutonomousResearchSourceRule(active.rules,fetched.canonicalUrl,topic))throw new Error("source_refresh_final_url_not_exactly_authorized");
    const extracted=extractReadableText(fetched.html);if(extracted.text.length<200)throw new Error("Source contains too little readable text");
    const contentHash=sha256(extracted.text),responseHash=sha256(fetched.html);
    const update=extractExplicitUpdateDateFromHtml(fetched.html);
    const updateMeta=update?{date:update.date,kind:update.provenance,sourceContentSha256:contentHash,sourceResponseSha256:responseHash}:null;
    const beforeMeta=JSON.parse(source.metadata_json??"{}");const oldUpdate=beforeMeta.source_update_date??null;const preservedMeta={...beforeMeta};delete preservedMeta.source_update_date;
    const metadata={...preservedMeta,origin_urls:extracted.originUrls,publication_date_provenance:extracted.publicationDateProvenance,
      ...(updateMeta?{source_update_date:updateMeta}:{})};
    const datesAndMetadataUnchanged=source.publication_date===extracted.publicationDate&&source.title===extracted.title&&source.publisher===extracted.publisher&&
      (oldUpdate?.date??null)===(updateMeta?.date??null)&&(oldUpdate?.kind??null)===(updateMeta?.kind??null)&&
      source.canonical_url===fetched.canonicalUrl&&source.content_type===fetched.contentType&&
      JSON.stringify(beforeMeta.publication_date_provenance??null)===JSON.stringify(extracted.publicationDateProvenance??null)&&
      JSON.stringify(beforeMeta.origin_urls??[])===JSON.stringify(extracted.originUrls);
    const contentUnchanged=source.content_sha256===contentHash;
    const outcome=contentUnchanged&&datesAndMetadataUnchanged?"unchanged":"succeeded";
    const finishedAt=(input.now?.()??new Date()).toISOString();let captureId="";let version=0;let savedResult:any;
    db.transaction(()=>{
      assertActiveOperator(db,input.operator);
      const latest=currentSource(db,input.jobId,input.sourceId);const currentPolicy=getActiveAutonomousResearchSourcePolicy(db);
      if(!latest||latest.status!=="fetched"||latest.content_sha256!==input.expectedContentSha256||sha256(latest.content_text??"")!==latest.content_sha256)
        throw new Error("source_refresh_source_changed_during_fetch");
      if(!currentPolicy||currentPolicy.policyId!==input.policyId||currentPolicy.policyVersion!==input.policyVersion||currentPolicy.policySha256!==input.policySha256||
          !matchAutonomousResearchSourceRule(currentPolicy.rules,fetched.canonicalUrl,topic))throw new Error("source_refresh_policy_changed_during_fetch");
      const finalWorker=workerForJob(db,input.jobId,inspect);
      if(finalWorker.state!=="absent")throw new Error(finalWorker.state==="present"?"source_refresh_active_research_worker":"source_refresh_worker_state_unknown");
      if(hasActiveResearchOperations(db,input.jobId))
        throw new Error("source_refresh_research_started_during_fetch");
      const max=(db.prepare("SELECT MAX(version) AS version FROM research_source_captures WHERE job_id=? AND source_id=?").get(input.jobId,input.sourceId) as {version:number|null}).version;
      version=(max??0)+1;
      if(max===null){
        const oldMeta=JSON.parse(source.metadata_json??"{}");const oldDate=oldMeta.source_update_date??null;
        const oldPubProv=oldMeta.publication_date_provenance??null;
        db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,url,canonical_url,title,publisher,publication_date,
          publication_date_provenance_json,update_date,update_date_provenance_json,fetched_at,http_status,content_type,content_bytes,content_text,content_sha256,response_sha256,metadata_json)
          VALUES(?,?,?,1,'legacy_snapshot',?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`).run(randomUUID(),input.jobId,input.sourceId,source.url,source.canonical_url,
          source.title,source.publisher,source.publication_date,oldPubProv?JSON.stringify(oldPubProv):null,oldDate?.date??null,oldDate?JSON.stringify(oldDate):null,
          source.fetched_at,source.http_status,source.content_type,source.content_bytes??Buffer.byteLength(source.content_text,"utf8"),source.content_text,source.content_sha256,source.metadata_json??"{}");
          version=2;
      }
      captureId=randomUUID();
      db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,refresh_operation_id,url,canonical_url,title,publisher,publication_date,
        publication_date_provenance_json,update_date,update_date_provenance_json,fetched_at,http_status,content_type,content_bytes,content_text,content_sha256,response_sha256,metadata_json)
        VALUES(?,?,?,?,'authorized_refresh',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(captureId,input.jobId,input.sourceId,version,id,source.url,fetched.canonicalUrl,
          extracted.title,extracted.publisher,extracted.publicationDate,extracted.publicationDateProvenance?JSON.stringify(extracted.publicationDateProvenance):null,
          update?.date??null,updateMeta?JSON.stringify(updateMeta):null,finishedAt,fetched.httpStatus,fetched.contentType,fetched.contentBytes,extracted.text,contentHash,responseHash,JSON.stringify(metadata));
      db.prepare(`UPDATE research_sources SET canonical_url=?,title=?,publisher=?,publication_date=?,content_type=?,content_bytes=?,metadata_json=?,fetched_at=?,http_status=?,
        content_text=?,content_sha256=?,status='fetched' WHERE id=? AND job_id=?`).run(fetched.canonicalUrl,extracted.title,extracted.publisher,extracted.publicationDate,
          fetched.contentType,fetched.contentBytes,JSON.stringify(metadata),finishedAt,fetched.httpStatus,extracted.text,contentHash,input.sourceId,input.jobId);
      savedResult={operationId:id,status:outcome,captureId,captureVersion:version,sourceId:input.sourceId,url,policyId:input.policyId,policyVersion:input.policyVersion,
        policySha256:input.policySha256,beforeContentSha256:input.expectedContentSha256,afterContentSha256:contentHash,responseSha256:responseHash,
        contentChanged:!contentUnchanged,metadataChanged:!datesAndMetadataUnchanged,publicationDate:extracted.publicationDate,
        publicationDateProvenance:extracted.publicationDateProvenance??null,updateDate:update?.date??null,updateDateProvenance:update?.provenance??null,
        verificationPerformed:false,idempotent:false};
      db.prepare(`UPDATE research_source_refresh_operations SET status=?,result_capture_id=?,result_json=?,before_content_sha256=?,after_content_sha256=?,finished_at=? WHERE id=? AND status='running'`)
        .run(outcome,captureId,JSON.stringify(savedResult),input.expectedContentSha256,contentHash,finishedAt,id);
      appendResearchEvent(db,input.jobId,"research_source_refresh_completed",{operationId:id,captureId,sourceId:input.sourceId,sourceUrl:url,
        version,policyId:input.policyId,policyVersion:input.policyVersion,policySha256:input.policySha256,
        beforeContentSha256:input.expectedContentSha256,afterContentSha256:contentHash,responseSha256:responseHash,
        publicationDate:extracted.publicationDate,publicationDateProvenance:extracted.publicationDateProvenance,
        updateDate:update?.date??null,updateDateProvenance:update?.provenance??null,result:outcome,sourceIdentityPreserved:true,
        independentOriginCountIncremented:false,verificationPerformed:false});
    }).immediate();
    return savedResult;
  }catch(error){
    const code=sanitizeError(error),finishedAt=(input.now?.()??new Date()).toISOString();
    db.transaction(()=>{
      db.prepare("UPDATE research_source_refresh_operations SET status='failed',error_code=?,finished_at=? WHERE id=? AND status='running'").run(code,finishedAt,id);
      appendResearchEvent(db,input.jobId,"research_source_refresh_failed",{operationId:id,sourceId:input.sourceId,policyId:input.policyId,
        policyVersion:input.policyVersion,policySha256:input.policySha256,errorCode:code,sourceContentUnchanged:true});
    }).immediate();
    throw new Error(code);
  }finally{activeRefreshes.delete(id);}
}
