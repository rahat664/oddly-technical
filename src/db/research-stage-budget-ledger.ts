import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { OperatorPrincipal } from "../operator/api/auth.js";

export const RESEARCH_BUDGET_OPERATIONS=["topic_evaluation","verification_initial","targeted_extraction","verification_after_local_review","source_extraction","verification_after_source_extraction","model_readiness","provider_health","llm_inference","other"] as const;
export const ResearchBudgetPolicyDefinitionSchema=z.object({
  schemaVersion:z.literal(1),globalLlmCallsPerStageRun:z.number().int().min(1).max(64),
  maxLlmCallsByOperation:z.record(z.enum(RESEARCH_BUDGET_OPERATIONS),z.number().int().min(0).max(64)),
  policyScope:z.literal("research_stage_run"),
  existingStageRunApplication:z.enum(["new_stage_runs_only","explicit_audited_reconciliation"]),
}).strict();
export type ResearchBudgetPolicyDefinition=z.infer<typeof ResearchBudgetPolicyDefinitionSchema>;
export const RESEARCH_BUDGET_POLICY_V1_TEMPLATE:ResearchBudgetPolicyDefinition=Object.freeze({schemaVersion:1,globalLlmCallsPerStageRun:64,
  maxLlmCallsByOperation:{topic_evaluation:8,verification_initial:40,targeted_extraction:8,verification_after_local_review:12,
    source_extraction:8,verification_after_source_extraction:40,model_readiness:4,provider_health:2,llm_inference:8,other:8},
  policyScope:"research_stage_run",existingStageRunApplication:"explicit_audited_reconciliation"});
export const RESEARCH_BUDGET_POLICY_V2_TEMPLATE:ResearchBudgetPolicyDefinition=Object.freeze({...RESEARCH_BUDGET_POLICY_V1_TEMPLATE,
  maxLlmCallsByOperation:{...RESEARCH_BUDGET_POLICY_V1_TEMPLATE.maxLlmCallsByOperation,source_extraction:16}});

export function researchBudgetDefinitionHash(definition:unknown):string{
  const parsed=ResearchBudgetPolicyDefinitionSchema.parse(definition);
  return crypto.createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
}
export function hasResearchStageBudgetLedgerSchema(db:Database.Database):boolean{
  try{
    const names=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(x=>x.name));
    const required=["research_budget_policies","research_budget_policy_events","research_budget_runtime","research_stage_budget_bindings","research_stage_budget_calls","research_stage_budget_call_outcomes","research_budget_schema_migrations","research_budget_governance_audit","research_stage_budget_admission_rejections","research_budget_historical_unreconciled"];
    if(!required.every(name=>names.has(name)))return false;
    const triggers=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(x=>x.name));
    return ["research_budget_policies_no_update","research_budget_policies_no_delete","research_budget_policy_events_no_update","research_budget_policy_events_no_delete",
      "research_budget_bindings_no_update","research_budget_bindings_no_delete","research_stage_budget_calls_no_update","research_stage_budget_calls_no_delete",
      "research_stage_budget_outcomes_no_update","research_stage_budget_outcomes_no_delete","research_budget_audit_no_update","research_budget_audit_no_delete",
      "research_budget_rejections_no_update","research_budget_rejections_no_delete","research_budget_unreconciled_no_update","research_budget_unreconciled_no_delete"].every(name=>triggers.has(name));
  }catch{return false;}
}
function assertBudgetAdministrator(db:Database.Database,actor:OperatorPrincipal):void{
  if(actor.role!=="admin")throw new Error("administrator_required");
  if(!db.prepare("SELECT 1 FROM operator_users WHERE id=? AND role='admin' AND disabled_at IS NULL").get(actor.id))throw new Error("research_budget_ledger_admin_invalid");
}
function appendBudgetAudit(db:Database.Database,input:{eventType:string;actor:OperatorPrincipal;policyId?:string;version?:number;definitionSha256?:string;stageRunId?:string;rationale:string;payload?:unknown},now:Date):void{
  db.prepare(`INSERT INTO research_budget_governance_audit(id,event_type,actor_operator_id,stage_run_id,policy_id,policy_version,definition_sha256,rationale,payload_json,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(),input.eventType,input.actor.id,input.stageRunId??null,input.policyId??null,input.version??null,
      input.definitionSha256??null,input.rationale,JSON.stringify(input.payload??{}),now.toISOString());
}

/** Additive only. Call from the audited migration, never from API startup. */
export function initializeResearchStageBudgetLedgerSchema(db:Database.Database,actor:OperatorPrincipal,now=new Date()):void{
  assertBudgetAdministrator(db,actor);
  const prerequisites=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN('jobs','stage_runs','research_discovery_runs','operator_users')").all() as {name:string}[]).map(x=>x.name));
  if(prerequisites.size!==4)throw new Error("research_budget_ledger_prerequisite_missing");
  const existed=hasResearchStageBudgetLedgerSchema(db);
  db.transaction(()=>{
    // Serialize this check with discovery creation, so a live provider run cannot
    // appear between preflight and the historical snapshot.
    const liveDiscovery=db.prepare("SELECT id FROM research_discovery_runs WHERE status='running' LIMIT 1").get() as {id:string}|undefined;
    if(liveDiscovery)throw new Error(`research_budget_live_discovery_present:${liveDiscovery.id}`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS research_budget_policies(
        id TEXT PRIMARY KEY,version INTEGER NOT NULL CHECK(version>0),definition_json TEXT NOT NULL,definition_sha256 TEXT NOT NULL CHECK(length(definition_sha256)=64),
        created_by_operator_id TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(id,version),
        FOREIGN KEY(created_by_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT);
      CREATE TABLE IF NOT EXISTS research_budget_policy_events(
        id TEXT PRIMARY KEY,policy_id TEXT NOT NULL,policy_version INTEGER NOT NULL,event_type TEXT NOT NULL CHECK(event_type IN('approved','revoked')),
        operator_id TEXT NOT NULL,rationale TEXT NOT NULL,created_at TEXT NOT NULL,
        FOREIGN KEY(policy_id,policy_version) REFERENCES research_budget_policies(id,version) ON DELETE RESTRICT,
        FOREIGN KEY(operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT);
      CREATE TABLE IF NOT EXISTS research_budget_runtime(
        id TEXT PRIMARY KEY CHECK(id='local'),active_policy_id TEXT,active_policy_version INTEGER,active_definition_sha256 TEXT,
        emergency_paused INTEGER NOT NULL DEFAULT 0 CHECK(emergency_paused IN(0,1)),updated_by_operator_id TEXT,updated_at TEXT NOT NULL,
        FOREIGN KEY(active_policy_id,active_policy_version) REFERENCES research_budget_policies(id,version) ON DELETE RESTRICT,
        FOREIGN KEY(updated_by_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT,
        CHECK((active_policy_id IS NULL AND active_policy_version IS NULL AND active_definition_sha256 IS NULL) OR
          (active_policy_id IS NOT NULL AND active_policy_version IS NOT NULL AND length(active_definition_sha256)=64)));
      CREATE TABLE IF NOT EXISTS research_stage_budget_bindings(
        id TEXT PRIMARY KEY,stage_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE RESTRICT,job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
        policy_id TEXT NOT NULL,policy_version INTEGER NOT NULL,definition_sha256 TEXT NOT NULL CHECK(length(definition_sha256)=64),
        previous_binding_id TEXT,operator_id TEXT,reason TEXT NOT NULL,created_at TEXT NOT NULL,
        FOREIGN KEY(policy_id,policy_version) REFERENCES research_budget_policies(id,version) ON DELETE RESTRICT,
        FOREIGN KEY(previous_binding_id) REFERENCES research_stage_budget_bindings(id) ON DELETE RESTRICT,
        FOREIGN KEY(operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT);
      CREATE INDEX IF NOT EXISTS idx_research_stage_budget_binding_latest ON research_stage_budget_bindings(stage_run_id,created_at,id);
      CREATE TABLE IF NOT EXISTS research_stage_budget_calls(
        call_id TEXT PRIMARY KEY,stage_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE RESTRICT,discovery_run_id TEXT REFERENCES research_discovery_runs(id) ON DELETE RESTRICT,
        operation TEXT NOT NULL,source_id TEXT,provider TEXT NOT NULL,model TEXT NOT NULL,call_kind TEXT NOT NULL CHECK(call_kind IN('live','historical_reconciled')),
        idempotency_key TEXT UNIQUE,admitted_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_research_stage_budget_calls_stage_op ON research_stage_budget_calls(stage_run_id,operation);
      CREATE TABLE IF NOT EXISTS research_stage_budget_call_outcomes(
        id TEXT PRIMARY KEY,call_id TEXT NOT NULL UNIQUE REFERENCES research_stage_budget_calls(call_id) ON DELETE RESTRICT,
        outcome TEXT NOT NULL CHECK(outcome IN('succeeded','failed','interrupted','uncertain','historical_reconciled')),
        failure_code TEXT,finished_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_budget_schema_migrations(
        id TEXT PRIMARY KEY,version INTEGER NOT NULL UNIQUE CHECK(version>0),actor_operator_id TEXT NOT NULL,database_path TEXT NOT NULL,
        backup_path TEXT NOT NULL,backup_sha256 TEXT NOT NULL CHECK(length(backup_sha256)=64),schema_sha256 TEXT NOT NULL CHECK(length(schema_sha256)=64),
        integrity TEXT NOT NULL CHECK(integrity='ok'),foreign_key_violations INTEGER NOT NULL CHECK(foreign_key_violations=0),created_at TEXT NOT NULL,
        FOREIGN KEY(actor_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT);
      CREATE TABLE IF NOT EXISTS research_budget_governance_audit(
        id TEXT PRIMARY KEY,event_type TEXT NOT NULL CHECK(event_type IN('schema_migrated','policy_created','policy_approved','policy_revoked','policy_activated','policy_rollback','stage_run_reconciled','call_reconciled','emergency_paused','emergency_resumed')),
        actor_operator_id TEXT NOT NULL,stage_run_id TEXT,policy_id TEXT,policy_version INTEGER,definition_sha256 TEXT,rationale TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,
        FOREIGN KEY(actor_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT,
        FOREIGN KEY(stage_run_id) REFERENCES stage_runs(id) ON DELETE RESTRICT,
        FOREIGN KEY(policy_id,policy_version) REFERENCES research_budget_policies(id,version) ON DELETE RESTRICT);
      CREATE TABLE IF NOT EXISTS research_stage_budget_admission_rejections(
        id TEXT PRIMARY KEY,stage_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE RESTRICT,discovery_run_id TEXT REFERENCES research_discovery_runs(id) ON DELETE RESTRICT,
        operation TEXT NOT NULL,rejection_code TEXT NOT NULL,global_used INTEGER NOT NULL,global_limit INTEGER NOT NULL,operation_used INTEGER NOT NULL,operation_limit INTEGER NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_budget_historical_unreconciled(
        id TEXT PRIMARY KEY,discovery_run_id TEXT NOT NULL UNIQUE REFERENCES research_discovery_runs(id) ON DELETE RESTRICT,
        stage_run_id TEXT REFERENCES stage_runs(id) ON DELETE RESTRICT,snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256)=64),
        reason TEXT NOT NULL CHECK(reason IN('closed_stage_usage_snapshot_missing','closed_stage_run_identity_missing','active_stage_run_usage_unreconciled')),
        charge_applied INTEGER NOT NULL CHECK(charge_applied=0),created_at TEXT NOT NULL);
      INSERT OR IGNORE INTO research_budget_runtime(id,updated_at) VALUES('local',CURRENT_TIMESTAMP);
      CREATE TRIGGER IF NOT EXISTS research_budget_policies_no_update BEFORE UPDATE ON research_budget_policies BEGIN SELECT RAISE(ABORT,'research_budget_policy_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_policies_no_delete BEFORE DELETE ON research_budget_policies BEGIN SELECT RAISE(ABORT,'research_budget_policy_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_policy_events_no_update BEFORE UPDATE ON research_budget_policy_events BEGIN SELECT RAISE(ABORT,'research_budget_policy_event_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_policy_events_no_delete BEFORE DELETE ON research_budget_policy_events BEGIN SELECT RAISE(ABORT,'research_budget_policy_event_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_bindings_no_update BEFORE UPDATE ON research_stage_budget_bindings BEGIN SELECT RAISE(ABORT,'research_stage_budget_binding_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_bindings_no_delete BEFORE DELETE ON research_stage_budget_bindings BEGIN SELECT RAISE(ABORT,'research_stage_budget_binding_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_stage_budget_calls_no_update BEFORE UPDATE ON research_stage_budget_calls BEGIN SELECT RAISE(ABORT,'research_stage_budget_call_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_stage_budget_calls_no_delete BEFORE DELETE ON research_stage_budget_calls BEGIN SELECT RAISE(ABORT,'research_stage_budget_calls_no_delete'); END;
      CREATE TRIGGER IF NOT EXISTS research_stage_budget_outcomes_no_update BEFORE UPDATE ON research_stage_budget_call_outcomes BEGIN SELECT RAISE(ABORT,'research_stage_budget_outcome_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_stage_budget_outcomes_no_delete BEFORE DELETE ON research_stage_budget_call_outcomes BEGIN SELECT RAISE(ABORT,'research_stage_budget_outcome_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_migrations_no_update BEFORE UPDATE ON research_budget_schema_migrations BEGIN SELECT RAISE(ABORT,'research_budget_migration_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_migrations_no_delete BEFORE DELETE ON research_budget_schema_migrations BEGIN SELECT RAISE(ABORT,'research_budget_migration_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_audit_no_update BEFORE UPDATE ON research_budget_governance_audit BEGIN SELECT RAISE(ABORT,'research_budget_audit_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_audit_no_delete BEFORE DELETE ON research_budget_governance_audit BEGIN SELECT RAISE(ABORT,'research_budget_audit_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_rejections_no_update BEFORE UPDATE ON research_stage_budget_admission_rejections BEGIN SELECT RAISE(ABORT,'research_budget_rejection_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_rejections_no_delete BEFORE DELETE ON research_stage_budget_admission_rejections BEGIN SELECT RAISE(ABORT,'research_budget_rejection_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_unreconciled_no_update BEFORE UPDATE ON research_budget_historical_unreconciled BEGIN SELECT RAISE(ABORT,'research_budget_unreconciled_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS research_budget_unreconciled_no_delete BEFORE DELETE ON research_budget_historical_unreconciled BEGIN SELECT RAISE(ABORT,'research_budget_unreconciled_immutable'); END;
    `);
    const runtime=db.prepare("SELECT active_policy_id FROM research_budget_runtime WHERE id='local'").get() as {active_policy_id:string|null}|undefined;
    if(!runtime?.active_policy_id){
      const definition=RESEARCH_BUDGET_POLICY_V1_TEMPLATE,serialized=JSON.stringify(definition),hash=researchBudgetDefinitionHash(definition),policyId="research-budget-default-v1";
      db.prepare("INSERT OR IGNORE INTO research_budget_policies(id,version,definition_json,definition_sha256,created_by_operator_id,created_at) VALUES(?,1,?,?,?,?)").run(policyId,serialized,hash,actor.id,now.toISOString());
      const policy=db.prepare("SELECT definition_sha256 FROM research_budget_policies WHERE id=? AND version=1").get(policyId) as {definition_sha256:string};
      if(policy.definition_sha256!==hash)throw new Error("research_budget_default_policy_hash_mismatch");
      db.prepare("INSERT OR IGNORE INTO research_budget_policy_events(id,policy_id,policy_version,event_type,operator_id,rationale,created_at) VALUES(?,?,1,'approved',?,?,?)").run(crypto.randomUUID(),policyId,actor.id,"Migration records the pre-existing v1 research ceilings without increasing them.",now.toISOString());
      db.prepare("UPDATE research_budget_runtime SET active_policy_id=?,active_policy_version=1,active_definition_sha256=?,updated_by_operator_id=?,updated_at=? WHERE id='local' AND active_policy_id IS NULL").run(policyId,hash,actor.id,now.toISOString());
    }
    // Reconcile already-recorded consumption once, retaining exact per-operation totals.
    const discoveries=db.prepare(`SELECT research_stage_run_id AS stageRunId,id AS discoveryRunId,job_id AS jobId,status,result_json AS resultJson
      FROM research_discovery_runs ORDER BY created_at,id`).all() as Array<{stageRunId:string|null;discoveryRunId:string;jobId:string;status:string;resultJson:string|null}>;
    for(const row of discoveries){
      const stage=row.stageRunId?db.prepare("SELECT job_id,status,stage FROM stage_runs WHERE id=?").get(row.stageRunId) as {job_id:string;status:string;stage:string}|undefined:undefined;
      if(row.stageRunId&&(!stage||stage.job_id!==row.jobId||stage.stage!=="research"))throw new Error(`research_budget_historical_stage_run_missing:${row.discoveryRunId}`);
      let parsed:any=null;let parseFailed=false;try{parsed=row.resultJson===null?null:JSON.parse(row.resultJson);}catch{parseFailed=true;}
      const usage=parsed?.usage;
      const usageValid=!parseFailed&&usage&&Number.isSafeInteger(usage.llm)&&usage.llm>=0&&usage.llmAttemptsByOperation;
      if(!stage||!usageValid){
        const activeResearchCount=(db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").get(row.jobId) as {n:number}).n;
        // A closed snapshot with a valid exact stage-run binding can be preserved
        // as unresolved without blocking independent stage runs. The bound run is
        // quarantined below, so its missing consumption cannot be spent again.
        // Missing identity while that job has an active research run remains
        // ambiguous and blocks migration; there is no safe stage to quarantine.
        if(!stage&&activeResearchCount>0)throw new Error(`research_budget_historical_active_usage_unreconciled:${row.discoveryRunId}`);
        const reason: "closed_stage_usage_snapshot_missing"|"closed_stage_run_identity_missing"|"active_stage_run_usage_unreconciled"=
          stage?.status==="running"?"active_stage_run_usage_unreconciled":stage?"closed_stage_usage_snapshot_missing":"closed_stage_run_identity_missing";
        const snapshotSha256=crypto.createHash("sha256").update(row.resultJson??"").digest("hex");
        db.prepare(`INSERT OR IGNORE INTO research_budget_historical_unreconciled(id,discovery_run_id,stage_run_id,snapshot_sha256,reason,charge_applied,created_at) VALUES(?,?,?,?,?,0,?)`)
          .run(crypto.randomUUID(),row.discoveryRunId,row.stageRunId,snapshotSha256,reason,now.toISOString());
        continue;
      }
      if(!row.stageRunId||!stage)throw new Error(`research_budget_historical_stage_run_identity_missing:${row.discoveryRunId}`);
      const prior=db.prepare("SELECT 1 FROM research_stage_budget_calls WHERE discovery_run_id=? AND call_kind='historical_reconciled' LIMIT 1").get(row.discoveryRunId);if(prior)continue;
      const active=db.prepare("SELECT active_policy_id,active_policy_version,active_definition_sha256 FROM research_budget_runtime WHERE id='local'").get() as any;
       const binding=db.prepare("SELECT id FROM research_stage_budget_bindings WHERE stage_run_id=? ORDER BY rowid DESC LIMIT 1").get(row.stageRunId) as {id:string}|undefined;
      if(!binding)db.prepare(`INSERT INTO research_stage_budget_bindings(id,stage_run_id,job_id,policy_id,policy_version,definition_sha256,reason,created_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(),row.stageRunId,stage.job_id,active.active_policy_id,active.active_policy_version,active.active_definition_sha256,"migration_baseline_policy_binding",now.toISOString());
      let total=0;
      for(const [operation,details] of Object.entries(usage.llmAttemptsByOperation) as Array<[string,any]>){
        if(!RESEARCH_BUDGET_OPERATIONS.includes(operation as typeof RESEARCH_BUDGET_OPERATIONS[number]))throw new Error(`research_budget_historical_operation_unknown:${operation}`);
        const count=Number(details?.attempts??0);if(!Number.isSafeInteger(count)||count<0)throw new Error("research_budget_historical_usage_invalid");total+=count;
        for(let i=0;i<count;i++){
          const id=`legacy:${row.discoveryRunId}:${operation}:${i+1}`;
          db.prepare(`INSERT OR IGNORE INTO research_stage_budget_calls(call_id,stage_run_id,discovery_run_id,operation,source_id,provider,model,call_kind,idempotency_key,admitted_at)
            VALUES(?,?,?,?,NULL,'historical_aggregate','historical_aggregate','historical_reconciled',?,?)`).run(id,row.stageRunId,row.discoveryRunId,operation,id,now.toISOString());
          db.prepare("INSERT OR IGNORE INTO research_stage_budget_call_outcomes(id,call_id,outcome,finished_at) VALUES(?,?,'historical_reconciled',?)").run(crypto.randomUUID(),id,now.toISOString());
        }
      }
      if(total!==usage.llm)throw new Error(`research_budget_historical_operation_usage_mismatch:${row.discoveryRunId}`);
    }
    if(!hasResearchStageBudgetLedgerSchema(db))throw new Error("research_budget_ledger_schema_incomplete");
    if((db.pragma("foreign_key_check") as unknown[]).length)throw new Error("research_budget_ledger_foreign_key_check_failed");
    if(!existed&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_budget_schema_migrations'").get()){
      // The audited CLI inserts its immutable backup/hash record after this schema transaction.
    }
  }).immediate();
}

export interface StageRunBudgetAdmission{admit(input:{stageRunId:string;discoveryRunId:string;jobId:string;operation:string;sourceId?:string;provider:string;model:string}):string;finish(callId:string,outcome:"succeeded"|"failed"|"interrupted",failureCode?:string):void;policy(stageRunId:string):{policyId:string;version:number;definitionSha256:string;definition:ResearchBudgetPolicyDefinition;globalLimit:number;operationLimits:Record<string,number>;emergencyPaused:boolean};}
function assertNoUnresolvedActiveHistory(db:Database.Database,stageRunId:string):void{
  const unresolved=db.prepare("SELECT discovery_run_id FROM research_budget_historical_unreconciled WHERE stage_run_id=? AND reason='active_stage_run_usage_unreconciled' LIMIT 1").get(stageRunId) as {discovery_run_id:string}|undefined;
  if(unresolved)throw new Error(`research_budget_stage_run_quarantined_unresolved_historical_usage:${unresolved.discovery_run_id}`);
}
export class ResearchStageRunBudgetLedger implements StageRunBudgetAdmission{
  constructor(private readonly db:Database.Database){if(!hasResearchStageBudgetLedgerSchema(db))throw new Error("research_budget_ledger_schema_unavailable");}
  policy(stageRunId:string){
    const row=this.db.prepare(`SELECT b.policy_id AS policyId,b.policy_version AS version,b.definition_sha256 AS definitionSha256,p.definition_json AS definitionJson,
      r.emergency_paused AS emergencyPaused FROM research_stage_budget_bindings b JOIN research_budget_policies p ON p.id=b.policy_id AND p.version=b.policy_version
      JOIN research_budget_runtime r ON r.id='local' WHERE b.stage_run_id=? ORDER BY b.rowid DESC LIMIT 1`).get(stageRunId) as any;
    if(!row)throw new Error("research_budget_stage_run_binding_missing");
    const hash=crypto.createHash("sha256").update(row.definitionJson).digest("hex");if(hash!==row.definitionSha256)throw new Error("research_budget_policy_hash_mismatch");
    const approved=this.db.prepare(`SELECT 1 FROM research_budget_policy_events e WHERE e.policy_id=? AND e.policy_version=? AND e.event_type='approved'
      AND NOT EXISTS(SELECT 1 FROM research_budget_policy_events x WHERE x.policy_id=e.policy_id AND x.policy_version=e.policy_version AND x.event_type='revoked' AND x.rowid>e.rowid) LIMIT 1`).get(row.policyId,row.version);
    if(!approved)throw new Error("research_budget_policy_not_approved");
    const definition=ResearchBudgetPolicyDefinitionSchema.parse(JSON.parse(row.definitionJson));
    return {policyId:row.policyId as string,version:row.version as number,definitionSha256:row.definitionSha256 as string,definition,
      globalLimit:definition.globalLlmCallsPerStageRun,operationLimits:definition.maxLlmCallsByOperation as Record<string,number>,emergencyPaused:row.emergencyPaused===1};
  }
  bindActiveStageRun(stageRunId:string,jobId:string,now=new Date()){
    const stage=this.db.prepare("SELECT job_id,stage,status FROM stage_runs WHERE id=?").get(stageRunId) as any;
    if(!stage||stage.job_id!==jobId||stage.stage!=="research"||stage.status!=="running")throw new Error("research_budget_stage_run_identity_invalid");
    assertNoUnresolvedActiveHistory(this.db,stageRunId);
    const existing=this.db.prepare("SELECT id FROM research_stage_budget_bindings WHERE stage_run_id=? LIMIT 1").get(stageRunId);if(existing)return this.policy(stageRunId);
    const runtime=this.db.prepare("SELECT active_policy_id,active_policy_version,active_definition_sha256,emergency_paused FROM research_budget_runtime WHERE id='local'").get() as any;
    if(runtime?.emergency_paused===1)throw new Error("research_budget_emergency_paused");if(!runtime?.active_policy_id)throw new Error("research_budget_policy_not_active");
    const policy=this.db.prepare("SELECT definition_json,definition_sha256 FROM research_budget_policies WHERE id=? AND version=?").get(runtime.active_policy_id,runtime.active_policy_version) as any;
    if(!policy||policy.definition_sha256!==runtime.active_definition_sha256||crypto.createHash("sha256").update(policy.definition_json).digest("hex").toLowerCase()!==policy.definition_sha256)throw new Error("research_budget_active_policy_invalid");
    this.db.prepare(`INSERT INTO research_stage_budget_bindings(id,stage_run_id,job_id,policy_id,policy_version,definition_sha256,reason,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(),stageRunId,jobId,runtime.active_policy_id,runtime.active_policy_version,runtime.active_definition_sha256,"initial_active_policy_binding",now.toISOString());
    return this.policy(stageRunId);
  }
  reconcileStageRun(stageRunId:string,actor:OperatorPrincipal,input:{policyId:string;version:number;definitionSha256:string;rationale:string},now=new Date()){
    assertBudgetAdministrator(this.db,actor);const rationale=input.rationale.trim();if(rationale.length<12||rationale.length>1000)throw new Error("research_budget_rationale_invalid");
    return this.db.transaction(()=>{
      const stage=this.db.prepare("SELECT job_id,status,stage FROM stage_runs WHERE id=?").get(stageRunId) as any;if(!stage||stage.stage!=="research"||stage.status!=="running")throw new Error("research_budget_stage_run_not_active");
      const runtime=this.db.prepare("SELECT active_policy_id,active_policy_version,active_definition_sha256,emergency_paused FROM research_budget_runtime WHERE id='local'").get() as any;
      if(runtime.emergency_paused===1)throw new Error("research_budget_emergency_paused");if(runtime.active_policy_id!==input.policyId||runtime.active_policy_version!==input.version||runtime.active_definition_sha256!==input.definitionSha256)throw new Error("research_budget_reconcile_policy_not_active");
       const current=this.db.prepare("SELECT id FROM research_stage_budget_bindings WHERE stage_run_id=? ORDER BY rowid DESC LIMIT 1").get(stageRunId) as {id:string}|undefined;
      const policy=this.db.prepare("SELECT definition_json,definition_sha256 FROM research_budget_policies WHERE id=? AND version=?").get(input.policyId,input.version) as any;
      if(!policy||policy.definition_sha256!==input.definitionSha256||crypto.createHash("sha256").update(policy.definition_json).digest("hex")!==input.definitionSha256)throw new Error("research_budget_policy_hash_mismatch");
      if(current&&this.policy(stageRunId).policyId===input.policyId&&this.policy(stageRunId).version===input.version)throw new Error("research_budget_stage_run_policy_already_bound");
      const id=crypto.randomUUID();this.db.prepare(`INSERT INTO research_stage_budget_bindings(id,stage_run_id,job_id,policy_id,policy_version,definition_sha256,previous_binding_id,operator_id,reason,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id,stageRunId,stage.job_id,input.policyId,input.version,input.definitionSha256,current?.id??null,actor.id,rationale,now.toISOString());
       appendBudgetAudit(this.db,{eventType:"stage_run_reconciled",actor,policyId:input.policyId,version:input.version,definitionSha256:input.definitionSha256,stageRunId,
         rationale,payload:{previousBindingId:current?.id??null,preservedChargedCallCount:(this.db.prepare("SELECT count(*) AS n FROM research_stage_budget_calls WHERE stage_run_id=?").get(stageRunId) as {n:number}).n}},now);
      return this.policy(stageRunId);
    }).immediate();
  }
  admit(input:{stageRunId:string;discoveryRunId:string;jobId:string;operation:string;sourceId?:string;provider:string;model:string}){
    const result=this.db.transaction(()=>{
      const stage=this.db.prepare("SELECT job_id,stage,status FROM stage_runs WHERE id=?").get(input.stageRunId) as any;
      if(!stage||stage.job_id!==input.jobId||stage.stage!=="research"||stage.status!=="running")throw new Error("research_budget_stage_run_identity_invalid");
      assertNoUnresolvedActiveHistory(this.db,input.stageRunId);
      const discovery=this.db.prepare("SELECT job_id,research_stage_run_id,status FROM research_discovery_runs WHERE id=?").get(input.discoveryRunId) as any;
      if(!discovery||discovery.job_id!==input.jobId||discovery.research_stage_run_id!==input.stageRunId||discovery.status!=="running")throw new Error("research_budget_discovery_binding_invalid");
      const policy=this.policy(input.stageRunId);if(policy.emergencyPaused)throw new Error("research_budget_emergency_paused");
      const maxForOperation=policy.operationLimits[input.operation];if(maxForOperation===undefined)throw new Error("research_budget_operation_not_authorized");
      const total=(this.db.prepare("SELECT count(*) AS n FROM research_stage_budget_calls WHERE stage_run_id=?").get(input.stageRunId) as {n:number}).n;
      const operationTotal=(this.db.prepare("SELECT count(*) AS n FROM research_stage_budget_calls WHERE stage_run_id=? AND operation=?").get(input.stageRunId,input.operation) as {n:number}).n;
      const rejectionCode=total>=policy.globalLimit?"research_global_llm_budget_exhausted":operationTotal>=maxForOperation?"research_operation_llm_budget_exhausted":null;
      if(rejectionCode){this.db.prepare(`INSERT INTO research_stage_budget_admission_rejections(id,stage_run_id,discovery_run_id,operation,rejection_code,global_used,global_limit,operation_used,operation_limit,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(),input.stageRunId,input.discoveryRunId,input.operation,rejectionCode,total,policy.globalLimit,operationTotal,maxForOperation,new Date().toISOString());return{rejectionCode};}
      const callId=crypto.randomUUID();this.db.prepare(`INSERT INTO research_stage_budget_calls(call_id,stage_run_id,discovery_run_id,operation,source_id,provider,model,call_kind,idempotency_key,admitted_at)
        VALUES(?,?,?,?,?,?,?,'live',?,?)`).run(callId,input.stageRunId,input.discoveryRunId,input.operation,input.sourceId??null,input.provider,input.model,callId,new Date().toISOString());
      return{callId};
    }).immediate();
    if("rejectionCode" in result)throw new Error(result.rejectionCode);
    return result.callId;
  }
  finish(callId:string,outcome:"succeeded"|"failed"|"interrupted",failureCode?:string){
    this.db.prepare("INSERT INTO research_stage_budget_call_outcomes(id,call_id,outcome,failure_code,finished_at) VALUES(?,?,?,?,?)")
      .run(crypto.randomUUID(),callId,outcome,failureCode?.slice(0,160)??null,new Date().toISOString());
  }
  reconcileUnfinishedCall(callId:string,actor:OperatorPrincipal,rationale:string,now=new Date()){
    assertBudgetAdministrator(this.db,actor);const reason=rationale.trim();if(reason.length<12||reason.length>1000)throw new Error("research_budget_rationale_invalid");
    return this.db.transaction(()=>{
      const call=this.db.prepare("SELECT stage_run_id AS stageRunId,operation FROM research_stage_budget_calls WHERE call_id=?").get(callId) as {stageRunId:string;operation:string}|undefined;
      if(!call)throw new Error("research_budget_call_not_found");
      if(this.db.prepare("SELECT 1 FROM research_stage_budget_call_outcomes WHERE call_id=?").get(callId))throw new Error("research_budget_call_already_reconciled");
      this.db.prepare("INSERT INTO research_stage_budget_call_outcomes(id,call_id,outcome,failure_code,finished_at) VALUES(?,?,'uncertain','operator_reconciled_uncertain',?)").run(crypto.randomUUID(),callId,now.toISOString());
      appendBudgetAudit(this.db,{eventType:"call_reconciled",actor,stageRunId:call.stageRunId,rationale,payload:{callId,operation:call.operation,outcome:"uncertain",chargedUsagePreserved:true}},now);
      return{callId,stageRunId:call.stageRunId,operation:call.operation,outcome:"uncertain" as const,charged:true};
    }).immediate();
  }
  usage(stageRunId:string){const policy=this.policy(stageRunId);const total=(this.db.prepare("SELECT count(*) AS n FROM research_stage_budget_calls WHERE stage_run_id=?").get(stageRunId) as {n:number}).n;
    const rows=this.db.prepare("SELECT operation,count(*) AS n FROM research_stage_budget_calls WHERE stage_run_id=? GROUP BY operation").all(stageRunId) as Array<{operation:string;n:number}>;
    const byOperation=Object.fromEntries(rows.map(row=>[row.operation,row.n]));return {globalUsed:total,globalLimit:policy.globalLimit,globalRemaining:Math.max(0,policy.globalLimit-total),byOperation,operationLimits:policy.operationLimits};}
}

export function createResearchBudgetPolicy(db:Database.Database,actor:OperatorPrincipal,definition:unknown,rationale="Created immutable research budget policy draft.",now=new Date()){
  assertBudgetAdministrator(db,actor);const parsed=ResearchBudgetPolicyDefinitionSchema.parse(definition);
  const reason=rationale.trim();if(reason.length<12||reason.length>1000)throw new Error("research_budget_rationale_invalid");
  return db.transaction(()=>{const open=db.prepare(`SELECT 1 FROM research_budget_policies p WHERE NOT EXISTS(SELECT 1 FROM research_budget_policy_events e WHERE e.policy_id=p.id AND e.policy_version=p.version) LIMIT 1`).get();if(open)throw new Error("research_budget_policy_draft_already_open");
    const version=(db.prepare("SELECT COALESCE(MAX(version),0)+1 AS n FROM research_budget_policies").get() as {n:number}).n,id=crypto.randomUUID(),serialized=JSON.stringify(parsed),hash=researchBudgetDefinitionHash(parsed);
    db.prepare("INSERT INTO research_budget_policies(id,version,definition_json,definition_sha256,created_by_operator_id,created_at) VALUES(?,?,?,?,?,?)").run(id,version,serialized,hash,actor.id,now.toISOString());
    appendBudgetAudit(db,{eventType:"policy_created",actor,policyId:id,version,definitionSha256:hash,rationale:reason,payload:{definition:parsed}},now);
    return{id,version,definition:parsed,definitionSha256:hash,status:"DRAFT" as const};
  }).immediate();
}
export function decideResearchBudgetPolicy(db:Database.Database,actor:OperatorPrincipal,input:{policyId:string;version:number;definitionSha256:string;decision:"approved"|"revoked";rationale:string},now=new Date()){
  assertBudgetAdministrator(db,actor);const rationale=input.rationale.trim();if(rationale.length<12||rationale.length>1000)throw new Error("research_budget_rationale_invalid");
  return db.transaction(()=>{const row=db.prepare("SELECT definition_json,definition_sha256 FROM research_budget_policies WHERE id=? AND version=?").get(input.policyId,input.version) as any;if(!row||row.definition_sha256!==input.definitionSha256||crypto.createHash("sha256").update(row.definition_json).digest("hex")!==row.definition_sha256)throw new Error("research_budget_policy_hash_mismatch");
    const latest=db.prepare("SELECT event_type FROM research_budget_policy_events WHERE policy_id=? AND policy_version=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(input.policyId,input.version) as {event_type:string}|undefined;
    if(input.decision==="approved"&&latest)throw new Error("research_budget_policy_already_decided");
    if(input.decision==="revoked"&&(!latest||latest.event_type!=="approved"))throw new Error("research_budget_policy_not_approved");
    const id=crypto.randomUUID();db.prepare("INSERT INTO research_budget_policy_events(id,policy_id,policy_version,event_type,operator_id,rationale,created_at) VALUES(?,?,?,?,?,?,?)").run(id,input.policyId,input.version,input.decision,actor.id,rationale,now.toISOString());
    appendBudgetAudit(db,{eventType:input.decision==="approved"?"policy_approved":"policy_revoked",actor,policyId:input.policyId,version:input.version,definitionSha256:row.definition_sha256,rationale},now);
    return{id,policyId:input.policyId,version:input.version,decision:input.decision,definitionSha256:row.definition_sha256};
  }).immediate();
}
export function activateResearchBudgetPolicy(db:Database.Database,actor:OperatorPrincipal,input:{policyId:string;version:number;definitionSha256:string;expectedCurrentPolicyId:string|null;expectedCurrentVersion:number|null;expectedCurrentDefinitionSha256:string|null;rationale:string},now=new Date()){
  assertBudgetAdministrator(db,actor);const rationale=input.rationale.trim();if(rationale.length<12||rationale.length>1000)throw new Error("research_budget_rationale_invalid");
  return db.transaction(()=>{const runtime=db.prepare("SELECT active_policy_id,active_policy_version,active_definition_sha256,emergency_paused FROM research_budget_runtime WHERE id='local'").get() as any;
    if((runtime.active_policy_id??null)!==input.expectedCurrentPolicyId||(runtime.active_policy_version??null)!==input.expectedCurrentVersion||(runtime.active_definition_sha256??null)!==input.expectedCurrentDefinitionSha256)throw new Error("research_budget_policy_stale_runtime");
    const policy=db.prepare("SELECT definition_json,definition_sha256 FROM research_budget_policies WHERE id=? AND version=?").get(input.policyId,input.version) as any;if(!policy||policy.definition_sha256!==input.definitionSha256||crypto.createHash("sha256").update(policy.definition_json).digest("hex")!==policy.definition_sha256)throw new Error("research_budget_policy_hash_mismatch");
    const approved=db.prepare("SELECT 1 FROM research_budget_policy_events e WHERE e.policy_id=? AND e.policy_version=? AND e.event_type='approved' AND NOT EXISTS(SELECT 1 FROM research_budget_policy_events x WHERE x.policy_id=e.policy_id AND x.policy_version=e.policy_version AND x.event_type='revoked' AND x.rowid>e.rowid) LIMIT 1").get(input.policyId,input.version);if(!approved)throw new Error("research_budget_policy_not_approved");
    const currentPolicyId=runtime.active_policy_id as string|null,currentVersion=runtime.active_policy_version as number|null;
    db.prepare("UPDATE research_budget_runtime SET active_policy_id=?,active_policy_version=?,active_definition_sha256=?,updated_by_operator_id=?,updated_at=? WHERE id='local'").run(input.policyId,input.version,input.definitionSha256,actor.id,now.toISOString());
    appendBudgetAudit(db,{eventType:currentVersion!==null&&input.version<currentVersion?"policy_rollback":"policy_activated",actor,policyId:input.policyId,version:input.version,definitionSha256:input.definitionSha256,rationale,payload:{previousPolicyId:currentPolicyId,previousVersion:currentVersion}},now);
    return{policyId:input.policyId,version:input.version,definitionSha256:input.definitionSha256,activatedAt:now.toISOString()};
  }).immediate();
}
export function setResearchBudgetEmergencyPause(db:Database.Database,actor:OperatorPrincipal,input:{paused:boolean;rationale:string},now=new Date()){
  assertBudgetAdministrator(db,actor);const rationale=input.rationale.trim();if(rationale.length<12||rationale.length>1000)throw new Error("research_budget_rationale_invalid");
  return db.transaction(()=>{db.prepare("UPDATE research_budget_runtime SET emergency_paused=?,updated_by_operator_id=?,updated_at=? WHERE id='local'").run(input.paused?1:0,actor.id,now.toISOString());
    appendBudgetAudit(db,{eventType:input.paused?"emergency_paused":"emergency_resumed",actor,rationale},now);return{paused:input.paused,at:now.toISOString(),rationale};}).immediate();
}
