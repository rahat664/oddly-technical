import Database from "better-sqlite3";
import { getDatabasePath } from "../db/database.js";
import { hasAutonomousProductionSchema } from "../db/autonomous-production-schema.js";
import { AutonomousProductionWorker, getAutonomousProductionConfig } from "../core/autonomous-production.js";
import { StageExecutionManager } from "../operator/api/stage-execution.js";
import { OrchestrationManager } from "../operator/api/orchestration.js";
import { hasOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { getJobById } from "../db/jobs.js";

async function main(){
 if(process.env.AUTONOMOUS_PRODUCTION_WORKER_ENABLED!=="true"){console.log("Autonomous production worker is disabled. Set AUTONOMOUS_PRODUCTION_WORKER_ENABLED=true only for an explicitly approved local start.");return}
 const db=new Database(getDatabasePath());db.pragma("foreign_keys=ON");db.pragma("busy_timeout=5000");
 if(!hasAutonomousProductionSchema(db)){db.close();throw new Error("autonomous_production_schema_unavailable_run_audited_migration")}
 const config=getAutonomousProductionConfig(db);if(!config?.enabled||config.emergencyPaused){db.close();throw new Error(config?.emergencyPaused?"autonomous_production_emergency_paused":"autonomous_production_schedule_disabled")}
 if(!hasOperatorExecutionSchema(db)){db.close();throw new Error("operator_execution_schema_unavailable_apply_its_audited_migration_before_autonomous_pipeline_execution")}
 const orchestrations=new OrchestrationManager(db,new StageExecutionManager(db));
 orchestrations.recoverAfterRestart();
 for(const prior of db.prepare("SELECT id,job_id FROM operator_orchestrations WHERE status='interrupted'").all() as {id:string;job_id:string}[]){try{await orchestrations.resume(prior.job_id,prior.id)}catch(error){console.error(JSON.stringify({event:"autonomous_orchestration_recovery_held",orchestrationId:prior.id,jobId:prior.job_id,reason:error instanceof Error&&/^[A-Za-z0-9_.:-]{1,120}$/u.test(error.message)?error.message:"operator_recovery_required"}))}}
 const worker=new AutonomousProductionWorker(db,{pollIntervalMs:30_000,leaseMs:90_000,onJobCreated:async jobId=>{const job=getJobById(db,jobId);if(!job?.current_stage)throw new Error("autonomous_job_pipeline_stage_missing");const run=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage=? AND status='running'").get(jobId,job.current_stage) as {id:string}|undefined;if(!run)throw new Error("autonomous_job_active_stage_run_missing");await orchestrations.start(jobId,job.current_stage,run.id,true)},onError:error=>console.error(JSON.stringify({event:"autonomous_production_cycle_failed",reason:error instanceof Error&&/^[A-Za-z0-9_.:-]{1,120}$/u.test(error.message)?error.message:"autonomous_run_failed"}))});let stopping=false;let active:Promise<void>|null=null;
 const stop=()=>{if(stopping)return;stopping=true;active=worker.stop().finally(()=>db.close());};process.once("SIGINT",stop);process.once("SIGTERM",stop);
 worker.start();console.log(JSON.stringify({event:"autonomous_production_worker_started",pid:process.pid,workerId:worker.workerId,databasePath:getDatabasePath(),timezone:config.timezone,scheduleLocalTime:config.scheduleLocalTime,contentMode:config.contentMode,automaticEditorialApprovalEnabled:false,providerPublicationEnabled:false}));
 while(!stopping){await new Promise(resolve=>setTimeout(resolve,10_000));const fresh=getAutonomousProductionConfig(db);if(!fresh?.enabled||fresh.emergencyPaused){stop();break}}
 await active;
}
main().catch(error=>{console.error(error instanceof Error?error.message:"autonomous_production_worker_failed");process.exitCode=1});
