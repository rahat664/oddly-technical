import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Database from "better-sqlite3";
import { resolvePhase6BIsolatedDatabase } from "../core/isolated-phase6b-path.js";
import { verifyIsolatedPhase6BTarget } from "../core/isolated-phase6b-migration.js";

test("isolated Phase 6B setup accepts only the existing run database",()=>{
  const root=path.resolve("D:/OddlyTechnical/harness");
  const valid=path.join(root,"data","phase-runs","phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7","harness.sqlite");
  assert.equal(resolvePhase6BIsolatedDatabase(valid,root),valid);
  for(const invalid of [path.join(root,"data","harness.db"),path.join(root,"data","phase-runs","phase6b-airplane-window-not-a-guid","harness.sqlite"),path.join(root,"data","phase-runs","phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7","nested","harness.sqlite"),path.resolve(root,"..","outside.sqlite")]){
    assert.throws(()=>resolvePhase6BIsolatedDatabase(invalid,root),/isolated_phase6b_database_path_rejected/u);
  }
});

test("isolated migration guard accepts only the still-pending target topic gate",()=>{
  const db=new Database(":memory:");
  try{
    db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,topic TEXT,status TEXT,current_stage TEXT); CREATE TABLE approvals(id TEXT PRIMARY KEY,job_id TEXT,stage TEXT,status TEXT);");
    db.prepare("INSERT INTO jobs VALUES(?,?,?,?)").run("d1b77e91-e878-4d2c-ae41-289e940105b9","Why Airplane Windows Have a Tiny Hole","waiting_approval","topic_approval");
    db.prepare("INSERT INTO approvals VALUES('approval',?,'topic_approval','pending')").run("d1b77e91-e878-4d2c-ae41-289e940105b9");
    assert.doesNotThrow(()=>verifyIsolatedPhase6BTarget(db));
    db.prepare("UPDATE approvals SET status='approved'").run();
    assert.throws(()=>verifyIsolatedPhase6BTarget(db),/isolated_phase6b_pending_topic_approval_mismatch/u);
  }finally{db.close();}
});
