import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";
import { initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { createOperatorServer } from "../operator/api/server.js";
import { createTestOperatorSession, TEST_OPERATOR } from "./helpers/operator-auth.js";

const CREATED="2026-10-20 00:00:00";

async function fixture(discoveryCreatedAt=CREATED){
    const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorExecutionSchema(db);
    const auth=await createTestOperatorSession(db);
    const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Battery estimate recovery fixture"});
    const other=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Unrelated job fixture"});
    const stageRunId=crypto.randomUUID(),discoveryRunId=crypto.randomUUID(),queryFailedId=crypto.randomUUID(),queryUnknownId=crypto.randomUUID();
    db.prepare("UPDATE jobs SET status='running',current_stage='research' WHERE id=?").run(job.id);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(?,?,'research','running',1,'2026-09-07 00:08:21')").run(stageRunId,job.id);
    db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json,created_at) VALUES(?,?,?,'running','{}',?)")
        .run(discoveryRunId,job.id,stageRunId,discoveryCreatedAt);
    const insertQuery=db.prepare(`INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,
        target_claim_group_id,preferred_source_tiers,freshness_requirement,created_at) VALUES(?,?,?,1,?,'exact_topic','fixture',NULL,'[]','changing',?)`);
    insertQuery.run(queryFailedId,discoveryRunId,job.id,"battery fuel gauge",CREATED);
    insertQuery.run(queryUnknownId,discoveryRunId,job.id,"battery SOC estimate",CREATED);
    db.prepare("INSERT INTO events(job_id,type,payload_json,created_at) VALUES(?,?,?,?)")
        .run(job.id,"research_discovery_query_started",JSON.stringify({runId:discoveryRunId,queryId:queryFailedId}),CREATED);
    db.prepare("INSERT INTO events(job_id,type,payload_json,created_at) VALUES(?,?,?,?)")
        .run(job.id,"research_discovery_query_failed",JSON.stringify({runId:discoveryRunId,queryId:queryFailedId,reason:"provider_unavailable"}),CREATED);
    db.prepare("INSERT INTO events(job_id,type,payload_json,created_at) VALUES(?,?,?,?)")
        .run(job.id,"research_discovery_query_started",JSON.stringify({runId:discoveryRunId,queryId:queryUnknownId}),CREATED);
    const server=createOperatorServer(db,{actionsEnabled:true,writableDb:db,expectedOrigin:"http://127.0.0.1:5173"});
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
    return {db,server,base,auth,job,other,stageRunId,discoveryRunId,queryFailedId,queryUnknownId,discoveryCreatedAt};
}

async function close(f:Awaited<ReturnType<typeof fixture>>){await new Promise<void>(resolve=>f.server.close(()=>resolve()));f.db.close();}
async function post(base:string,jobId:string,body:unknown,headers:Record<string,string>={}){
    const response=await fetch(`${base}/api/actions/jobs/${encodeURIComponent(jobId)}/research-discovery-recovery`,{
        method:"POST",headers:{"Content-Type":"application/json",Origin:"http://127.0.0.1:5173",...headers},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json() as any};
}
async function get(base:string,jobId:string,headers:Record<string,string>={}){
    const response=await fetch(`${base}/api/jobs/${encodeURIComponent(jobId)}/research-discovery-recovery`,{headers});
    return {status:response.status,body:await response.json() as any};
}
function recoveryBody(f:Awaited<ReturnType<typeof fixture>>){return {stageRunId:f.stageRunId,discoveryRunId:f.discoveryRunId,expectedCreatedAt:f.discoveryCreatedAt,confirmedNoActiveWorker:true};}

test("authenticated orphan recovery is append-only, leaves research active, and preserves unknown accounting",async()=>{
    const f=await fixture();
    try{
        const originalEvents=f.db.prepare("SELECT id,type,payload_json FROM events WHERE job_id=? ORDER BY id").all(f.job.id);
        const otherBefore=f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(f.other.id);
        const response=await post(f.base,f.job.id,recoveryBody(f),f.auth);
        assert.equal(response.status,200);
        assert.equal(response.body.disposition,"interrupted");
        assert.deepEqual(response.body.unresolvedQueryIds,[f.queryUnknownId]);
        const run=f.db.prepare("SELECT status,result_json,finished_at FROM research_discovery_runs WHERE id=?").get(f.discoveryRunId) as any;
        assert.equal(run.status,"failed");assert.ok(run.finished_at);
        const disposition=JSON.parse(run.result_json);
        assert.equal(disposition.maintenanceDisposition,"interrupted");
        assert.deepEqual(disposition.requestAccounting,{status:"unknown",admittedRequests:null,successfulTransports:null,failedTransports:null,unresolvedAdmissions:null});
        assert.deepEqual(f.db.prepare("SELECT id,status,output_json FROM stage_runs WHERE job_id=? AND stage='research'").all(f.job.id),[{id:f.stageRunId,status:"running",output_json:null}]);
        assert.equal((f.db.prepare("SELECT count(*) n FROM research_discovery_runs WHERE job_id=? AND status='running'").get(f.job.id) as any).n,0);
        const audit=f.db.prepare("SELECT type,payload_json FROM events WHERE job_id=? AND type='research_discovery_interrupted'").get(f.job.id) as any;
        const payload=JSON.parse(audit.payload_json);
        assert.equal(payload.operatorId,TEST_OPERATOR.id);assert.equal(payload.discoveryRunId,f.discoveryRunId);
        assert.equal(payload.researchInvoked,false);assert.equal(payload.stageAdvanced,false);
        assert.deepEqual(f.db.prepare("SELECT id,type,payload_json FROM events WHERE job_id=? AND id<=? ORDER BY id").all(f.job.id,(originalEvents.at(-1) as any).id),originalEvents);
        assert.deepEqual(f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(f.other.id),otherBefore);
        assert.equal((f.db.prepare("SELECT count(*) n FROM stage_runs WHERE job_id=?").get(f.other.id) as any).n,0);
        const repeated=await post(f.base,f.job.id,recoveryBody(f),f.auth);
        assert.equal(repeated.status,200);assert.equal(repeated.body.disposition,"already_interrupted");
        assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE job_id=? AND type='research_discovery_interrupted'").get(f.job.id) as any).n,1);
        const inspected=await get(f.base,f.job.id,{Cookie:f.auth.Cookie});
        assert.equal(inspected.status,200);assert.equal(inspected.body.eligible,false);
        assert.equal(inspected.body.discovery.status,"failed");assert.equal(inspected.body.discovery.maintenanceDisposition,"interrupted");
        assert.equal(inspected.body.discovery.requestAccounting,"unknown");
    }finally{await close(f);}
});

test("orphan recovery requires authenticated CSRF-protected operator action",async()=>{
    const f=await fixture();
    try{
        assert.equal((await post(f.base,f.job.id,recoveryBody(f))).status,401);
        assert.equal((await post(f.base,f.job.id,recoveryBody(f),{...f.auth,"X-CSRF-Token":"invalid"})).status,403);
        assert.equal((f.db.prepare("SELECT status FROM research_discovery_runs WHERE id=?").get(f.discoveryRunId) as any).status,"running");
    }finally{await close(f);}
});

test("recovery status is authenticated, read-only, and reports server-confirmed eligibility",async()=>{
    const f=await fixture();
    try{
        assert.equal((await get(f.base,f.job.id)).status,401);
        const response=await get(f.base,f.job.id,{Cookie:f.auth.Cookie});
        assert.equal(response.status,200);
        assert.equal(response.body.eligible,true);
        assert.deepEqual(response.body.discovery,{id:f.discoveryRunId,stageRunId:f.stageRunId,status:"running",createdAt:f.discoveryCreatedAt,finishedAt:null,maintenanceDisposition:null,reasonCode:null,unresolvedQueryIds:[],requestAccounting:null});
        assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE job_id=? AND type='research_discovery_interrupted'").get(f.job.id) as any).n,0);
        f.db.prepare("INSERT INTO operator_executions(id,job_id,stage_run_id,stage,status,worker_pid,heartbeat_at) VALUES(?,?,?,'research','executing',1234,CURRENT_TIMESTAMP)").run(crypto.randomUUID(),f.job.id,f.stageRunId);
        const blocked=await get(f.base,f.job.id,{Cookie:f.auth.Cookie});
        assert.equal(blocked.body.eligible,false);
        assert.ok(blocked.body.reasons.includes("active_operator_execution"));
        assert.equal((f.db.prepare("SELECT status FROM research_discovery_runs WHERE id=?").get(f.discoveryRunId) as any).status,"running");
    }finally{await close(f);}
});

test("recovery rejects cross-job, recent, terminal, and actively owned discovery runs",async()=>{
    const f=await fixture();
    try{
        assert.equal((await post(f.base,f.other.id,recoveryBody(f),f.auth)).status,409);
        f.db.prepare("INSERT INTO operator_executions(id,job_id,stage_run_id,stage,status,worker_pid,heartbeat_at) VALUES(?,?,?,'research','executing',1234,CURRENT_TIMESTAMP)")
            .run(crypto.randomUUID(),f.job.id,f.stageRunId);
        assert.equal((await post(f.base,f.job.id,recoveryBody(f),f.auth)).status,409);
        f.db.prepare("DELETE FROM operator_executions WHERE job_id=?").run(f.job.id);
        const recent=await fixture("2099-01-01 00:00:00");
        try { assert.equal((await post(recent.base,recent.job.id,recoveryBody(recent),recent.auth)).status,409); }
        finally { await close(recent); }
        f.db.prepare("UPDATE research_discovery_runs SET status='completed',result_json='{}',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(f.discoveryRunId);
        assert.equal((await post(f.base,f.job.id,recoveryBody(f),f.auth)).status,409);
    }finally{await close(f);}
});

test("concurrent recovery requests create one interruption event",async()=>{
    const f=await fixture();
    try{
        const [a,b]=await Promise.all([post(f.base,f.job.id,recoveryBody(f),f.auth),post(f.base,f.job.id,recoveryBody(f),f.auth)]);
        assert.equal(a.status,200);assert.equal(b.status,200);
        assert.deepEqual([a.body.disposition,b.body.disposition].sort(),["already_interrupted","interrupted"].sort());
        assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE job_id=? AND type='research_discovery_interrupted'").get(f.job.id) as any).n,1);
    }finally{await close(f);}
});
