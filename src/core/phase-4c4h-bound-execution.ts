import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { PHASE_4C4H_ID, PHASE_4C4H_LEDGER_PATH } from "./research-phase-ledger.js";
import { assertIsolatedPhasePaths } from "./research-phase-ledger.js";

export const PHASE_4C4H_AUTHORIZED_BINDING={
    phaseId:PHASE_4C4H_ID,
    attemptId:"4a42dbdb-121f-4944-8208-86f58c7ba2df",
    jobId:"2f41f11c-bb62-479e-8d82-6f587ce18c94",
    stageRunId:"fbbc286f-05d6-494d-ac5a-5667613dacfa",
    topicEvaluationStageRunId:"0029f147-07b5-4784-af38-8ff1de97c174",
    approvalId:"c5d36018-06f5-43a3-87d1-528b464af9d4",
    approvalStageRunId:"e047d8cb-2164-4462-848e-c43106c30f33",
    keyenceSeedId:"6ce732a7-44d2-410e-81eb-5d0da8e3adda",
    densoSeedId:"d97369ed-1f69-4d75-a4d7-a921151b5681",
    topic:"Why QR codes can still work when part of the code is damaged",
} as const;

export interface AuthorizedPhaseBinding {
    phaseId:string;attemptId:string;jobId:string;stageRunId:string;
    databasePath:string;artifactRoot:string;ledgerPath:string;
}

export const AUTHORIZED_ISOLATED_DATABASE=path.resolve(process.cwd(),"data","phase-runs",`phase-4c4h-${PHASE_4C4H_AUTHORIZED_BINDING.attemptId}`,"harness.sqlite");
export const AUTHORIZED_ISOLATED_ARTIFACT_ROOT=path.resolve(process.cwd(),"data","phase-runs",`phase-4c4h-${PHASE_4C4H_AUTHORIZED_BINDING.attemptId}`,"artifacts");

const ARGUMENT_FLAGS={"--phase-id":"phaseId","--attempt-id":"attemptId","--job-id":"jobId","--stage-run-id":"stageRunId","--database-path":"databasePath","--artifact-root":"artifactRoot","--ledger-path":"ledgerPath"} as const;
const PATH_BINDING_FIELDS=new Set<keyof AuthorizedPhaseBinding>(["databasePath","artifactRoot","ledgerPath"]);

export type PathSemantics="win32"|"posix";

function hasAbsoluteRoot(value:string,semantics:PathSemantics):boolean {
    if(!value||value.includes("\0"))return false;
    if(semantics==="win32")return /^[a-z]:[\\/]/iu.test(value);
    return path.posix.isAbsolute(value);
}

/** Compare only fully-qualified paths, with the host platform's path and case rules. */
export function equivalentAbsolutePaths(actual:unknown,expected:unknown,semantics:PathSemantics=process.platform==="win32"?"win32":"posix"):boolean {
    if(typeof actual!=="string"||typeof expected!=="string"||!hasAbsoluteRoot(actual,semantics)||!hasAbsoluteRoot(expected,semantics))return false;
    const pathApi=semantics==="win32"?path.win32:path.posix;
    const normalizedActual=pathApi.resolve(actual);
    const normalizedExpected=pathApi.resolve(expected);
    return semantics==="win32"
        ? normalizedActual.toLowerCase()===normalizedExpected.toLowerCase()
        : normalizedActual===normalizedExpected;
}

export function parseAuthorizedPhaseArguments(args:string[]):AuthorizedPhaseBinding {
    const values:Record<string,string>={};
    for(let i=0;i<args.length;i++){
        const [flag,inline]=args[i]!.split("=",2);
        if(!(flag! in ARGUMENT_FLAGS))throw new Error(`unknown_argument:${flag}`);
        const value=inline??args[++i];
        if(!value||value.startsWith("--")||values[ARGUMENT_FLAGS[flag as keyof typeof ARGUMENT_FLAGS]])throw new Error("phase_execution_arguments_invalid");
        values[ARGUMENT_FLAGS[flag as keyof typeof ARGUMENT_FLAGS]]=value;
    }
    if(Object.keys(values).length!==Object.keys(ARGUMENT_FLAGS).length)throw new Error("phase_execution_arguments_incomplete");
    const binding=values as unknown as AuthorizedPhaseBinding;
    assertAuthorizedPhaseBinding(binding);
    return binding;
}

export function assertAuthorizedPhaseBinding(binding:AuthorizedPhaseBinding):void {
    const expected={phaseId:PHASE_4C4H_ID,attemptId:PHASE_4C4H_AUTHORIZED_BINDING.attemptId,jobId:PHASE_4C4H_AUTHORIZED_BINDING.jobId,
        stageRunId:PHASE_4C4H_AUTHORIZED_BINDING.stageRunId,databasePath:AUTHORIZED_ISOLATED_DATABASE,artifactRoot:AUTHORIZED_ISOLATED_ARTIFACT_ROOT,ledgerPath:PHASE_4C4H_LEDGER_PATH};
    for(const key of Object.keys(expected) as Array<keyof typeof expected>){
        const got=binding[key];const want=expected[key];
        if(PATH_BINDING_FIELDS.has(key)){
            if(typeof got!=="string"||!hasAbsoluteRoot(got,process.platform==="win32"?"win32":"posix"))
                throw new Error(`phase_execution_path_must_be_absolute:${key}`);
        }
        const equal=PATH_BINDING_FIELDS.has(key)
            ? equivalentAbsolutePaths(got,want)
            : got===want;
        if(!equal)throw new Error(`phase_execution_binding_mismatch:${key}`);
    }
}

/** Runtime-only path check: reject missing storage and symlink redirection before opening any DB. */
export function assertAuthorizedPhaseStorage(binding:AuthorizedPhaseBinding):void {
    assertAuthorizedPhaseBinding(binding);
    for(const target of [binding.databasePath,binding.artifactRoot,binding.ledgerPath]){
        try{
            if(!fs.existsSync(target)||!equivalentAbsolutePaths(fs.realpathSync(target),target))throw new Error("phase_execution_storage_path_invalid");
        }catch{
            throw new Error("phase_execution_storage_path_invalid");
        }
    }
    if(!fs.statSync(binding.databasePath).isFile()||!fs.statSync(binding.artifactRoot).isDirectory()||!fs.statSync(binding.ledgerPath).isFile())
        throw new Error("phase_execution_storage_type_invalid");
    assertIsolatedPhasePaths({databasePath:binding.databasePath,artifactRoot:binding.artifactRoot,ledgerPath:binding.ledgerPath,
        productionDatabasePath:path.resolve(process.cwd(),"data","harness.db"),sharedArtifactRoot:path.resolve(process.cwd(),"data","artifacts")});
}

/** Read-only checkpoint validation; no approval, seed, stage, or discovery is created or changed. */
export function assertAuthorizedResearchCheckpoint(db:Database.Database,binding:AuthorizedPhaseBinding):void {
    assertAuthorizedPhaseBinding(binding);
    const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(binding.jobId) as {status:string;current_stage:string|null;topic:string}|undefined;
    if(!job||job.status!=="running"||job.current_stage!=="research"||job.topic!==PHASE_4C4H_AUTHORIZED_BINDING.topic)throw new Error("phase_research_job_checkpoint_mismatch");
    const stages=db.prepare("SELECT id,attempt,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research' AND status='running'").all(binding.stageRunId,binding.jobId) as {id:string;attempt:number;output_json:string|null}[];
    const active=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").all(binding.jobId) as {id:string}[];
    if(stages.length!==1||stages[0]!.attempt!==1||active.length!==1||active[0]!.id!==binding.stageRunId||stages[0]!.output_json!==null)throw new Error("phase_research_stage_run_checkpoint_mismatch");
    const approval=db.prepare("SELECT job_id,stage_run_id,stage,status FROM approvals WHERE id=?").get(PHASE_4C4H_AUTHORIZED_BINDING.approvalId) as {job_id:string;stage_run_id:string;stage:string;status:string}|undefined;
    if(!approval||approval.job_id!==binding.jobId||approval.stage_run_id!==PHASE_4C4H_AUTHORIZED_BINDING.approvalStageRunId||approval.stage!=="topic_approval"||approval.status!=="approved")throw new Error("phase_topic_approval_binding_invalid");
    const approvalStage=db.prepare("SELECT 1 FROM stage_runs WHERE id=? AND job_id=? AND stage='topic_approval' AND status='completed'")
        .get(PHASE_4C4H_AUTHORIZED_BINDING.approvalStageRunId,binding.jobId);
    const evaluationStage=db.prepare("SELECT output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='topic_evaluation' AND status='completed'")
        .get(PHASE_4C4H_AUTHORIZED_BINDING.topicEvaluationStageRunId,binding.jobId) as {output_json:string|null}|undefined;
    if(!approvalStage||!evaluationStage?.output_json)throw new Error("phase_topic_approval_lineage_missing");
    try{
        const evaluation=JSON.parse(evaluationStage.output_json) as {evaluation?:{topic?:string;approved?:boolean}};
        if(evaluation.evaluation?.topic!==PHASE_4C4H_AUTHORIZED_BINDING.topic||evaluation.evaluation.approved!==true)throw new Error("evaluation_mismatch");
    }catch{throw new Error("phase_topic_evaluation_lineage_invalid");}
    const seeds=db.prepare("SELECT id,job_id,research_stage_run_id,url,permission_status FROM research_reviewed_source_seeds WHERE id IN (?,?) ORDER BY id").all(PHASE_4C4H_AUTHORIZED_BINDING.keyenceSeedId,PHASE_4C4H_AUTHORIZED_BINDING.densoSeedId) as {id:string;job_id:string;research_stage_run_id:string;url:string;permission_status:string}[];
    const expected=[
        {id:PHASE_4C4H_AUTHORIZED_BINDING.keyenceSeedId,url:"https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp"},
        {id:PHASE_4C4H_AUTHORIZED_BINDING.densoSeedId,url:"https://www.qrcode.com/en/about/error_correction.html"},
    ].sort((a,b)=>a.id.localeCompare(b.id));
    if(seeds.length!==2||seeds.some((s,i)=>s.id!==expected[i]!.id||s.url!==expected[i]!.url||s.job_id!==binding.jobId||s.research_stage_run_id!==binding.stageRunId||s.permission_status!=="allowed"))throw new Error("phase_reviewed_seed_binding_invalid");
    if(db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running'").get(binding.jobId))throw new Error("phase_research_execution_already_active");
}

export interface RecoveredResearchInvocationLock { pid:number; startedAt:string; archivedPath:string }
export interface ResearchInvocationLockOwner { pid:number; startedAt:string }

/** Archive a provably stale invocation lock; never delete its history or disturb a live owner. */
export function recoverStaleResearchInvocationLock(artifactRoot:string,options:{now?:number;minimumAgeMs?:number;pidIsAlive?:(pid:number)=>boolean}={}):RecoveredResearchInvocationLock|undefined {
    const lockPath=path.join(artifactRoot,".phase-4c4h-research-invocation.lock");
    if(!fs.existsSync(lockPath)) return undefined;
    const stat=fs.statSync(lockPath);
    const raw=fs.readFileSync(lockPath,"utf8");
    let owner:any; try { owner=JSON.parse(raw); } catch { throw new Error("phase_research_invocation_lock_malformed"); }
    if(!owner || !Number.isInteger(owner.pid) || owner.pid<1 || typeof owner.startedAt!=="string" || !Number.isFinite(Date.parse(owner.startedAt)))
        throw new Error("phase_research_invocation_lock_owner_invalid");
    const now=options.now??Date.now(),minimumAgeMs=options.minimumAgeMs??60*60*1000;
    const age=now-Math.max(stat.mtimeMs,Date.parse(owner.startedAt));
    if(age<minimumAgeMs) throw new Error("phase_research_invocation_lock_not_stale");
    let alive:boolean;
    if(options.pidIsAlive) alive=options.pidIsAlive(owner.pid);
    else { try { process.kill(owner.pid,0); alive=true; } catch(error) { alive=(error as NodeJS.ErrnoException).code!=="ESRCH"; } }
    if(alive) throw new Error("phase_research_invocation_lock_owner_alive");
    const archivedPath=`${lockPath}.stale-${owner.pid}-${now}`;
    if(fs.existsSync(archivedPath)) throw new Error("phase_research_invocation_lock_archive_collision");
    // The owner cannot replace an existing lock. Re-read immediately before the
    // atomic rename so a changed lock is never archived under stale metadata.
    if(fs.readFileSync(lockPath,"utf8")!==raw) throw new Error("phase_research_invocation_lock_changed");
    fs.renameSync(lockPath,archivedPath);
    if(fs.readFileSync(archivedPath,"utf8")!==raw) {
        if(!fs.existsSync(lockPath)) fs.renameSync(archivedPath,lockPath);
        throw new Error("phase_research_invocation_lock_changed_during_recovery");
    }
    return {pid:owner.pid,startedAt:owner.startedAt,archivedPath};
}

/** Cross-process lock. Existing stale locks require explicit guarded archival before acquisition. */
export async function withResearchInvocationLock<T>(artifactRoot:string,action:(owner:ResearchInvocationLockOwner)=>Promise<T>):Promise<T> {
    const lockPath=path.join(artifactRoot,".phase-4c4h-research-invocation.lock");
    let fd:number;
    try{fd=fs.openSync(lockPath,"wx",0o600);}catch{throw new Error("phase_research_invocation_lock_exists_or_unavailable");}
    const owner={pid:process.pid,startedAt:new Date().toISOString()};
    try{fs.writeSync(fd,JSON.stringify(owner));fs.fsyncSync(fd);return await action(owner);}
    finally{fs.closeSync(fd);try{fs.unlinkSync(lockPath);}catch{throw new Error("phase_research_invocation_lock_release_failed");}}
}
