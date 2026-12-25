import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { createJob } from "../db/jobs.js";
import { initializeSchema } from "../db/schema.js";
import { startPipeline } from "../db/stages.js";
import { PHASE_4C4H_LEDGER_PATH, ResearchPhaseLedger, assertIsolatedPhasePaths } from "./research-phase-ledger.js";

export const PHASE_4C4H_TOPIC="Why QR codes can still work when part of the code is damaged";

/** Creates fresh, durable phase-owned state and starts only the normal initial pipeline stage. */
export function createPhase4C4HIsolatedJob(ledger:ResearchPhaseLedger):{
    database:Database.Database;databasePath:string;artifactRoot:string;attemptId:string;jobId:string;topic:string;currentStageRunId:string;
} {
    const dataRoot=path.resolve(process.cwd(),"data","phase-runs");
    fs.mkdirSync(dataRoot,{recursive:true});
    const attemptId=randomUUID();
    const runRoot=path.join(dataRoot,`phase-4c4h-${attemptId}`);
    fs.mkdirSync(runRoot,{recursive:false});
    const databasePath=path.join(runRoot,"harness.sqlite");
    const artifactRoot=path.join(runRoot,"artifacts");
    fs.mkdirSync(artifactRoot,{recursive:false});
    const safe=assertIsolatedPhasePaths({databasePath,artifactRoot,ledgerPath:PHASE_4C4H_LEDGER_PATH,
        productionDatabasePath:path.resolve(process.cwd(),"data","harness.db"),sharedArtifactRoot:path.resolve(process.cwd(),"data","artifacts")});
    const database=new Database(safe.databasePath);
    try {
        database.pragma("foreign_keys = ON");
        database.pragma("journal_mode = WAL");
        database.pragma("synchronous = FULL");
        initializeSchema(database);
        const existingJobs=(database.prepare("SELECT COUNT(*) AS n FROM jobs").get() as {n:number}).n;
        const existingApprovals=(database.prepare("SELECT COUNT(*) AS n FROM approvals").get() as {n:number}).n;
        if(existingJobs!==0 || existingApprovals!==0)throw new Error("isolated_phase_database_not_fresh");
        const job=createJob(database,{brandId:"oddly-technical",contentType:"short",topic:PHASE_4C4H_TOPIC});
        startPipeline(database,job.id);
        const active=database.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='topic_evaluation' AND status='running'").get(job.id) as {id:string}|undefined;
        if(!active)throw new Error("isolated_phase_topic_evaluation_stage_missing");
        ledger.registerAttempt({attemptId,jobId:job.id,database, databasePath:safe.databasePath,artifactRoot:safe.artifactRoot});
        return {database,databasePath:safe.databasePath,artifactRoot:safe.artifactRoot,attemptId,jobId:job.id,topic:job.topic,currentStageRunId:active.id};
    } catch(error) {
        database.close();
        throw error;
    }
}
