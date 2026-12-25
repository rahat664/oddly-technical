import type Database from "better-sqlite3";

const TARGET_JOB = "d1b77e91-e878-4d2c-ae41-289e940105b9";
const TARGET_TOPIC = "Why Airplane Windows Have a Tiny Hole";

export function verifyIsolatedPhase6BTarget(db: Database.Database): void {
  const job = db.prepare("SELECT topic,status,current_stage FROM jobs WHERE id=?").get(TARGET_JOB) as {topic:string;status:string;current_stage:string|null}|undefined;
  if (!job || job.topic !== TARGET_TOPIC || job.status !== "waiting_approval" || job.current_stage !== "topic_approval") {
    throw new Error("isolated_phase6b_target_job_state_mismatch");
  }
  const pending = db.prepare("SELECT count(*) AS n FROM approvals WHERE job_id=? AND stage='topic_approval' AND status='pending'").get(TARGET_JOB) as {n:number};
  if (pending.n !== 1) throw new Error("isolated_phase6b_pending_topic_approval_mismatch");
}
