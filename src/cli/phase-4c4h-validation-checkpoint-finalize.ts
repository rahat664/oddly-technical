import path from "node:path";
import fs from "node:fs";
import Database from "better-sqlite3";
import { assertResearchValidationOutput, finalizeResearchValidationCheckpoint } from "../db/stages.js";
import { assertIsolatedPhasePaths, ResearchPhaseLedger } from "../core/research-phase-ledger.js";

const ROOT=process.cwd();
const JOB_ID="2f41f11c-bb62-479e-8d82-6f587ce18c94";
const PHASE_ATTEMPT_ID="4a42dbdb-121f-4944-8208-86f58c7ba2df";
const RESEARCH_STAGE_RUN_ID="9f463fab-e663-4439-b222-cb26af0a45dd";
const VALIDATION_STAGE_RUN_ID="0f6bf881-35a9-4320-ae33-decd91e41a1f";
const VERIFICATION_ID="c6127096-93ca-4a83-ae72-b139206dc5c8";
const DATABASE_PATH=path.resolve(ROOT,"data","phase-runs",`phase-4c4h-${PHASE_ATTEMPT_ID}`,"harness.sqlite");
const ARTIFACT_ROOT=path.resolve(ROOT,"data","phase-runs",`phase-4c4h-${PHASE_ATTEMPT_ID}`,"artifacts");

function main():void{
    if(process.argv.slice(2).join(" ")!=="--confirm-checkpoint-finalization")throw new Error("Explicit --confirm-checkpoint-finalization is required");
    if(!fs.existsSync(DATABASE_PATH)||!fs.existsSync(ARTIFACT_ROOT)||!fs.statSync(DATABASE_PATH).isFile()||!fs.statSync(ARTIFACT_ROOT).isDirectory())throw new Error("checkpoint_finalization_storage_missing");
    if(fs.realpathSync.native(DATABASE_PATH)!==DATABASE_PATH||fs.realpathSync.native(ARTIFACT_ROOT)!==ARTIFACT_ROOT)throw new Error("checkpoint_finalization_path_redirected");
    assertIsolatedPhasePaths({databasePath:DATABASE_PATH,artifactRoot:ARTIFACT_ROOT,ledgerPath:path.resolve(ROOT,"data","phase-ledgers","phase-4c4h.sqlite"),
        productionDatabasePath:path.resolve(ROOT,"data","harness.db"),sharedArtifactRoot:path.resolve(ROOT,"data","artifacts")});
    if(fs.existsSync(path.join(ARTIFACT_ROOT,".phase-4c4h-research-invocation.lock")))throw new Error("checkpoint_finalization_research_lock_present");
    const ledger=ResearchPhaseLedger.openExistingDurable();
    try{
        const budget=ledger.snapshot();
        if(budget.effectiveConsumed!==106||ledger.activeInvocationCount()!==0)throw new Error("checkpoint_finalization_research_ledger_checkpoint_mismatch");
    }finally{ledger.close();}
    const db=new Database(DATABASE_PATH,{fileMustExist:true});
    try{
        if(db.pragma("integrity_check",{simple:true})!=="ok")throw new Error("checkpoint_finalization_database_integrity_failed");
        const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(JOB_ID) as any;
        const stage=db.prepare("SELECT id,job_id,stage,status,attempt,output_json FROM stage_runs WHERE id=?").get(VALIDATION_STAGE_RUN_ID) as any;
        if(job?.status!=="running"||job.current_stage!=="research_validation"||stage?.job_id!==JOB_ID||stage.stage!=="research_validation"||stage.status!=="running"||stage.attempt!==3||!stage.output_json)
            throw new Error("checkpoint_finalization_persisted_state_mismatch");
        const output=assertResearchValidationOutput(db,JOB_ID,stage.output_json,VALIDATION_STAGE_RUN_ID);
        const expectedClaims=["fd21cec5-44a1-4fa3-90a1-d3b7139a2307","c7fcb030-ee88-48a8-b3d0-21def2cd79b3","715d3df8-19c0-4aa1-8350-8fd0b6d8df06","68fec69a-c1cb-4e42-b62b-82eee35461c7","1d4b2f90-b1b8-4c75-87fb-c91e6657a417"].sort();
        if(JSON.stringify(output.scriptEvidence.claims.map(c=>c.claimId).sort())!==JSON.stringify(expectedClaims))throw new Error("checkpoint_finalization_claim_set_mismatch");
        const rejected=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").all(JOB_ID) as {payload_json:string|null}[];
        const rejection=rejected.some(row=>{try{const p=JSON.parse(row.payload_json??"");return p.reviewId==="e041e29a-52ed-4b27-bbe4-6e45b4e75d02"&&p.decision==="reject_ambiguous"&&p.originalClaimIds?.includes("378c9d4e-f185-4032-a9a8-f2829b924e52");}catch{return false;}});
        if(!rejection||output.scriptEvidence.claims.some(c=>c.claimId==="378c9d4e-f185-4032-a9a8-f2829b924e52"))throw new Error("checkpoint_finalization_human_rejection_binding_mismatch");
        const events=db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='phase_4c4h_fresh_validation_completed' ORDER BY id").all(JOB_ID) as {id:number;payload_json:string|null}[];
        const matching=events.filter(row=>{try{const p=JSON.parse(row.payload_json??"");return p.researchStageRunId===RESEARCH_STAGE_RUN_ID&&p.verificationRunId===VERIFICATION_ID&&p.validationPassed===true;}catch{return false;}});
        if(matching.length!==1)throw new Error("checkpoint_finalization_completion_audit_not_unique");
        const p=JSON.parse(matching[0]!.payload_json??"");
        if(p.validationStageRunId!==RESEARCH_STAGE_RUN_ID||p.validationStageRunId===VALIDATION_STAGE_RUN_ID)throw new Error("checkpoint_finalization_expected_historical_audit_mismatch_not_found");
        const result=finalizeResearchValidationCheckpoint(db,{jobId:JOB_ID,researchStageRunId:RESEARCH_STAGE_RUN_ID,
            validationStageRunId:VALIDATION_STAGE_RUN_ID,verificationRunId:VERIFICATION_ID,completionAuditEventId:matching[0]!.id});
        console.log(JSON.stringify({phaseAttemptId:PHASE_ATTEMPT_ID,jobId:JOB_ID,...result},null,2));
    }finally{db.close();}
}

try{main();}catch(error){console.error(error instanceof Error?error.message:"checkpoint_finalization_failed");process.exitCode=1;}
