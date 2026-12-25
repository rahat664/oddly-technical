import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob, getJobById } from "../db/jobs.js";
import { advancePipelineStage } from "../db/stages.js";

function fixture(status: "pending" | "approved" | "rejected" = "approved") {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initializeSchema(db);
  const job = createJob(db, { brandId: "oddly-technical", contentType: "short", topic: "Final approval" });
  const runId = "final-approval-run";
  db.prepare("UPDATE jobs SET status='waiting_approval',current_stage='final_approval' WHERE id=?").run(job.id);
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP)").run(runId, job.id, "final_approval", "running", 1);
  db.prepare("INSERT INTO approvals(id,job_id,stage_run_id,stage,status,note) VALUES(?,?,?,?,?,?)").run("final-approval-decision", job.id, runId, "final_approval", status, "operator decision");
  return { db, jobId: job.id, runId, approvalId: "final-approval-decision" };
}

test("approved final approval completes the terminal pipeline and preserves the decision", () => {
  const f = fixture();
  try {
    const before = f.db.prepare("SELECT * FROM approvals WHERE id=?").get(f.approvalId);
    const runCount = (f.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=?").get(f.jobId) as any).n;
    advancePipelineStage(f.db, f.jobId);
    const job = getJobById(f.db, f.jobId);
    assert.equal(job?.status, "completed");
    assert.equal(job?.current_stage, null);
    assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.runId) as any).status, "completed");
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='pipeline_completed'").get(f.jobId) as any).n, 1);
    const event = f.db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='pipeline_completed'").get(f.jobId) as any;
    assert.equal(JSON.parse(event.payload_json).completedStage, "final_approval");
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=?").get(f.jobId) as any).n, runCount);
    assert.deepEqual(f.db.prepare("SELECT * FROM approvals WHERE id=?").get(f.approvalId), before);
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM approvals WHERE job_id=?").get(f.jobId) as any).n, 1);
  } finally { f.db.close(); }
});

test("pending final approval blocks terminal advancement without mutation", () => {
  const f = fixture("pending");
  try {
    assert.throws(() => advancePipelineStage(f.db, f.jobId), /Approval required/);
    assert.deepEqual(getJobById(f.db, f.jobId)?.status, "waiting_approval");
    assert.equal(getJobById(f.db, f.jobId)?.current_stage, "final_approval");
    assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.runId) as any).status, "running");
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='pipeline_completed'").get(f.jobId) as any).n, 0);
  } finally { f.db.close(); }
});

test("rejected final approval blocks terminal advancement", () => {
  const f = fixture("rejected");
  try {
    assert.throws(() => advancePipelineStage(f.db, f.jobId), /Approval was rejected/);
    assert.equal(getJobById(f.db, f.jobId)?.status, "waiting_approval");
    assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.runId) as any).status, "running");
  } finally { f.db.close(); }
});

test("stale approved final approval cannot authorize a newer stage run", () => {
  const f = fixture("approved");
  try {
    const newer = "final-approval-run-b";
    f.db.prepare("UPDATE stage_runs SET status='blocked' WHERE id=?").run(f.runId);
    f.db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP)").run(newer, f.jobId, "final_approval", "running", 2);
    f.db.prepare("UPDATE jobs SET current_stage='final_approval' WHERE id=?").run(f.jobId);
    assert.throws(() => advancePipelineStage(f.db, f.jobId), /Approval record missing/);
    assert.equal(getJobById(f.db, f.jobId)?.status, "waiting_approval");
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='pipeline_completed'").get(f.jobId) as any).n, 0);
  } finally { f.db.close(); }
});

test("approval for another stage cannot authorize final approval", () => {
  const f = fixture("approved");
  try {
    f.db.prepare("UPDATE approvals SET stage='topic_approval' WHERE id=?").run(f.approvalId);
    assert.throws(() => advancePipelineStage(f.db, f.jobId), /Approval record missing/);
    assert.equal(getJobById(f.db, f.jobId)?.current_stage, "final_approval");
  } finally { f.db.close(); }
});

test("terminal final approval advancement is safely non-repeatable", () => {
  const f = fixture();
  try {
    advancePipelineStage(f.db, f.jobId);
    assert.throws(() => advancePipelineStage(f.db, f.jobId), /no active pipeline stage/i);
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='pipeline_completed'").get(f.jobId) as any).n, 1);
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=?").get(f.jobId) as any).n, 1);
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM approvals WHERE job_id=?").get(f.jobId) as any).n, 1);
  } finally { f.db.close(); }
});
