import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";
import { initializeOperatorAuthSchema, bootstrapLocalAdministrator, createOperatorSession } from "../operator/api/auth.js";
import { createOperatorServer } from "../operator/api/server.js";
import { initializeAutonomousProductionSchema } from "../db/autonomous-production-schema.js";
import { initializeAutonomousEditorialProgressionSchema } from "../core/autonomous-editorial-progression.js";
import { AUTONOMOUS_POLICY_TEMPLATE, createAutonomousEditorialPolicy, decideAutonomousEditorialPolicy } from "../core/autonomous-production.js";
import { activateAutonomousResearchSourcePolicy, getActiveAutonomousResearchSourcePolicy } from "../core/autonomous-research-source-policy.js";
import { initializeAutonomousResearchSourceRuntimeSchema } from "../db/autonomous-research-source-runtime-schema.js";
import { initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { getResearchSourceRefreshReadiness, refreshAuthorizedResearchSource } from "../core/research-source-refresh.js";
import { createResearchSourceCaptureSchemaV15 } from "../db/research-source-captures-v15.js";

const url="https://physicslabs.colorado.edu/demos/thermodynamics/heat-and-the-first-law/heat-transfer-applications/thermos-set/";
const policyHash=(s:string)=>crypto.createHash("sha256").update(s).digest("hex");
const rule={id:"colorado-thermos",host:"physicslabs.colorado.edu",pathMatch:"exact" as const,pathPrefix:"/demos/thermodynamics/heat-and-the-first-law/heat-transfer-applications/thermos-set/",queryParameters:{},sourceType:"academic_institutional_technical" as const,tier:"B" as const,publisher:"University of Colorado Boulder",appliesTo:["Thermos flask heat transfer demonstration"],topicTerms:["thermos"],topicContextTerms:["vacuum insulation"],claimTerms:["vacuum","conduction","convection"]};
const oldText="Previously captured thermos heat-transfer page text. ".repeat(8);
const freshHtml=`<!doctype html><html><head><title>Thermos heat transfer</title><meta name="dateModified" content="2026-03-27"></head><body><main><h1>Thermos set</h1><p>Last updated March 27, 2026</p><p>${"A vacuum between the walls reduces heat transfer by conduction through gas and by convection. ".repeat(8)}</p></main><footer>Copyright 2020</footer></body></html>`;

test("source-capture extension is additive and idempotent without changing the core schema version",()=>{
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");try{initializeSchema(db);const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Thermos"});const text="legacy source snapshot ".repeat(12);const hash=policyHash(text);db.prepare(`INSERT INTO research_sources(id,job_id,url,status,content_text,content_sha256) VALUES('legacy-source',?,'https://example.org/','fetched',?,?)`).run(job.id,text,hash);const coreVersion=db.pragma("user_version",{simple:true});createResearchSourceCaptureSchemaV15(db);createResearchSourceCaptureSchemaV15(db);assert.equal(db.pragma("user_version",{simple:true}),coreVersion);assert.equal((db.prepare("SELECT content_sha256 FROM research_sources WHERE id='legacy-source'").get() as any).content_sha256,hash);assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='research_source_refresh_success_requires_capture'").get());assert.deepEqual(db.pragma("foreign_key_check"),[]);assert.equal(db.pragma("integrity_check",{simple:true}),"ok");}finally{db.close()}
});

async function fixture(){
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);createResearchSourceCaptureSchemaV15(db);initializeOperatorAuthSchema(db);initializeOperatorExecutionSchema(db);const operator=await bootstrapLocalAdministrator(db,"source-refresh-admin","source-refresh-test-password");initializeAutonomousProductionSchema(db);initializeAutonomousEditorialProgressionSchema(db);initializeAutonomousResearchSourceRuntimeSchema(db);
 const definition={...AUTONOMOUS_POLICY_TEMPLATE,automaticResearchSources:{enabled:true,rules:[rule],discovery:{enabled:true,maxUrlsPerJob:16,maxDistinctHostsPerJob:8,unclassifiedFetchOnly:true}}};
 const candidate=createAutonomousEditorialPolicy(db,operator,definition);decideAutonomousEditorialPolicy(db,operator,{policyId:candidate.id,version:candidate.version,decision:"approved",rationale:"Approve this exact scoped source policy for the disposable refresh test.",expectedDefinitionSha256:candidate.sha256});
 activateAutonomousResearchSourcePolicy(db,operator,{enabled:true,policyId:candidate.id,policyVersion:candidate.version,definitionSha256:candidate.sha256,expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:null,rationale:"Activate only the approved exact source rule in disposable test state."});
 const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Why does a thermos use vacuum insulation?"});db.prepare("UPDATE jobs SET status='running',current_stage='research' WHERE id=?").run(job.id);db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('research-stage',?,'research','running',1,'2026-11-01T00:00:00.000Z')").run(job.id);
 const oldHash=policyHash(oldText);db.prepare(`INSERT INTO research_sources(id,job_id,url,canonical_url,title,source_type,publisher,fetched_at,http_status,content_text,content_sha256,status,metadata_json,content_type,content_bytes)
 VALUES('colorado-source',?,?,?,'University of Colorado Boulder','web','University of Colorado Boulder','2026-11-01T00:00:00.000Z',200,?,?,'fetched','{}','text/html',?)`).run(job.id,url,url,oldText,oldHash,Buffer.byteLength(oldText));
 const original= getActiveAutonomousResearchSourcePolicy(db)!;
 const fetchDependencies:any={lookup:async()=>[{address:"8.8.8.8",family:4}],fetch:async(target:URL)=>target.pathname==="/robots.txt"?new Response("User-agent: *\nAllow: /",{status:200,headers:{"content-type":"text/plain"}}):new Response(freshHtml,{status:200,headers:{"content-type":"text/html; charset=utf-8"}})};
 return{db,operator,jobId:job.id,sourceId:"colorado-source",oldHash,policy:original,fetchDependencies};
}
function request(f:any,overrides:any={}){return{jobId:f.jobId,sourceId:f.sourceId,expectedContentSha256:f.oldHash,policyId:f.policy.policyId,policyVersion:f.policy.policyVersion,policySha256:f.policy.policySha256,requestId:crypto.randomUUID(),rationale:"Refresh the already authorized Colorado capture to recover page-specific update metadata.",confirmation:"REFRESH EXACT RESEARCH SOURCE",operator:f.operator,inspectWorkers:()=>({state:"absent" as const,processIds:[]}),fetchDependencies:f.fetchDependencies,...overrides};}

test("authenticated source refresh appends an immutable exact-policy capture and remains idempotent",async()=>{
 const f=await fixture();try{
  const readiness=getResearchSourceRefreshReadiness(f.db,f.jobId,f.sourceId,{isAdmin:true,inspectWorkers:()=>({state:"absent",processIds:[]})});assert.equal(readiness.eligible,true);assert.equal(readiness.url,url);assert.equal(readiness.policy?.sha256,f.policy.policySha256);
  const input=request(f);const result=await refreshAuthorizedResearchSource(f.db,input);assert.equal(result.status,"succeeded");assert.equal(result.verificationPerformed,false);assert.equal(result.captureVersion,2);assert.equal(result.publicationDate,null);assert.equal(result.updateDate,"2026-03-27");assert.equal(result.updateDateProvenance,"meta:name=dateModified");
  f.db.prepare("INSERT INTO research_claim_extractions(id,job_id,source_id,source_sha256,status,model,prompt_version,started_at,finished_at) VALUES('historical-extraction',?,?,?,'completed','test-model','test-prompt','2026-10-01','2026-10-01')").run(f.jobId,f.sourceId,f.oldHash);
  const captures=f.db.prepare("SELECT * FROM research_source_captures WHERE job_id=? AND source_id=? ORDER BY version").all(f.jobId,f.sourceId) as any[];assert.equal(captures.length,2);assert.equal(captures[0]!.capture_kind,"legacy_snapshot");assert.equal(captures[0]!.content_sha256,f.oldHash);assert.equal(captures[1]!.response_sha256,result.responseSha256);assert.equal(captures[1]!.update_date,"2026-03-27");
  assert.throws(()=>f.db.prepare("UPDATE research_source_captures SET title='rewritten' WHERE id=?").run(result.captureId),/immutable/u);
  const same=await refreshAuthorizedResearchSource(f.db,{...input});assert.equal(same.idempotent,true);assert.equal(same.operationId,result.operationId);assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM research_source_captures WHERE source_id=?").get(f.sourceId) as any)?.n,2);
  assert.equal(getActiveAutonomousResearchSourcePolicy(f.db)?.policySha256,f.policy.policySha256);assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE job_id=? AND type LIKE 'research_source_refresh_%'").get(f.jobId) as any)?.n,2);assert.equal((f.db.prepare("SELECT count(*) AS n FROM research_claim_extractions WHERE id='historical-extraction'").get() as any).n,1);
  assert.equal(f.db.pragma("integrity_check",{simple:true}),"ok");assert.deepEqual(f.db.pragma("foreign_key_check"),[]);
 }finally{f.db.close()}
});

test("refresh readiness fails closed if the current source pointer is not the latest immutable capture",async()=>{
 const f=await fixture();try{
  await refreshAuthorizedResearchSource(f.db,request(f));
  f.db.prepare("UPDATE research_sources SET content_text=?,content_sha256=? WHERE id=?").run(oldText,f.oldHash,f.sourceId);
  const readiness=getResearchSourceRefreshReadiness(f.db,f.jobId,f.sourceId,{isAdmin:true,inspectWorkers:()=>({state:"absent",processIds:[]})});
  assert.equal(readiness.eligible,false);assert.ok(readiness.reasons.includes("current_source_pointer_does_not_match_latest_immutable_capture"));
 }finally{f.db.close()}
});

test("source refresh rejects stale hashes, mismatched policy bindings, and non-absent workers before network access",async()=>{
 const f=await fixture();try{
  let calls=0;const noNetwork={...f.fetchDependencies,fetch:async()=>{calls++;return new Response("",{status:500})}};
  await assert.rejects(refreshAuthorizedResearchSource(f.db,request(f,{expectedContentSha256:"0".repeat(64),fetchDependencies:noNetwork})),/stale_or_invalid_source_hash/u);
  await assert.rejects(refreshAuthorizedResearchSource(f.db,request(f,{policySha256:"f".repeat(64),fetchDependencies:noNetwork})),/active_policy_binding_mismatch/u);
  await assert.rejects(refreshAuthorizedResearchSource(f.db,request(f,{inspectWorkers:()=>({state:"unknown",processIds:[]}),fetchDependencies:noNetwork})),/worker_state_unknown/u);
  assert.equal(calls,0);assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM research_source_refresh_operations").get() as any)?.n,0);
 }finally{f.db.close()}
});

test("concurrent source refreshes cannot fetch the same source twice",async()=>{
 const f=await fixture();try{let release:(response:Response)=>void=()=>{};let targetCalls=0;let started=0;const delayed={...f.fetchDependencies,fetch:async(target:URL)=>{if(target.pathname==="/robots.txt")return new Response("User-agent: *\nAllow: /",{headers:{"content-type":"text/plain"}});targetCalls++;started++;return await new Promise<Response>(resolve=>{release=resolve})}};
  const first=refreshAuthorizedResearchSource(f.db,request(f,{fetchDependencies:delayed}));for(let i=0;i<50&&started===0;i++)await new Promise(resolve=>setTimeout(resolve,5));assert.equal(started,1);
  await assert.rejects(refreshAuthorizedResearchSource(f.db,request(f,{fetchDependencies:delayed})),/already_running/u);release(new Response(freshHtml,{headers:{"content-type":"text/html"}}));const result=await first;assert.equal(result.verificationPerformed,false);assert.equal(targetCalls,1);
 }finally{f.db.close()}
});

test("unchanged page without an explicit update label does not inherit or invent a date",async()=>{
 const f=await fixture();try{
  const html=`<html><head><title>Thermos set</title></head><body><main><h1>Thermos set</h1><p>${"Vacuum insulation reduces gas conduction and convection. ".repeat(10)}</p></main><footer>Copyright 2026</footer></body></html>`;
  const result=await refreshAuthorizedResearchSource(f.db,request(f,{fetchDependencies:{...f.fetchDependencies,fetch:async(target:URL)=>target.pathname==="/robots.txt"?new Response("User-agent: *\nAllow: /",{headers:{"content-type":"text/plain"}}):new Response(html,{headers:{"content-type":"text/html"}})}}));
  assert.equal(result.updateDate,null);assert.equal(result.publicationDate,null);assert.equal(result.status,"succeeded");
  const capture=f.db.prepare("SELECT update_date,publication_date,metadata_json FROM research_source_captures WHERE id=?").get(result.captureId) as any;assert.equal(capture.update_date,null);assert.equal(capture.publication_date,null);assert.doesNotMatch(capture.metadata_json,/Copyright 2026/u);
 }finally{f.db.close()}
});

test("Operator source refresh route requires the exact authenticated CSRF-protected admin action",async()=>{
 const f=await fixture();const server=createOperatorServer(f.db,{actionsEnabled:true,writableDb:f.db,authDb:f.db,expectedOrigin:"http://127.0.0.1:5174"});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address() as {port:number};
 try{const session=await createOperatorSession(f.db,f.operator.username,"source-refresh-test-password","127.0.0.1");assert.ok(session);const headers={"Content-Type":"application/json",Origin:"http://127.0.0.1:5174",Host:`127.0.0.1:${address.port}`,Cookie:`ot_operator_session=${session!.token}`};const path=`http://127.0.0.1:${address.port}/api/actions/jobs/${f.jobId}/research-sources/${f.sourceId}/refresh`;const badBinding={jobId:f.jobId,sourceId:"different-source",expectedContentSha256:f.oldHash,policyId:f.policy.policyId,policyVersion:f.policy.policyVersion,policySha256:f.policy.policySha256,requestId:crypto.randomUUID(),rationale:"Do not execute this mismatched target request.",confirmation:"REFRESH EXACT RESEARCH SOURCE"};
  const unauthenticated=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json",Origin:"http://127.0.0.1:5174",Host:`127.0.0.1:${address.port}`},body:JSON.stringify(badBinding)});assert.equal(unauthenticated.status,401);
  const noCsrf=await fetch(path,{method:"POST",headers,body:JSON.stringify(badBinding)});assert.equal(noCsrf.status,403);
  const wrongTarget=await fetch(path,{method:"POST",headers:{...headers,"X-CSRF-Token":session!.csrfToken},body:JSON.stringify(badBinding)});assert.equal(wrongTarget.status,400);assert.equal((f.db.prepare("SELECT count(*) AS n FROM research_source_refresh_operations").get() as any)?.n,0);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));f.db.close()}
});
