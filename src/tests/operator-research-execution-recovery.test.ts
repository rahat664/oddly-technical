import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob, getJobById } from "../db/jobs.js";
import { initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { createOperatorServer } from "../operator/api/server.js";
import { createTestOperatorSession, TEST_OPERATOR } from "./helpers/operator-auth.js";

const STAGE_ID="7c998d77-d87b-4293-bb52-19d35a74c035";
const EXECUTION_ID="90bb7437-a278-4ccc-bb15-ff67ef1eaa4d";
const FINISHED="2026-11-03T04:00:00.000Z";

async function fixture(options:{worker?:"absent"|"present"|"unknown";stageId?:string;output?:string|null;discoveryStatus?:"completed"|"failed"|"running";verificationStatus?:"completed"|"failed"|"running"}={}){
 const db=new Database(":memory:");initializeSchema(db);initializeOperatorExecutionSchema(db);const auth=await createTestOperatorSession(db);
 const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Airplane window research recovery fixture"});
 db.prepare("UPDATE jobs SET status='running',current_stage='research' WHERE id=?").run(job.id);
 db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,output_json) VALUES(?,?,'research','running',1,CURRENT_TIMESTAMP,?)").run(options.stageId??STAGE_ID,job.id,options.output??null);
 db.prepare("INSERT INTO operator_executions(id,job_id,stage_run_id,stage,status,started_at,finished_at,error,result_json) VALUES(?,?,?,'research','failed',CURRENT_TIMESTAMP,?,'llm_budget_exhausted','{}')").run(EXECUTION_ID,job.id,options.stageId??STAGE_ID,FINISHED);
 const child=(table:"research_discovery_runs"|"research_verification_runs",id:string,status:"completed"|"failed"|"running")=>{
  if(table==="research_discovery_runs")db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json,finished_at) VALUES(?,?,?,?,?,?)").run(id,job.id,options.stageId??STAGE_ID,status,"{}",status==="running"?null:FINISHED);
  else db.prepare("INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,model,prompt_version,as_of,input_sha256,finished_at) VALUES(?,?,?,'test','{}','test',NULL,'test',?,'test',?)").run(id,job.id,status,FINISHED,status==="running"?null:FINISHED);
 };
 child("research_discovery_runs","d7c9b2a7-65f7-452c-83ec-f1a053e12942",options.discoveryStatus??"failed");
 child("research_verification_runs","f43af9db-d3ac-4e33-a4c2-c3b67f6d965e",options.verificationStatus??"failed");
 const server=createOperatorServer(db,{actionsEnabled:true,executionEnabled:true,writableDb:db,expectedOrigin:"http://127.0.0.1:5173",researchWorkerInspector:()=>({state:options.worker??"absent",processIds:options.worker==="present"?[4711]:[]})});
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 return{db,job,server,base,auth,stageId:options.stageId??STAGE_ID};
}
async function close(f:Awaited<ReturnType<typeof fixture>>){await new Promise<void>(resolve=>f.server.close(()=>resolve()));f.db.close();}
async function request(f:Awaited<ReturnType<typeof fixture>>,method:"GET"|"POST"="POST",body?:unknown,path=`/api/actions/jobs/${f.job.id}/research-execution-recovery`,authenticated=true){
 const headers:Record<string,string>={Origin:"http://127.0.0.1:5173"};if(method==="POST")headers["Content-Type"]="application/json";if(authenticated)Object.assign(headers,f.auth);
 const response=await fetch(f.base+(method==="GET"?`/api/jobs/${f.job.id}/research-execution-recovery?stageRunId=${f.stageId}&executionId=${EXECUTION_ID}`:path),{method,headers,...(method==="POST"?{body:JSON.stringify(body??{stageRunId:f.stageId,executionId:EXECUTION_ID,expectedExecutionFinishedAt:FINISHED,confirmedNoActiveWorker:true,confirmation:"RECOVER FAILED RESEARCH EXECUTION"})}:{})});
 return{status:response.status,body:await response.json() as any};
}

test("admin recovery converts only the exact failed-execution/running-stage mismatch and leaves Retry separate",async()=>{
 const f=await fixture();try{
  const readiness=await request(f,"GET");assert.equal(readiness.status,200);assert.equal(readiness.body.eligible,true);
  const result=await request(f);assert.equal(result.status,200);assert.equal(result.body.disposition,"recovered");
  assert.equal((f.db.prepare("SELECT status,error,output_json FROM stage_runs WHERE id=?").get(f.stageId) as any).status,"failed");
  assert.equal((f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(f.job.id) as any).status,"failed");
  assert.equal((f.db.prepare("SELECT status,error FROM operator_executions WHERE id=?").get(EXECUTION_ID) as any).status,"failed");
  const audit=f.db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='operator_research_execution_recovered'").get(f.job.id) as any;const payload=JSON.parse(audit.payload_json);
  assert.equal(payload.executionId,EXECUTION_ID);assert.equal(payload.retryCreated,false);assert.equal(payload.researchExecuted,false);assert.equal(payload.outputFabricated,false);assert.equal(payload.evidenceModified,false);
  assert.equal(dbIntegrity(f.db),"ok");assert.deepEqual(f.db.pragma("foreign_key_check"),[]);
  const retried=await request(f,"POST",{stage:"research",stageRunId:f.stageId,confirmed:true},`/api/actions/jobs/${f.job.id}/retry`);assert.equal(retried.status,200);assert.equal(retried.body.job.status,"running");
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM stage_runs WHERE job_id=? AND stage='research'").get(f.job.id) as any).n,2);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM operator_executions WHERE id=?").get(EXECUTION_ID) as any).n,1);
 }finally{await close(f)}
});

test("duplicate and concurrent recovery submissions are idempotent and append one recovery audit",async()=>{
 const f=await fixture();try{
  const results=await Promise.all([request(f),request(f)]);assert.deepEqual(results.map(x=>x.status),[200,200]);assert.deepEqual(results.map(x=>x.body.disposition).sort(),["already_recovered","recovered"]);
  const duplicate=await request(f);assert.equal(duplicate.status,200);assert.equal(duplicate.body.disposition,"already_recovered");
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE job_id=? AND type='operator_research_execution_recovered'").get(f.job.id) as any).n,1);
 }finally{await close(f)}
});

test("recovery blocks active/unknown workers, live discovery or verification, and missing Research output violations",async()=>{
 for(const options of [{worker:"present" as const},{worker:"unknown" as const},{discoveryStatus:"running" as const},{verificationStatus:"running" as const},{output:"{}" as const}]){
  const f=await fixture(options);try{const status=await request(f,"GET");assert.equal(status.body.eligible,false);assert.ok(status.body.reasons.length>0);const result=await request(f);assert.equal(result.status,409);assert.equal((f.db.prepare("SELECT status FROM jobs WHERE id=?").get(f.job.id) as any).status,"running");}finally{await close(f)}
 }
});

test("recovery rejects wrong stage binding, stale execution timestamp, and unauthenticated requests",async()=>{
 const f=await fixture();try{
  const wrong=await request(f,"POST",{stageRunId:"7c998d77-d87b-4293-bb52-19d35a74c034",executionId:EXECUTION_ID,expectedExecutionFinishedAt:FINISHED,confirmedNoActiveWorker:true,confirmation:"RECOVER FAILED RESEARCH EXECUTION"});assert.equal(wrong.status,409);
  const wrongExecution=await request(f,"POST",{stageRunId:f.stageId,executionId:"90bb7437-a278-4ccc-bb15-ff67ef1eaa4c",expectedExecutionFinishedAt:FINISHED,confirmedNoActiveWorker:true,confirmation:"RECOVER FAILED RESEARCH EXECUTION"});assert.equal(wrongExecution.status,409);
  const stale=await request(f,"POST",{stageRunId:f.stageId,executionId:EXECUTION_ID,expectedExecutionFinishedAt:"2026-11-02T00:00:00.000Z",confirmedNoActiveWorker:true,confirmation:"RECOVER FAILED RESEARCH EXECUTION"});assert.equal(stale.status,409);
  const unauth=await request(f,"POST",undefined,undefined,false);assert.equal(unauth.status,401);
  assert.equal(getJobById(f.db,f.job.id)?.status,"running");
 }finally{await close(f)}
});

function dbIntegrity(db:Database.Database){return db.pragma("integrity_check",{simple:true}) as string;}

test("recovery route enforces CSRF and strict explicit confirmation",async()=>{
 const f=await fixture();try{
  const headers={Cookie:f.auth.Cookie,Origin:"http://127.0.0.1:5173","Content-Type":"application/json"};
  const csrf=await fetch(f.base+`/api/actions/jobs/${f.job.id}/research-execution-recovery`,{method:"POST",headers,body:JSON.stringify({stageRunId:f.stageId,executionId:EXECUTION_ID,expectedExecutionFinishedAt:FINISHED,confirmedNoActiveWorker:true,confirmation:"RECOVER FAILED RESEARCH EXECUTION"})});assert.equal(csrf.status,403);
  const wrongConfirmation=await request(f,"POST",{stageRunId:f.stageId,executionId:EXECUTION_ID,expectedExecutionFinishedAt:FINISHED,confirmedNoActiveWorker:true,confirmation:"YES"});assert.equal(wrongConfirmation.status,409);
  assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.stageId) as any).status,"running");
 }finally{await close(f)}
});
