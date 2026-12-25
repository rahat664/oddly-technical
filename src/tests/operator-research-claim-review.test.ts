import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";
import { createOperatorServer } from "../operator/api/server.js";
import { bootstrapLocalAdministrator, initializeOperatorAuthSchema } from "../operator/api/auth.js";
import { humanRejectedClaimIds } from "../core/verify-research.js";
import { createResearchSourceCaptureSchemaV15 } from "../db/research-source-captures-v15.js";

const ORIGIN="http://127.0.0.1:5173", PASSWORD="isolated research-review operator password";
const hash=(text:string)=>createHash("sha256").update(text,"utf8").digest("hex");
async function fixture(options:{badSource?:boolean;badExcerpt?:boolean;badExtractionBinding?:boolean;badClassificationBinding?:boolean;missingSupportingRelation?:boolean;supersededCapture?:boolean;corruptHistoricalCapture?:boolean}={}){
 const db=new Database(":memory:");initializeSchema(db);if(options.supersededCapture||options.corruptHistoricalCapture)createResearchSourceCaptureSchemaV15(db);initializeOperatorAuthSchema(db);const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Battery estimate TEST_ONLY"});
 db.prepare("UPDATE jobs SET status='running',current_stage='research' WHERE id=?").run(job.id);
 const stageRunId="a274ff50-426c-4b02-941e-07e1da29a45a",verificationRunId="d609dff2-e720-44a9-9e3c-ec30a365d2dd";
 db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(?,?,'research','running',1,?)").run(stageRunId,job.id,new Date().toISOString());
 db.prepare(`INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,model,prompt_version,as_of,input_sha256,summary_json,started_at)
  VALUES(?,?,'running','test-policy','{}','test-rules','mocked-test-only','test-prompt',?,'input-hash',?, ?)`)
  .run(verificationRunId,job.id,new Date().toISOString(),JSON.stringify({gateBlockers:["human_review_required"]}),new Date().toISOString());
 const claims=[] as Array<{groupId:string;claimId:string;sourceId:string;claimText:string}>;
 for(let i=0;i<2;i++){
  const sourceId=`source-${i}`,extractionId=`extraction-${i}`,claimId=`claim-${i}`,groupId=`claim-group:test-${i}`;
  const excerpt=i===0?"Battery runtime can decrease as the battery ages.":"The battery-level indicator may show battery capacity differently.";
  const content=`Test source ${i}. ${excerpt} End.`;const contentHash=hash(content);
  db.prepare(`INSERT INTO research_sources(id,job_id,url,canonical_url,title,source_type,fetched_at,http_status,content_text,content_sha256,status,metadata_json,domain,publisher,source_tier,freshness_class,content_type,content_bytes)
   VALUES(?,?,?,?,?,'web',?,200,?,?,?,'{}','example.test','Test Publisher','B','slowly_changing','text/html',?)`)
   .run(sourceId,job.id,`https://example.test/${i}`,`https://example.test/${i}`,`Test evidence ${i}`,new Date().toISOString(),content,options.badSource&&i===0?"0".repeat(64):contentHash,"fetched",Buffer.byteLength(content));
  if((options.supersededCapture||options.corruptHistoricalCapture)&&i===0){
   const historicalText=options.corruptHistoricalCapture?`${content} altered after capture`:content;
   db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,url,content_bytes,content_text,content_sha256,metadata_json,created_at)
    VALUES(?,?,?,1,'legacy_snapshot',?,?,?,?,'{}',?)`).run(`capture-old-${i}`,job.id,sourceId,`https://example.test/${i}`,Buffer.byteLength(historicalText),historicalText,contentHash,new Date().toISOString());
   if(options.supersededCapture){const refreshed=`${content} Refreshed source revision with newly added context.`;const refreshedHash=hash(refreshed);
    db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,url,response_sha256,content_bytes,content_text,content_sha256,metadata_json,created_at)
     VALUES(?,?,?,2,'initial_fetch',?,?,?, ?,?,'{}',?)`).run(`capture-new-${i}`,job.id,sourceId,`https://example.test/${i}`,"a".repeat(64),Buffer.byteLength(refreshed),refreshed,refreshedHash,new Date().toISOString());
    db.prepare("UPDATE research_sources SET content_text=?,content_sha256=?,content_bytes=? WHERE id=?").run(refreshed,refreshedHash,Buffer.byteLength(refreshed),sourceId);
   }
  }
  db.prepare("INSERT INTO research_claim_extractions(id,job_id,source_id,source_sha256,status,prompt_version,started_at) VALUES(?,?,?,?,'running','test',?)")
   .run(extractionId,job.id,sourceId,options.badExtractionBinding&&i===0?"f".repeat(64):contentHash,new Date().toISOString());
  db.prepare("INSERT INTO research_claims(id,job_id,source_id,extraction_id,claim_text,evidence_text,importance,confidence,evidence_verified,claim_type,verification_status) VALUES(?,?,?,?,?,?,5,80,1,'factual','unverified')")
   .run(claimId,job.id,sourceId,extractionId,excerpt,options.badExcerpt&&i===0?"This fabricated excerpt is not in the source.":excerpt);
  db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at=? WHERE id=?").run(new Date().toISOString(),extractionId);
  const classId=`class-${i}`;
  db.prepare(`INSERT INTO research_source_classifications(id,run_id,job_id,source_id,source_sha256,publisher,source_tier,freshness_class,confidence,reasoning,factors_json)
   VALUES(?,?,?,?,?,'Test Publisher',NULL,'slowly_changing',40,'TEST_ONLY classification','{}')`)
   .run(classId,verificationRunId,job.id,sourceId,options.badClassificationBinding&&i===0?"e".repeat(64):contentHash);
  db.prepare(`INSERT INTO research_claim_classifications(run_id,claim_id,source_classification_id,claim_type,importance,independent_required,freshness_matters,numerical_required,factors_json)
   VALUES(?,?,?,'factual',5,0,1,0,'{}')`).run(verificationRunId,claimId,classId);
  const factors={isCore:true,humanReviewRequired:true,minimumEvidence:false,freshnessPassed:false,independentIds:[],groupingUncertain:i===0,coreReasons:["high_importance_topic_relevant"]};
  db.prepare("INSERT INTO research_claim_groups(id,job_id,canonical_claim_text) VALUES(?,?,?)").run(groupId,job.id,excerpt);
  db.prepare("INSERT INTO research_claim_group_verifications(run_id,group_id,job_id,verification_status,confidence,reasoning,factors_json) VALUES(?,?,?,'unverified',20,?,?)")
   .run(verificationRunId,groupId,job.id,"Policy minimum evidence not met. No independent origins; freshness missing or stale.",JSON.stringify(factors));
  db.prepare("INSERT INTO research_claim_group_members(run_id,group_id,claim_id) VALUES(?,?,?)").run(verificationRunId,groupId,claimId);
  if(!(options.missingSupportingRelation&&i===0))db.prepare("INSERT INTO research_claim_group_sources(run_id,group_id,source_id,role) VALUES(?,?,?,'supporting')").run(verificationRunId,groupId,sourceId);
  claims.push({groupId,claimId,sourceId,claimText:excerpt});
 }
 db.prepare("UPDATE research_verification_runs SET status='completed',finished_at=? WHERE id=?").run(new Date().toISOString(),verificationRunId);
 const discoveryId="0b9b02f5-1887-4410-8321-d70da9494c7e";db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json,result_json,finished_at) VALUES(?,?,?,'completed','{}',?,?)").run(discoveryId,job.id,stageRunId,JSON.stringify({runId:discoveryId,verificationRunId}),new Date().toISOString());
 const principal=await bootstrapLocalAdministrator(db,"review.operator",PASSWORD);
 const server=createOperatorServer(db,{actionsEnabled:true,writableDb:db,expectedOrigin:ORIGIN});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 return {db,job,stageRunId,verificationRunId,claims,principal,server,base:`http://127.0.0.1:${(server.address() as {port:number}).port}`};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function close(f:Fixture){await new Promise<void>(resolve=>f.server.close(()=>resolve()));f.db.close();}
async function req(f:Fixture,url:string,body?:unknown,headers:Record<string,string>={}){const response=await fetch(f.base+url,{method:body===undefined?"GET":"POST",headers:body===undefined?headers:{Origin:ORIGIN,"Content-Type":"application/json",...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,body:await response.json() as any};}
async function authenticated(f:Fixture){const r=await fetch(f.base+"/api/auth/login",{method:"POST",headers:{Origin:ORIGIN,"Content-Type":"application/json"},body:JSON.stringify({username:"review.operator",password:PASSWORD})});const payload=await r.json() as any;return {Cookie:r.headers.get("set-cookie")!.split(";")[0]!,"X-CSRF-Token":payload.csrfToken};}

test("authenticated Operator can inspect exact persisted claim evidence while anonymous inspection is rejected",async()=>{const f=await fixture();try{assert.equal((await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`)).status,401);const headers=await authenticated(f);const response=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});assert.equal(response.status,200);assert.equal(response.body.groups.length,2);assert.deepEqual(response.body.groups.map((x:any)=>x.groupId),f.claims.map(x=>x.groupId));for(const group of response.body.groups){assert.equal(group.status,"unverified");assert.equal(group.confidence,20);assert.equal(group.evidenceIntegrityValid,true);assert.equal(group.evidence[0].evidenceExcerpt,f.claims.find(x=>x.groupId===group.groupId)!.claimText);assert.equal(group.concerns.minimumEvidence,false);assert.equal(group.concerns.freshnessPassed,false);}}finally{await close(f);}});

test("failed research stage still shows its linked verifier blockers read-only and refuses stale review writes",async()=>{const f=await fixture();try{
 f.db.prepare("UPDATE stage_runs SET status='failed',finished_at=? WHERE id=?").run(new Date().toISOString(),f.stageRunId);f.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(f.job.id);
 const headers=await authenticated(f);const packet=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});assert.equal(packet.status,200);assert.equal(packet.body.stageRunId,null);assert.equal(packet.body.reviewAvailable,false);assert.equal(packet.body.groups.length,2);
 const group=f.claims[0]!;const action=await req(f,`/api/actions/jobs/${f.job.id}/research-claim-review`,{stageRunId:f.stageRunId,verificationRunId:f.verificationRunId,groupId:group.groupId,decision:"accept_for_normal_verification",rationale:"Do not allow a stale stage review."},headers);assert.equal(action.status,409);
 }finally{await close(f);}});

test("research claim review requires authentication, CSRF, exact binding, valid sources, and immutable idempotent attribution",async()=>{const f=await fixture();try{const group=f.claims[0]!;const route=`/api/actions/jobs/${f.job.id}/research-claim-review`;const body={stageRunId:f.stageRunId,verificationRunId:f.verificationRunId,groupId:group.groupId,decision:"accept_for_normal_verification",rationale:"Evidence is relevant to the claim but still requires normal verification."};
 assert.equal((await req(f,route,body)).status,401);const headers=await authenticated(f);assert.equal((await req(f,route,body,{Cookie:headers.Cookie})).status,403);
 assert.equal((await req(f,route,{...body,reviewerId:"spoofed"},headers)).status,409);
 const accepted=await req(f,route,body,headers);assert.equal(accepted.status,200);assert.equal(accepted.body.verificationChanged,false);assert.equal(accepted.body.stageAdvanced,false);
 const again=await req(f,route,body,headers);assert.equal(again.status,200);assert.equal(again.body.idempotent,true);
 assert.equal((await req(f,route,{...body,decision:"reject_ambiguous"},headers)).status,409);
 const row=f.db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").get(f.job.id) as {payload_json:string};const audit=JSON.parse(row.payload_json);assert.equal(audit.operatorId,f.principal.id);assert.equal(audit.reviewerId,f.principal.id);assert.equal(audit.actor,"operator");
 assert.equal((f.db.prepare("SELECT verification_status FROM research_claim_group_verifications WHERE run_id=? AND group_id=?").get(f.verificationRunId,group.groupId) as any).verification_status,"unverified");assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(f.job.id) as any).current_stage,"research");
 assert.deepEqual(humanRejectedClaimIds(f.db,f.job.id),[]);
 }finally{await close(f);}});

test("authenticated corrective disposition supersedes by append-only event and preserves the original decision",async()=>{const f=await fixture();try{const group=f.claims[0]!;const headers=await authenticated(f);const route=`/api/actions/jobs/${f.job.id}/research-claim-review`;const base={stageRunId:f.stageRunId,verificationRunId:f.verificationRunId,groupId:group.groupId};
 const original=await req(f,route,{...base,decision:"accept_for_normal_verification",rationale:"Original disposition, retained for audit history."},headers);assert.equal(original.status,200);
 const packetBefore=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});const prior=packetBefore.body.groups[0].review;assert.equal(prior.decision,"accept_for_normal_verification");
 const correction={...base,decision:"require_clarification",rationale:"Correct the accidental choice; more evidence is required.",supersedesReviewId:prior.reviewId};
 assert.equal((await req(f,route,{...correction,supersedesReviewId:undefined},headers)).status,409);
 const corrected=await req(f,route,correction,headers);assert.equal(corrected.status,200);assert.equal(corrected.body.verificationChanged,false);assert.equal(corrected.body.stageAdvanced,false);assert.equal((await req(f,route,correction,headers)).body.idempotent,true);
 const rows=f.db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated' ORDER BY id").all(f.job.id) as Array<{id:number;payload_json:string}>;assert.equal(rows.length,2);const old=JSON.parse(rows[0]!.payload_json),next=JSON.parse(rows[1]!.payload_json);assert.equal(old.decision,"accept_for_normal_verification");assert.equal(next.decision,"require_clarification");assert.equal(next.supersedesReviewId,old.reviewId);assert.equal(next.supersedesEventId,rows[0]!.id);
 const packetAfter=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});assert.equal(packetAfter.body.groups[0].review.decision,"require_clarification");assert.equal(packetAfter.body.groups[0].review.eventId,rows[1]!.id);
 assert.equal((f.db.prepare("SELECT verification_status FROM research_claim_group_verifications WHERE run_id=? AND group_id=?").get(f.verificationRunId,group.groupId) as any).verification_status,"unverified");assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(f.job.id) as any).current_stage,"research");assert.deepEqual(humanRejectedClaimIds(f.db,f.job.id),[]);
 }finally{await close(f);}});

test("explicit rejection is job scoped and affects only the reviewed claim in future snapshots",async()=>{const f=await fixture();try{const group=f.claims[1]!;const headers=await authenticated(f);const route=`/api/actions/jobs/${f.job.id}/research-claim-review`;const body={stageRunId:f.stageRunId,verificationRunId:f.verificationRunId,groupId:group.groupId,decision:"reject_ambiguous",rationale:"The supplied passage is too narrow for this generalized claim."};
 assert.equal((await req(f,`/api/actions/jobs/${createJob(f.db,{brandId:"other",contentType:"short",topic:"Other"}).id}/research-claim-review`,body,headers)).status,409);
 assert.equal((await req(f,route,{...body,stageRunId:"00000000-0000-4000-8000-000000000000"},headers)).status,409);
 assert.equal((await req(f,route,body,headers)).status,200);assert.deepEqual(humanRejectedClaimIds(f.db,f.job.id),[group.claimId]);
 }finally{await close(f);}});

 test("claim review refuses missing or hash-mismatched source evidence",async()=>{const f=await fixture({badSource:true});try{const group=f.claims[0]!;const headers=await authenticated(f);const packet=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});const item=packet.body.groups.find((x:any)=>x.groupId===group.groupId);assert.equal(item.evidenceIntegrityValid,false);const body={stageRunId:f.stageRunId,verificationRunId:f.verificationRunId,groupId:group.groupId,decision:"accept_for_normal_verification",rationale:"Review cannot proceed with a mismatched stored source hash."};const result=await req(f,`/api/actions/jobs/${f.job.id}/research-claim-review`,body,headers);assert.equal(result.status,409);assert.match(result.body.error.message,/integrity_invalid/);assert.equal((f.db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").get(f.job.id) as {n:number}).n,0);}finally{await close(f);}});

test("intact source and excerpt with no verifier support relation reports a support gap, not data corruption",async()=>{const f=await fixture({missingSupportingRelation:true});try{
 const group=f.claims[0]!;const headers=await authenticated(f);const packet=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});
 const item=packet.body.groups.find((x:any)=>x.groupId===group.groupId);assert.equal(item.evidenceIntegrityValid,true);
 assert.equal(item.acceptedSupportAvailable,false);assert.equal(item.evidence[0].source.hashMatches,true);assert.equal(item.evidence[0].source.evidenceAnchored,true);
 assert.equal(item.evidence[0].source.sourceBindingMatches,true);assert.equal(item.evidence[0].source.verifierSupportingRelation,false);
 const body={stageRunId:f.stageRunId,verificationRunId:f.verificationRunId,groupId:group.groupId,decision:"accept_for_normal_verification",rationale:"Record for ordinary verification only; this is not evidence or approval."};
 assert.equal((await req(f,`/api/actions/jobs/${f.job.id}/research-claim-review`,body,headers)).status,200,
   "audit-only disposition remains possible with intact provenance; verification gates remain unchanged");
 assert.equal((f.db.prepare("SELECT verification_status FROM research_claim_group_verifications WHERE run_id=? AND group_id=?").get(f.verificationRunId,group.groupId) as any).verification_status,"unverified");
 }finally{await close(f);}});

test("historical claim bindings validate against their immutable capture and are marked superseded by a newer capture",async()=>{const f=await fixture({supersededCapture:true});try{
 const group=f.claims[0]!;const headers=await authenticated(f);const packet=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});
 const item=packet.body.groups.find((x:any)=>x.groupId===group.groupId);const source=item.evidence[0].source;
 assert.equal(item.evidenceIntegrityValid,true,"historical integrity is evaluated against capture v1");assert.equal(source.captureVersion,1);assert.equal(source.currentCaptureVersion,2);
 assert.equal(source.hashMatches,true);assert.equal(source.evidenceAnchored,true);assert.equal(source.extractionHashMatches,true);assert.equal(source.classificationHashMatches,true);
 assert.equal(source.currentSourceHashMatches,true);assert.equal(source.currentCaptureMatches,false);assert.equal(source.currentSourceMatchesLatestCapture,true);assert.equal(source.supersededByNewerCapture,true);
 assert.equal(source.verifierSupportingRelation,true);assert.equal(item.acceptedSupportAvailable,false,"fixture gate has no direct-source support summary");
 const review={stageRunId:f.stageRunId,verificationRunId:f.verificationRunId,groupId:group.groupId,decision:"accept_for_normal_verification",rationale:"Disposition is not verification and the historical snapshot is superseded."};
 const recorded=await req(f,`/api/actions/jobs/${f.job.id}/research-claim-review`,review,headers);assert.equal(recorded.status,200);
 assert.equal((f.db.prepare("SELECT verification_status FROM research_claim_group_verifications WHERE run_id=? AND group_id=?").get(f.verificationRunId,group.groupId) as any).verification_status,"unverified");
 assert.equal((f.db.prepare("SELECT content_sha256 FROM research_sources WHERE id=?").get(group.sourceId) as any).content_sha256,source.currentSourceSha256);
 }finally{await close(f);}});

test("historical targeted evidence is anchored to its original capture and separately marked superseded",async()=>{const f=await fixture({supersededCapture:true});try{
 const group=f.claims[0]!;const claim=f.db.prepare("SELECT extraction_id,evidence_text FROM research_claims WHERE id=?").get(group.claimId) as {extraction_id:string;evidence_text:string};
 const extraction=f.db.prepare("SELECT source_sha256 FROM research_claim_extractions WHERE id=?").get(claim.extraction_id) as {source_sha256:string};
 const discovery=f.db.prepare("SELECT id FROM research_discovery_runs WHERE job_id=?").get(f.job.id) as {id:string};
 // This fixture is historical and terminal; temporarily bypass only the write-time
 // active-run guards inside the disposable test database to model persisted history.
 f.db.exec("DROP TRIGGER targeted_attempt_running; DROP TRIGGER targeted_evidence_running");
 f.db.prepare(`INSERT INTO research_targeted_extractions(extraction_id,research_run_id,target_verification_run_id,target_group_id,target_claim_text,purpose,source_id,source_sha256,trigger_kind)
   VALUES(?,?,?, ?,?,'historical projection regression',?,?, 'test_fixture')`).run(claim.extraction_id,discovery.id,f.verificationRunId,group.groupId,group.claimText,group.sourceId,extraction.source_sha256);
 const historicalText=f.db.prepare("SELECT content_text FROM research_source_captures WHERE source_id=? AND version=1").get(group.sourceId) as {content_text:string};
 const start=historicalText.content_text.indexOf(claim.evidence_text);assert.ok(start>=0);
 f.db.prepare("INSERT INTO research_targeted_evidence(id,extraction_id,kind,evidence_text,evidence_start,evidence_end,detail_kind) VALUES('targeted-v1',?,'support',?,?,?,'direct_support')")
   .run(claim.extraction_id,claim.evidence_text,start,start+claim.evidence_text.length);
 const headers=await authenticated(f);const packet=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});
 const candidate=packet.body.groups.find((item:any)=>item.groupId===group.groupId).targetedEvidence[0];
 assert.equal(candidate.sourceHashMatches,true);assert.equal(candidate.excerptAnchored,true);assert.equal(candidate.captureVersion,1);assert.equal(candidate.currentCaptureVersion,2);
 assert.equal(candidate.supersededByNewerCapture,true);assert.equal(candidate.includedInVerification,false,"historical integrity does not make evidence current or gate-eligible");
 }finally{await close(f);}});

test("corrupt historical capture fails closed even when the mutable current source row is valid",async()=>{const f=await fixture({corruptHistoricalCapture:true});try{
 const headers=await authenticated(f);const packet=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});const item=packet.body.groups.find((x:any)=>x.groupId===f.claims[0]!.groupId);
 assert.equal(item.evidence[0].source.currentSourceHashMatches,true);assert.equal(item.evidence[0].source.hashMatches,false);assert.equal(item.evidenceIntegrityValid,false);
 }finally{await close(f);}});

test("review action rejects an unanchored excerpt even when source bytes and stored hash match",async()=>{const f=await fixture({badExcerpt:true});try{const group=f.claims[0]!;const headers=await authenticated(f);const packet=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});assert.equal(packet.body.groups.find((x:any)=>x.groupId===group.groupId).evidenceIntegrityValid,false);const body={stageRunId:f.stageRunId,verificationRunId:f.verificationRunId,groupId:group.groupId,decision:"accept_for_normal_verification",rationale:"The excerpt does not match the stored source content."};assert.equal((await req(f,`/api/actions/jobs/${f.job.id}/research-claim-review`,body,headers)).status,409);}finally{await close(f);}});

for(const [binding,flag] of [["extraction","extractionHashMatches"],["classification","classificationHashMatches"]] as const){
 test(`claim review reports ${binding} provenance binding failure separately`,async()=>{const f=await fixture(binding==="extraction"?{badExtractionBinding:true}:{badClassificationBinding:true});try{
  const group=f.claims[0]!;const headers=await authenticated(f);const packet=await req(f,`/api/jobs/${f.job.id}/research-claim-reviews`,undefined,{Cookie:headers.Cookie});
  const item=packet.body.groups.find((x:any)=>x.groupId===group.groupId);assert.equal(item.evidenceIntegrityValid,false);
  if(binding==="classification")assert.equal(item.evidence[0].source.hashMatches,true,"the extraction-bound snapshot remains intact");
  else assert.equal(item.evidence[0].source.hashMatches,false,"the mismatched extraction hash cannot resolve to a valid immutable capture");
  assert.equal(item.evidence[0].source[flag],false);assert.equal(item.evidence[0].source.verifierSupportingRelation,true);
 }finally{await close(f);}});
}
