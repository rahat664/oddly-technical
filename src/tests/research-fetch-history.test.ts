import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { researchFetchHistory } from "../core/research-fetch-history.js";

function dbWithStages() {
    const db=new Database(":memory:"); db.pragma("foreign_keys=ON"); initializeSchema(db);
    db.exec("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','QR','running','research');");
    db.exec("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at) VALUES('stage-1','job','research','running',1,'2026-01-01 00:00:00',NULL),('stage-2','job','research','completed',2,'2026-01-02 00:00:00','2026-01-03 00:00:00');");
    return db;
}
function addHistory(db:Database.Database, id:string, stage:string, url:string, actionOutcome:string, reason:string, source?:{status:string;metadata:string}) {
    const run=`run-${id}`,query=`query-${id}`,candidate=`candidate-${id}`;
    db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json) VALUES(?,?,?,'running','{}')").run(run,"job",stage);
    db.prepare("INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,preferred_source_tiers,freshness_requirement) VALUES(?,?,?,1,'x','topic','x','[]','evergreen')").run(query,run,"job");
    db.prepare("INSERT INTO research_discovery_candidates(id,research_run_id,query_id,url,normalized_url,domain,title,provider,provider_rank,discovered_at,discovery_status,score,reason,factors_json) VALUES(?,?,?,?,?,?,?,?,1,CURRENT_TIMESTAMP,'allowed',1,'x','{}')").run(candidate,run,query,url,url,new URL(url).hostname,"x","test");
    let sourceId:null|string=null;
    if(source) { sourceId=`source-${new URL(url).hostname.replace(/\W/g,"-")}`; db.prepare("INSERT INTO research_sources(id,job_id,url,status,metadata_json,http_status) VALUES(?,?,?,?,?,?) ON CONFLICT(job_id,url) DO UPDATE SET status=excluded.status,metadata_json=excluded.metadata_json").run(sourceId,"job",url,source.status,source.metadata,null); }
    db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,?,?,?)").run(`attempt-${id}`,run,candidate,"fetch_attempt",null,"ranked_permitted_candidate");
    db.prepare("INSERT INTO research_discovery_actions(id,research_run_id,candidate_id,outcome,source_id,reason) VALUES(?,?,?,?,?,?)").run(`action-${id}`,run,candidate,actionOutcome,sourceId,reason);
    db.prepare("UPDATE research_discovery_runs SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(run);
    return {run,candidate};
}

test("hard rejection and HTTP 403 become stage-terminal without another fetch slot",()=>{
    const db=dbWithStages();try{
        addHistory(db,"springer","stage-1","https://unknown.example/springer","blocked_by_policy","ssrf_or_redirect_policy_rejected");
        addHistory(db,"mdpi","stage-1","https://unknown.example/mdpi","fetch_failed","fetch_failed",{status:"failed",metadata:JSON.stringify({error:"Research HTTP status 403"})});
        assert.equal(researchFetchHistory(db,"job","stage-1","https://unknown.example/springer").reason,"historical_hard_fetch_rejection");
        assert.equal(researchFetchHistory(db,"job","stage-1","https://unknown.example/mdpi").reason,"historical_non_transient_fetch_failure");
        assert.equal(researchFetchHistory(db,"job","stage-1","https://fresh.example/new").disposition,"eligible");
    }finally{db.close();}
});

test("transient and generic failures are bounded, while one earlier failure remains retryable",()=>{
    const db=dbWithStages();try{
        addHistory(db,"generic-1","stage-1","https://iso.example/page","fetch_failed","fetch_failed",{status:"failed",metadata:JSON.stringify({error:"fetch_failed"})});
        assert.equal(researchFetchHistory(db,"job","stage-1","https://iso.example/page").disposition,"retryable");
        addHistory(db,"generic-2","stage-1","https://iso.example/page","fetch_failed","fetch_failed",{status:"failed",metadata:JSON.stringify({error:"fetch_failed"})});
        assert.equal(researchFetchHistory(db,"job","stage-1","https://iso.example/page").reason,"historical_fetch_retry_budget_exhausted");
        addHistory(db,"timeout-1","stage-1","https://retry.example/page","fetch_failed","fetch_failed",{status:"failed",metadata:JSON.stringify({error:"Research fetch timed out"})});
        assert.equal(researchFetchHistory(db,"job","stage-1","https://retry.example/page").disposition,"retryable");
    }finally{db.close();}
});

test("fetch history is scoped to the active research attempt and preserves queue fairness",()=>{
    const db=dbWithStages();try{
        for(const [id,url] of [["a","https://one.example"],["b","https://two.example"],["c","https://three.example"]] as const)
            addHistory(db,id,"stage-1",url,"blocked_by_policy","ssrf_or_redirect_policy_rejected");
        assert.equal(researchFetchHistory(db,"job","stage-1","https://one.example").disposition,"terminal_for_stage");
        assert.equal(researchFetchHistory(db,"job","stage-1","https://fresh.example/fourth").disposition,"eligible");
        assert.equal(researchFetchHistory(db,"job","stage-2","https://one.example").disposition,"eligible");
    }finally{db.close();}
});
