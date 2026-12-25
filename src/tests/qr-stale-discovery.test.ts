import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { applyGuardedQrStaleDiscoveryDisposition } from "../core/qr-stale-discovery.js";
import { QR_STALE_DISCOVERY_ID, QR_STALE_DISCOVERY_JOB_ID, QR_STALE_DISCOVERY_PARENT_ID } from "../db/research-discovery-recovery.js";
import { assertNoConflictingResearchWork } from "../core/phase-4c4h-targeted-research-recovery.js";
import { retryQrEvidenceResearchAfterStaleDiscovery } from "../db/research-discovery-recovery.js";
import { DENSO_QR_ERROR_CORRECTION_TEXT } from "./fixtures/denso-qr-error-correction.js";

const PHASE="4C.4H",ATTEMPT="4a42dbdb-121f-4944-8208-86f58c7ba2df",SCRIPT7="997192f2-21d1-441f-843d-5648cb7eb056",VALIDATION="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5";
const NOW=new Date("2026-10-23T12:00:00.000Z");

function fixture(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"qr-stale-discovery-")),artifactRoot=path.join(root,"artifacts");fs.mkdirSync(artifactRoot);
    const db=new Database(path.join(root,"harness.sqlite"));initializeSchema(db);
    db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES(?, 'short', ?, 'failed', 'research')")
        .run(QR_STALE_DISCOVERY_JOB_ID,"Why QR codes can still work when part of the code is damaged");
    const start="2026-10-22 23:42:41",finished="2026-10-22 23:48:12",created="2026-10-22 23:44:08";
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,error,started_at,finished_at) VALUES(?,?,'research','failed',4,?,?,?)")
        .run(QR_STALE_DISCOVERY_PARENT_ID,QR_STALE_DISCOVERY_JOB_ID,"Targeted evidence recovery stopped after the per-operation request cap was exceeded",start,finished);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,error,input_json,started_at,finished_at) VALUES('b10dfa12-176a-4fec-b587-dd421a1fb73d',?,'research','failed',5,'Research discovery already running for this job','{}',?,?)")
        .run(QR_STALE_DISCOVERY_JOB_ID,"2026-10-23 10:47:11","2026-10-23 10:47:11");
    db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json,created_at) VALUES(?,?,?,'running','{}',?)")
        .run(QR_STALE_DISCOVERY_ID,QR_STALE_DISCOVERY_JOB_ID,QR_STALE_DISCOVERY_PARENT_ID,created);
    db.prepare("INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,preferred_source_tiers,freshness_requirement) VALUES('partial-query',?,?,1,'QR correction','technical','verification','A,B','evergreen')")
        .run(QR_STALE_DISCOVERY_ID,QR_STALE_DISCOVERY_JOB_ID);
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,'script_generation_rework_started',?)")
        .run(QR_STALE_DISCOVERY_JOB_ID,JSON.stringify({newResearchStageRunId:"b10dfa12-176a-4fec-b587-dd421a1fb73d",staleResearchLockArchived:{pid:777777,startedAt:"2026-10-22T23:42:41.000Z",archiveName:".phase-4c4h-research-invocation.lock.stale-777777-1"}}));
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,'research_claim_group_human_adjudicated',?)")
        .run(QR_STALE_DISCOVERY_JOB_ID,JSON.stringify({reviewId:"e041e29a-52ed-4b27-bbe4-6e45b4e75d02",decision:"reject_ambiguous"}));
    fs.writeFileSync(path.join(artifactRoot,".phase-4c4h-research-invocation.lock.stale-777777-1"),JSON.stringify({pid:777777,startedAt:"2026-10-22T23:42:41.000Z"}));
    return {db,root,artifactRoot,close(){db.close();fs.rmSync(root,{recursive:true,force:true});}};
}

function recoveryFixture(sourceHash="51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36"){
    const f=fixture(),db=f.db;
    db.prepare("UPDATE stage_runs SET input_json=? WHERE id='b10dfa12-176a-4fec-b587-dd421a1fb73d'").run(JSON.stringify({reworkContext:{
        sourceScriptGenerationStageRunId:SCRIPT7,sourceResearchValidationStageRunId:VALIDATION}}));
    const validationOutput={validation:{passed:true},scriptEvidence:{claims:[{claimId:"68fec69a-c1cb-4e42-b62b-82eee35461c7"},{claimId:"1d4b2f90-b1b8-4c75-87fb-c91e6657a417"}]}};
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,output_json,started_at,finished_at) VALUES(?,?,'research_validation','completed',2,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
        .run(VALIDATION,QR_STALE_DISCOVERY_JOB_ID,JSON.stringify(validationOutput));
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at) VALUES('topic-approved-run',?,'topic_approval','completed',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
        .run(QR_STALE_DISCOVERY_JOB_ID);
    db.prepare("INSERT INTO approvals(id,job_id,stage_run_id,stage,status,decided_at) VALUES('topic-approval',?,'topic-approved-run','topic_approval','approved',CURRENT_TIMESTAMP)")
        .run(QR_STALE_DISCOVERY_JOB_ID);
    for(let attempt=1;attempt<=7;attempt++)db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,error,input_json,started_at,finished_at) VALUES(?,?,'script_generation',?,?, 'historical terminal failure','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
        .run(`script-${attempt}`,QR_STALE_DISCOVERY_JOB_ID,attempt===1?"blocked":"failed",attempt);
    const hash=sourceHash;
    db.prepare(`INSERT INTO research_sources(id,job_id,url,canonical_url,title,source_type,fetched_at,http_status,content_text,content_sha256,status,domain,publisher,source_tier,content_bytes)
        VALUES('422a2a0b-5167-4217-9d4a-acb157c7d204',?,'https://www.qrcode.com/en/about/error_correction.html','https://www.qrcode.com/en/about/error_correction.html',
        'Error Correction Feature','web',CURRENT_TIMESTAMP,200,?,?,'fetched','www.qrcode.com','DENSO WAVE','A',?)`)
        .run(QR_STALE_DISCOVERY_JOB_ID,DENSO_QR_ERROR_CORRECTION_TEXT,hash,Buffer.byteLength(DENSO_QR_ERROR_CORRECTION_TEXT));
    return f;
}
const apply=(f:ReturnType<typeof fixture>,options:Partial<{phaseId:string;attemptId:string;pidIsAlive:(pid:number)=>boolean;now:Date;ownedLock:{pid:number;startedAt:string}}>={})=>
    applyGuardedQrStaleDiscoveryDisposition(f.db,f.artifactRoot,{phaseId:options.phaseId??PHASE,attemptId:options.attemptId??ATTEMPT,
        now:options.now??NOW,pidIsAlive:options.pidIsAlive??(()=>false),...(options.ownedLock?{ownedLock:options.ownedLock}:{})});

test("stale-discovery recovery is pinned to the authoritative persisted job and run identities",()=>{
    assert.equal(QR_STALE_DISCOVERY_JOB_ID,"2f41f11c-bb62-479e-8d82-6f587ce18c94");
    assert.equal(QR_STALE_DISCOVERY_ID,"57e13d99-7fa3-4763-a17a-a3be0a0e3d35");
    assert.equal(QR_STALE_DISCOVERY_PARENT_ID,"daf02043-ed7f-4025-83f5-6d34550f0552");
});

test("active parent and invocation lock prevent stale discovery disposition",()=>{
    const f=fixture();try{
        f.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(QR_STALE_DISCOVERY_JOB_ID);
        f.db.prepare("UPDATE stage_runs SET status='running',finished_at=NULL WHERE id=?").run(QR_STALE_DISCOVERY_PARENT_ID);
        fs.writeFileSync(path.join(f.artifactRoot,".phase-4c4h-research-invocation.lock"),"active");
        assert.throws(()=>apply(f),/invocation_lock_active/u);
        fs.rmSync(path.join(f.artifactRoot,".phase-4c4h-research-invocation.lock"));
        assert.throws(()=>apply(f),/lineage_or_state_invalid/u);
        assert.equal((f.db.prepare("SELECT status FROM research_discovery_runs WHERE id=?").get(QR_STALE_DISCOVERY_ID) as any).status,"running");
    }finally{f.close();}
});

test("the exact current invocation lock owner may perform guarded disposition without ignoring competing locks",()=>{
    const f=fixture();try{
        const owner={pid:process.pid,startedAt:new Date().toISOString()};
        fs.writeFileSync(path.join(f.artifactRoot,".phase-4c4h-research-invocation.lock"),JSON.stringify(owner));
        assert.throws(()=>apply(f),/invocation_lock_active/u);
        assert.equal(apply(f,{ownedLock:owner}).disposition,"abandoned");
    }finally{f.close();}
});

test("failed parent with a still-live archived owner cannot be abandoned",()=>{
    const f=fixture();try{assert.throws(()=>apply(f,{pidIsAlive:()=>true}),/owner_still_alive/u);assert.equal((f.db.prepare("SELECT status FROM research_discovery_runs").get() as any).status,"running");}finally{f.close();}
});

test("phase identity, discovery identity, parent lineage, and stale age fail closed",()=>{
    const f=fixture();try{
        assert.throws(()=>apply(f,{phaseId:"wrong"}),/phase_binding_mismatch/u);
        f.db.exec("DROP TRIGGER discovery_run_terminal");
        f.db.prepare("UPDATE research_discovery_runs SET research_stage_run_id='b10dfa12-176a-4fec-b587-dd421a1fb73d' WHERE id=?").run(QR_STALE_DISCOVERY_ID);
        assert.throws(()=>apply(f),/lineage_or_state_invalid/u);
    }finally{f.close();}
    const g=fixture();try{assert.throws(()=>apply(g,{now:new Date("2026-10-22T23:45:00.000Z")}),/age_not_proven/u);}finally{g.close();}
});

test("exact stale discovery is terminally abandoned, audited, idempotent, and preserves partial work",()=>{
    const f=fixture();try{
        const first=apply(f);assert.equal(first.disposition,"abandoned");
        const row=f.db.prepare("SELECT status,result_json,finished_at FROM research_discovery_runs WHERE id=?").get(QR_STALE_DISCOVERY_ID) as any;
        assert.equal(row.status,"failed");assert.ok(row.finished_at);
        const result=JSON.parse(row.result_json);assert.equal(result.maintenanceDisposition,"abandoned");assert.equal(result.partialCounts.queries,1);
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM research_queries WHERE research_run_id=?").get(QR_STALE_DISCOVERY_ID) as any).n,1);
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='research_discovery_abandoned'").get() as any).n,1);
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='research_claim_group_human_adjudicated' AND payload_json LIKE '%reject_ambiguous%'").get() as any).n,1);
        assert.equal(apply(f).disposition,"already_abandoned");
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='research_discovery_abandoned'").get() as any).n,1);
        assert.doesNotThrow(()=>assertNoConflictingResearchWork(f.db,QR_STALE_DISCOVERY_JOB_ID));
    }finally{f.close();}
});

test("completed or unrelated terminal discovery history cannot be converted",()=>{
    const f=fixture();try{
        f.db.prepare("UPDATE research_discovery_runs SET status='completed',result_json='{}',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(QR_STALE_DISCOVERY_ID);
        assert.throws(()=>apply(f),/lineage_or_state_invalid/u);
        assert.equal((f.db.prepare("SELECT status FROM research_discovery_runs WHERE id=?").get(QR_STALE_DISCOVERY_ID) as any).status,"completed");
    }finally{f.close();}
});

test("an active verification blocks disposition without changing discovery",()=>{
    const f=fixture();try{
        f.db.prepare(`INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,model,prompt_version,as_of,input_sha256,started_at)
            VALUES('active-verification',?,'running','p','{}','r',NULL,'v','2026-01-01','hash',CURRENT_TIMESTAMP)`).run(QR_STALE_DISCOVERY_JOB_ID);
        assert.throws(()=>apply(f),/active_verification_exists/u);
        assert.equal((f.db.prepare("SELECT status FROM research_discovery_runs WHERE id=?").get(QR_STALE_DISCOVERY_ID) as any).status,"running");
    }finally{f.close();}
});

test("concurrent disposition callers produce one audit transition",async()=>{
    const f=fixture(),second=new Database(f.db.name);try{
        const outcomes=await Promise.all([Promise.resolve().then(()=>apply(f)),Promise.resolve().then(()=>apply({...f,db:second}))]);
        assert.deepEqual(outcomes.map(x=>x.disposition).sort(),["abandoned","already_abandoned"]);
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='research_discovery_abandoned'").get() as any).n,1);
    }finally{second.close();f.close();}
});

test("audit failure rolls back the discovery status change",()=>{
    const f=fixture();try{
        f.db.exec("CREATE TRIGGER reject_disposition BEFORE INSERT ON events WHEN NEW.type='research_discovery_abandoned' BEGIN SELECT RAISE(ABORT,'fixture_abort'); END");
        assert.throws(()=>apply(f),/fixture_abort/u);
        assert.equal((f.db.prepare("SELECT status,result_json,finished_at FROM research_discovery_runs WHERE id=?").get(QR_STALE_DISCOVERY_ID) as any).status,"running");
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='research_discovery_abandoned'").get() as any).n,0);
    }finally{f.close();}
});

test("guarded retry creates attempt six only after the exact discovery disposition",()=>{
    const f=recoveryFixture();try{
        apply(f);
        const result=retryQrEvidenceResearchAfterStaleDiscovery(f.db);
        assert.equal(result.attempt,6);assert.ok(result.stageRunId);
        assert.deepEqual(f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(QR_STALE_DISCOVERY_JOB_ID),{status:"running",current_stage:"research"});
        const run=f.db.prepare("SELECT attempt,status,input_json,output_json FROM stage_runs WHERE id=?").get(result.stageRunId) as any;
        assert.equal(run.attempt,6);assert.equal(run.status,"running");assert.equal(run.output_json,null);
        const input=JSON.parse(run.input_json);assert.equal(input.reworkContext.sourceScriptGenerationStageRunId,SCRIPT7);
        assert.equal(input.reworkContext.sourceResearchValidationStageRunId,VALIDATION);
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(QR_STALE_DISCOVERY_JOB_ID) as any).n,7);
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='research_discovery_abandoned'").get() as any).n,1);
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='pipeline_stage_retried' AND payload_json LIKE '%\"newAttempt\":6%'").get() as any).n,1);
        assert.throws(()=>retryQrEvidenceResearchAfterStaleDiscovery(f.db),/checkpoint_mismatch|retry_already_consumed/u);
    }finally{f.close();}
});

test("guarded research retry rejects missing disposition or altered verification/source/human lineage transactionally",()=>{
    const f=recoveryFixture("bad");try{
        assert.throws(()=>retryQrEvidenceResearchAfterStaleDiscovery(f.db),/stale_discovery_not_terminal/u);
        apply(f);
        assert.throws(()=>retryQrEvidenceResearchAfterStaleDiscovery(f.db),/denso_source_invalid/u);
        assert.deepEqual(f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(QR_STALE_DISCOVERY_JOB_ID),{status:"failed",current_stage:"research"});
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID) as any).n,0);
    }finally{f.close();}
});

test("concurrent retry calls cannot create two research stage-runs",()=>{
    const f=recoveryFixture(),second=new Database(f.db.name);try{
        apply(f);const first=retryQrEvidenceResearchAfterStaleDiscovery(f.db);
        assert.ok(first.stageRunId);
        assert.throws(()=>retryQrEvidenceResearchAfterStaleDiscovery(second),/checkpoint_mismatch/u);
        assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID) as any).n,1);
    }finally{second.close();f.close();}
});
