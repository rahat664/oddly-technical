import type Database from "better-sqlite3";
import crypto from "node:crypto";
import type { PipelineStage } from "../core/pipeline-stage.js";

export function hasAutonomousEditorialProgressionSchema(db:Database.Database):boolean {
  try{const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(x=>x.name));
  const indexes=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as {name:string}[]).map(x=>x.name));
  const triggers=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(x=>x.name));
  return tables.has("autonomous_editorial_runtime")&&tables.has("autonomous_stage_decisions")&&indexes.has("idx_autonomous_stage_decisions_job")&&triggers.has("autonomous_stage_decisions_no_update")&&triggers.has("autonomous_stage_decisions_no_delete")&&triggers.has("autonomous_editorial_runtime_no_delete");}catch{return false;}
}

/** True only for an explicitly activated, currently approved policy bound to this stage. */
export function isAutonomousEditorialStageActivated(db:Database.Database,stage:PipelineStage):boolean {
  if(stage!=="topic_approval"&&stage!=="script_approval")return false;
  if(!hasAutonomousEditorialProgressionSchema(db))return false;
  const row=db.prepare(`SELECT r.enabled,r.policy_id,r.policy_version,p.definition_json,p.definition_sha256
    FROM autonomous_editorial_runtime r JOIN autonomous_editorial_policies p ON p.id=r.policy_id AND p.version=r.policy_version
    WHERE r.id='local'`).get() as any;
  const paused=db.prepare("SELECT emergency_paused FROM autonomous_production_config WHERE id='local'").get() as {emergency_paused:number}|undefined;
  if(paused?.emergency_paused===1)return false;
  if(!row||row.enabled!==1||!row.policy_id||!row.policy_version||crypto.createHash("sha256").update(row.definition_json).digest("hex")!==row.definition_sha256)return false;
  const approved=db.prepare(`SELECT 1 FROM autonomous_editorial_policy_events e WHERE e.policy_id=? AND e.policy_version=? AND e.event_type='approved'
    AND NOT EXISTS(SELECT 1 FROM autonomous_editorial_policy_events r WHERE r.policy_id=e.policy_id AND r.policy_version=e.policy_version AND r.event_type='revoked' AND r.created_at>e.created_at) LIMIT 1`).get(row.policy_id,row.policy_version);
  if(!approved)return false;
  try { const definition=JSON.parse(row.definition_json);return definition.automaticEditorialApprovals?.enabled===true&&Array.isArray(definition.automaticEditorialApprovals.stages)&&definition.automaticEditorialApprovals.stages.includes(stage); } catch { return false; }
}

export function getAutonomousEditorialDecision(db:Database.Database,jobId:string,stage:string,stageRunId:string):{id:string;decision:"approved"|"held";policy_id:string;policy_version:number;policy_sha256:string;evidence_json:string}|undefined {
  if(!hasAutonomousEditorialProgressionSchema(db))return undefined;
  return db.prepare("SELECT id,decision,policy_id,policy_version,policy_sha256,evidence_json FROM autonomous_stage_decisions WHERE job_id=? AND stage=? AND stage_run_id=?").get(jobId,stage,stageRunId) as any;
}
