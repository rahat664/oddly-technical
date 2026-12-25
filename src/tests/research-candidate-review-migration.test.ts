import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { migrateResearchCandidateReviewV13ToV14 } from "../db/research-candidate-review-v14.js";

function v13Database() {
    const db=new Database(":memory:"); db.pragma("foreign_keys=ON"); initializeSchema(db);
    db.exec("DROP TRIGGER candidate_reviews_update_blocked; DROP TRIGGER candidate_reviews_delete_blocked; DROP TABLE research_candidate_reviews; ALTER TABLE research_discovery_runs DROP COLUMN research_stage_run_id; PRAGMA user_version=13; UPDATE harness_meta SET value='13' WHERE key='schema_version';");
    db.exec("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','QR','running','research');");
    db.exec("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at) VALUES('stage','job','research','completed',6,'2026-01-01 00:00:00','2026-01-02 00:00:00');");
    db.exec("INSERT INTO research_discovery_runs(id,job_id,status,config_json,created_at,finished_at) VALUES('run','job','completed','{}','2026-01-01 12:00:00','2026-01-01 12:01:00');");
    return db;
}

test("v13 to v14 backfills discovery stage binding and restores immutability",()=>{
    const db=v13Database(); try {
        initializeSchema(db);
        assert.equal(db.pragma("user_version",{simple:true}),14);
        assert.equal((db.prepare("SELECT research_stage_run_id FROM research_discovery_runs WHERE id='run'").get() as {research_stage_run_id:string}).research_stage_run_id,"stage");
        assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_candidate_reviews'").get());
        assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='discovery_run_terminal'").get());
        assert.deepEqual(db.pragma("foreign_key_check"),[]);
        assert.throws(()=>db.prepare("UPDATE research_discovery_runs SET result_json='changed' WHERE id='run'").run(),/Discovery history is immutable/);
    } finally { db.close(); }
});

test("v14 migration rollback restores v13 trigger, schema and data after failure",()=>{
    const db=v13Database(); try {
        assert.throws(()=>db.transaction(()=>migrateResearchCandidateReviewV13ToV14(db,true))(),/simulated candidate-review migration failure/);
        assert.equal(db.pragma("user_version",{simple:true}),13);
        assert.ok(!(db.prepare("SELECT 1 FROM pragma_table_info('research_discovery_runs') WHERE name='research_stage_run_id'").get()));
        assert.ok(!(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_candidate_reviews'").get()));
        assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='discovery_run_terminal'").get());
        assert.throws(()=>db.prepare("UPDATE research_discovery_runs SET result_json='changed' WHERE id='run'").run(),/Discovery history is immutable/);
    } finally { db.close(); }
});
