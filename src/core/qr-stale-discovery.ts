import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { abandonStaleQrResearchDiscovery, QR_STALE_DISCOVERY_ID, QR_STALE_DISCOVERY_JOB_ID, QR_STALE_DISCOVERY_PARENT_ID } from "../db/research-discovery-recovery.js";
import { PHASE_4C4H_AUTHORIZED_BINDING, type ResearchInvocationLockOwner } from "./phase-4c4h-bound-execution.js";

const RECOVERY_RUN="b10dfa12-176a-4fec-b587-dd421a1fb73d";
const MIN_STALE_MINUTES=60;

export interface QrStaleDiscoveryDispositionResult {
    disposition:"abandoned"|"already_abandoned";discoveryRunId:string;parentStageRunId:string;ownerPid:number;ownerStartedAt:string;ownerArchiveName:string;
}

export function applyGuardedQrStaleDiscoveryDisposition(db:Database.Database,artifactRoot:string,options:{phaseId:string;attemptId:string;now?:Date;pidIsAlive?:(pid:number)=>boolean;ownedLock?:ResearchInvocationLockOwner}):QrStaleDiscoveryDispositionResult {
    if(options.phaseId!==PHASE_4C4H_AUTHORIZED_BINDING.phaseId||options.attemptId!==PHASE_4C4H_AUTHORIZED_BINDING.attemptId)
        throw new Error("qr_stale_discovery_phase_binding_mismatch");
    const now=options.now??new Date();
    if(!Number.isFinite(now.getTime()))throw new Error("qr_stale_discovery_clock_invalid");
    const liveLock=path.join(artifactRoot,".phase-4c4h-research-invocation.lock");
    if(fs.existsSync(liveLock)){
        let owner:any;try{owner=JSON.parse(fs.readFileSync(liveLock,"utf8"));}catch{throw new Error("qr_stale_discovery_invocation_lock_active");}
        if(!options.ownedLock||options.ownedLock.pid!==process.pid||owner.pid!==options.ownedLock.pid||owner.startedAt!==options.ownedLock.startedAt)
            throw new Error("qr_stale_discovery_invocation_lock_active");
    } else if(options.ownedLock) throw new Error("qr_stale_discovery_owned_lock_missing");
    const recoveryEvents=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_rework_started' ORDER BY id").all(QR_STALE_DISCOVERY_JOB_ID) as {payload_json:string}[];
    const event=recoveryEvents.map(row=>{try{return JSON.parse(row.payload_json)}catch{return null}})
        .find(value=>value?.newResearchStageRunId===RECOVERY_RUN&&value?.staleResearchLockArchived);
    const prior=event?.staleResearchLockArchived;
    if(!prior||!Number.isInteger(prior.pid)||typeof prior.startedAt!=="string"||typeof prior.archiveName!=="string"||
        path.basename(prior.archiveName)!==prior.archiveName||!prior.archiveName.startsWith(".phase-4c4h-research-invocation.lock.stale-"))
        throw new Error("qr_stale_discovery_owner_archive_missing");
    const archivedPath=path.join(artifactRoot,prior.archiveName);
    if(!fs.existsSync(archivedPath))throw new Error("qr_stale_discovery_owner_archive_missing");
    let archivedOwner:any;
    try{archivedOwner=JSON.parse(fs.readFileSync(archivedPath,"utf8"));}catch{throw new Error("qr_stale_discovery_owner_archive_invalid");}
    if(archivedOwner.pid!==prior.pid||archivedOwner.startedAt!==prior.startedAt)throw new Error("qr_stale_discovery_owner_archive_mismatch");
    let alive:boolean;
    if(options.pidIsAlive)alive=options.pidIsAlive(prior.pid);
    else {try{process.kill(prior.pid,0);alive=true;}catch(error){alive=(error as NodeJS.ErrnoException).code!=="ESRCH";}}
    if(alive)throw new Error("qr_stale_discovery_owner_still_alive");
    const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(QR_STALE_DISCOVERY_JOB_ID) as any;
    const parent=db.prepare("SELECT id,job_id,stage,status,finished_at FROM stage_runs WHERE id=?").get(QR_STALE_DISCOVERY_PARENT_ID) as any;
    const run=db.prepare("SELECT id,job_id,research_stage_run_id,status,result_json,created_at,finished_at FROM research_discovery_runs WHERE id=?").get(QR_STALE_DISCOVERY_ID) as any;
    let alreadyAbandoned=false;try{const result=JSON.parse(run?.result_json??"{}");alreadyAbandoned=run?.status==="failed"&&result.maintenanceDisposition==="abandoned"&&result.reasonCode==="stale_parent_failed_owner_gone";}catch{/* noncanonical result fails below */}
    if(!job||job.status!=="failed"||job.current_stage!=="research"||!parent||parent.job_id!==QR_STALE_DISCOVERY_JOB_ID||
        parent.stage!=="research"||parent.status!=="failed"||!parent.finished_at||!run||run.job_id!==QR_STALE_DISCOVERY_JOB_ID||
        run.research_stage_run_id!==parent.id||(!alreadyAbandoned&&(run.status!=="running"||run.result_json!==null||run.finished_at!==null)))
        throw new Error("qr_stale_discovery_lineage_or_state_invalid");
    if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID))
        throw new Error("qr_stale_discovery_active_stage_exists");
    if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID))
        throw new Error("qr_stale_discovery_active_verification_exists");
    const row=abandonStaleQrResearchDiscovery(db,{nowIso:now.toISOString(),minimumAgeMinutes:MIN_STALE_MINUTES,ownerPid:prior.pid,
        ownerStartedAt:prior.startedAt,ownerArchiveName:prior.archiveName});
    return {...row,ownerPid:prior.pid,ownerStartedAt:prior.startedAt,ownerArchiveName:prior.archiveName};
}
