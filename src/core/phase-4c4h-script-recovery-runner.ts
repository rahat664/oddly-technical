import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { PHASE_4C4H_AUTHORIZED_BINDING, equivalentAbsolutePaths } from "./phase-4c4h-bound-execution.js";
import { assertIsolatedPhasePaths } from "./research-phase-ledger.js";
import { SCRIPT_GENERATION_LEDGER_LIMIT, SCRIPT_GENERATION_REPO_ROOT, ScriptGenerationLedger, type ScriptLedgerBinding } from "./script-generation-ledger.js";
import { withScriptGenerationExecution } from "./script-generation-context.js";
import { assertProtectedScriptServiceContext } from "./phase-4c4h-script-runner.js";
import { runScriptGenerationStage } from "./run-script-generation-stage.js";
import type { PhaseScriptBinding } from "./phase-4c4h-script-runner.js";

export const ORIGINAL_FAILED_SCRIPT_RUN="7fb54fdf-38ae-4ff9-8719-46a48ff69879" as const;
export const ORIGINAL_FAILED_SCRIPT_VALIDATION="e5325a38-d1b2-4a7d-9199-ca831764fbb2" as const;
export const AUTHORIZED_SCRIPT_ATTEMPT_2_RUN="d737da6e-3775-4944-8a77-b518f61f379a" as const;
export const AUTHORIZED_SCRIPT_ATTEMPT_2_VALIDATION="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5" as const;
export function recoveryScriptLedgerPath(stageRunId:string,repoRoot=SCRIPT_GENERATION_REPO_ROOT):string {
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(stageRunId))throw new Error("phase_script_recovery_stage_run_id_invalid");
    return path.resolve(repoRoot,"data","phase-ledgers",`phase-4c4h-script-${stageRunId}.sqlite`);
}

export function parsePhaseScriptRecoveryArguments(args:string[],confirmation:string,allowMissingLedger=false,repoRoot=SCRIPT_GENERATION_REPO_ROOT):PhaseScriptBinding {
    if(args[0]==="--")args=args.slice(1);
    const flags={"--phase-id":"phaseId","--attempt-id":"attemptId","--job-id":"jobId","--stage-run-id":"stageRunId","--database-path":"databasePath","--artifact-root":"artifactRoot","--script-ledger-path":"ledgerPath"} as const;
    const values:Record<string,string>={};let confirmed=0;
    for(let i=0;i<args.length;i++){
        const arg=args[i]!;if(arg===confirmation){confirmed++;continue;}
        const [flag,inline]=arg.split("=",2);const key=flags[flag as keyof typeof flags];
        if(!key)throw new Error(`phase_script_recovery_unknown_argument:${flag}`);
        const value=inline??args[++i];if(!value||value.startsWith("--")||values[key])throw new Error("phase_script_recovery_arguments_invalid");values[key]=value;
    }
    if(confirmed!==1||Object.keys(values).length!==Object.keys(flags).length)throw new Error("phase_script_recovery_arguments_incomplete");
    const binding=values as unknown as PhaseScriptBinding;
    validatePhaseScriptRecoveryPaths(binding,repoRoot,allowMissingLedger);
    return binding;
}

function expectedBindingPaths(binding:PhaseScriptBinding,repoRoot=SCRIPT_GENERATION_REPO_ROOT){
    const isolated=path.resolve(repoRoot,"data","phase-runs",`phase-4c4h-${PHASE_4C4H_AUTHORIZED_BINDING.attemptId}`);
    return {databasePath:path.join(isolated,"harness.sqlite"),artifactRoot:path.join(isolated,"artifacts"),ledgerPath:recoveryScriptLedgerPath(binding.stageRunId,repoRoot)};
}

export function validatePhaseScriptRecoveryPaths(binding:PhaseScriptBinding,repoRoot=SCRIPT_GENERATION_REPO_ROOT,allowMissingLedger=false):void {
    if(binding.phaseId!=="4C.4H"||binding.attemptId!==PHASE_4C4H_AUTHORIZED_BINDING.attemptId||binding.jobId!==PHASE_4C4H_AUTHORIZED_BINDING.jobId)throw new Error("phase_script_recovery_identity_mismatch");
    const expected=expectedBindingPaths(binding,repoRoot);
    for(const key of ["databasePath","artifactRoot","ledgerPath"] as const){
        const actual=binding[key],target=expected[key];
        if(typeof actual!=="string"||!path.isAbsolute(actual)||!equivalentAbsolutePaths(actual,target))throw new Error(`phase_script_recovery_path_mismatch:${key}`);
        if(!fs.existsSync(actual)){
            if(key==="ledgerPath"&&allowMissingLedger&&fs.existsSync(path.dirname(actual))){
                if(!equivalentAbsolutePaths(fs.realpathSync.native(path.dirname(actual)),path.dirname(target)))throw new Error("phase_script_recovery_ledger_parent_mismatch");
                continue;
            }
            throw new Error(`phase_script_recovery_path_missing:${key}`);
        }
        const real=fs.realpathSync.native(actual);
        if(!equivalentAbsolutePaths(real,target))throw new Error(`phase_script_recovery_realpath_mismatch:${key}`);
    }
    if(!fs.statSync(binding.databasePath).isFile()||!fs.statSync(binding.artifactRoot).isDirectory()||(!allowMissingLedger&&!fs.statSync(binding.ledgerPath).isFile()))throw new Error("phase_script_recovery_storage_type_invalid");
    if(fs.existsSync(binding.ledgerPath))assertIsolatedPhasePaths({databasePath:binding.databasePath,artifactRoot:binding.artifactRoot,ledgerPath:binding.ledgerPath,
        productionDatabasePath:path.resolve(repoRoot,"data","harness.db"),sharedArtifactRoot:path.resolve(repoRoot,"data","artifacts")});
    else if(!allowMissingLedger)throw new Error("phase_script_recovery_ledger_missing");
    else {
        const production=path.resolve(repoRoot,"data","harness.db");
        if(fs.existsSync(production)){const a=fs.statSync(binding.databasePath),b=fs.statSync(production);if(a.dev===b.dev&&a.ino===b.ino)throw new Error("phase_script_recovery_production_hardlink_rejected");}
    }
}

export function assertScriptRecoveryCheckpoint(db:Database.Database,binding:PhaseScriptBinding,allowMissingLedger=false,repoRoot=SCRIPT_GENERATION_REPO_ROOT):void {
    validatePhaseScriptRecoveryPaths(binding,repoRoot,allowMissingLedger);
    if(binding.stageRunId!==AUTHORIZED_SCRIPT_ATTEMPT_2_RUN)throw new Error("phase_script_recovery_stage_run_not_authorized");
    if(db.pragma("user_version",{simple:true})!==14||db.pragma("integrity_check",{simple:true})!=="ok")throw new Error("phase_script_recovery_database_integrity_invalid");
    const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(binding.jobId) as any;
    if(!job||job.status!=="running"||job.current_stage!=="script_generation"||job.topic!=="Why QR codes can still work when part of the code is damaged")throw new Error("phase_script_recovery_job_checkpoint_mismatch");
    const active=db.prepare("SELECT id,attempt,input_json,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running'").all(binding.jobId) as any[];
    if(active.length!==1||active[0].id!==binding.stageRunId||active[0].attempt!==2||active[0].output_json!==null)throw new Error("phase_script_recovery_stage_run_mismatch");
    const parentValidation=JSON.parse(active[0].input_json??"{}").parentResearchValidationStageRunId;
    if(parentValidation!==AUTHORIZED_SCRIPT_ATTEMPT_2_VALIDATION)throw new Error("phase_script_recovery_validation_parent_mismatch");
    const validation=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'").get(parentValidation,binding.jobId) as any;
    if(!validation||validation.status!=="completed"||!validation.output_json)throw new Error("phase_script_recovery_validation_missing");
    const validationOutput=JSON.parse(validation.output_json);
    if(validationOutput.validation?.passed!==true||validationOutput.validation?.enoughEvidenceForScript!==true||validationOutput.validation?.blockers?.length!==0||!Array.isArray(validationOutput.scriptEvidence?.claims)||validationOutput.scriptEvidence.claims.length<1)throw new Error("phase_script_recovery_validation_not_passed");
    const eligibleClaims=validationOutput.scriptEvidence.claims;
    const expectedClaims=[
        {claimId:"68fec69a-c1cb-4e42-b62b-82eee35461c7",groupId:"claim-group:da63f5ab495903b1f4f0ce18578c6623cfa59a0a813188418e63250dfff469c8",text:"QR Code has error correction capability to restore data if the code is dirty or damaged."},
        {claimId:"1d4b2f90-b1b8-4c75-87fb-c91e6657a417",groupId:"claim-group:fbb72bf35afa82daf7690e9307b569704bfbe1cb5d282cc5c09eb9bee6db789f",text:"The error correction capability depends on the amount of data to be corrected."},
    ];
    if(eligibleClaims.length!==expectedClaims.length||eligibleClaims.some((claim:any,index:number)=>claim.claimId!==expectedClaims[index]?.claimId||claim.groupId!==expectedClaims[index]?.groupId||claim.sourceId!=="422a2a0b-5167-4217-9d4a-acb157c7d204"||claim.verificationStatus!=="verified"||claim.evidence?.text!==expectedClaims[index]?.text)||
        JSON.stringify([...(validationOutput.scriptEvidence.verifiedGroupIds??[])].sort())!==JSON.stringify(expectedClaims.map(claim=>claim.groupId).sort())||eligibleClaims.some((claim:any)=>claim.claimId==="378c9d4e-f185-4032-a9a8-f2829b924e52"))throw new Error("phase_script_recovery_evidence_scope_mismatch");
    const researchId=validationOutput.researchStageRunId;
    const research=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research'").get(researchId,binding.jobId) as any;
    if(!research||research.status!=="completed"||!research.output_json)throw new Error("phase_script_recovery_research_parent_invalid");
    const researchOutput=JSON.parse(research.output_json);
    if(researchOutput.researchRunId!==validationOutput.researchRunId||researchOutput.verificationRunId!==validationOutput.verificationRunId||JSON.stringify([...researchOutput.research.verifiedGroupIds].sort())!==JSON.stringify([...validationOutput.scriptEvidence.verifiedGroupIds].sort()))throw new Error("phase_script_recovery_evidence_lineage_mismatch");
    const original=db.prepare("SELECT status,error,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(ORIGINAL_FAILED_SCRIPT_RUN,binding.jobId) as any;
    if(!original||original.status!=="blocked"||original.error!=="insufficient_script_evidence_for_duration"||original.output_json!==null)throw new Error("phase_script_recovery_original_failure_not_finalized");
    const eventRows=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_rework_started'").all(binding.jobId) as {payload_json:string}[];
    const recovery=eventRows.map(row=>{try{return JSON.parse(row.payload_json)}catch{return null}}).find(row=>row?.sourceScriptGenerationStageRunId===ORIGINAL_FAILED_SCRIPT_RUN&&row?.newResearchStageRunId===researchId);
    if(!recovery||recovery.sourceResearchValidationStageRunId!==ORIGINAL_FAILED_SCRIPT_VALIDATION)throw new Error("phase_script_recovery_event_lineage_missing");
    const approvals=db.prepare("SELECT id FROM approvals WHERE job_id=? AND stage='script_approval'").all(binding.jobId);
    if(approvals.length)throw new Error("phase_script_recovery_approval_exists");
    const topicApproval=db.prepare("SELECT job_id,stage_run_id,status FROM approvals WHERE id=? AND stage='topic_approval'").get("c5d36018-06f5-43a3-87d1-528b464af9d4") as any;
    if(!topicApproval||topicApproval.job_id!==binding.jobId||topicApproval.stage_run_id!=="e047d8cb-2164-4462-848e-c43106c30f33"||topicApproval.status!=="approved")throw new Error("phase_script_recovery_topic_approval_mismatch");
    const seeds=db.prepare("SELECT id,research_stage_run_id,permission_status FROM research_reviewed_source_seeds WHERE job_id=? AND id IN (?,?) ORDER BY id").all(binding.jobId,"6ce732a7-44d2-410e-81eb-5d0da8e3adda","d97369ed-1f69-4d75-a4d7-a921151b5681") as any[];
    if(seeds.length!==2||seeds.some(row=>row.research_stage_run_id!==PHASE_4C4H_AUTHORIZED_BINDING.stageRunId||row.permission_status!=="allowed"))throw new Error("phase_script_recovery_seed_lineage_mismatch");
}

export async function runAuthorizedPhaseScriptRecovery(binding:PhaseScriptBinding,deps:{openReadOnly?:(file:string)=>Database.Database;openWritable?:(file:string)=>Database.Database;runStage?:typeof runScriptGenerationStage;checkpoint?:typeof assertScriptRecoveryCheckpoint}={}){
    validatePhaseScriptRecoveryPaths(binding);
    const ledgerBinding:ScriptLedgerBinding={phaseId:binding.phaseId,attemptId:binding.attemptId,jobId:binding.jobId,stageRunId:binding.stageRunId,ledgerPath:binding.ledgerPath};
    const read=(deps.openReadOnly??(file=>new Database(file,{readonly:true,fileMustExist:true})))(binding.databasePath);
    try{(deps.checkpoint??assertScriptRecoveryCheckpoint)(read,binding);}finally{read.close();}
    const base=ScriptGenerationLedger.openExisting(binding.ledgerPath,ledgerBinding);
    let claim:ReturnType<ScriptGenerationLedger["claim"]>;
    try{claim=base.claim();}catch(error){base.close();throw error;}
    const {ledger,ownerId}=claim;let db:Database.Database|undefined;
    try{
        db=(deps.openWritable??(file=>new Database(file,{fileMustExist:true})))(binding.databasePath);
        (deps.checkpoint??assertScriptRecoveryCheckpoint)(db,binding);
        const result=await withScriptGenerationExecution({binding:ledgerBinding,ledger,ownerId},()=>{
            assertProtectedScriptServiceContext(binding.jobId,binding.stageRunId);
            return (deps.runStage??runScriptGenerationStage)(db!,binding.jobId);
        });
        ledger.finishInvocation(result.status==="completed"?"completed":"failed",result.status==="failed"?"stage_failed":undefined);
        return {result,ledger:ledger.snapshot()};
    }catch(error){try{ledger.finishInvocation("recovery_required","runner_interrupted_or_failed");}catch{/* fail closed; retain claim */}throw error;}
    finally{db?.close();ledger.close();}
}
