import Database from "better-sqlite3";
import { runResearchStage, type ResearchStageRunResult } from "./run-research-stage.js";
import { loadDiscoveryConfig } from "./research-discovery-config.js";
import { assertAuthorizedPhaseStorage, assertAuthorizedResearchCheckpoint, withResearchInvocationLock, type AuthorizedPhaseBinding } from "./phase-4c4h-bound-execution.js";
import { withPhaseLauncherBudget } from "../providers/llm/launcher-context.js";
import type { ResearchPhaseLedger } from "./research-phase-ledger.js";

export interface PhaseResearchRunnerDependencies {
    openReadOnly?:(file:string)=>Database.Database;
    openWritable?:(file:string)=>Database.Database;
    loadConfig?:typeof loadDiscoveryConfig;
    withBudget?:typeof withPhaseLauncherBudget;
    lock?:typeof withResearchInvocationLock;
    validateStorage?:typeof assertAuthorizedPhaseStorage;
    runStage?:(db:Database.Database,jobId:string,deps:Parameters<typeof runResearchStage>[2])=>Promise<ResearchStageRunResult>;
}

export function phaseBoundResearchConfig(load:typeof loadDiscoveryConfig=loadDiscoveryConfig) {
    const current=load();
    if(current.max_llm_calls!==64)throw new Error("phase_research_per_run_budget_mismatch");
    if(current.max_sources_per_round<3||current.max_total_sources<3)throw new Error("phase_research_fetch_configuration_below_authorized_limit");
    return {...current,max_rounds:1,max_sources_per_round:3,max_llm_calls:64};
}

/** Executes the existing research stage exactly once with explicit phase ledger and invocation-scoped DENSO guard. */
export async function runAuthorizedPhaseResearch(binding:AuthorizedPhaseBinding,deps:PhaseResearchRunnerDependencies={}):Promise<ResearchStageRunResult> {
    (deps.validateStorage??assertAuthorizedPhaseStorage)(binding);
    const openReadOnly=deps.openReadOnly??(file=>new Database(file,{readonly:true,fileMustExist:true}));
    const checkDb=openReadOnly(binding.databasePath);
    try{assertAuthorizedResearchCheckpoint(checkDb,binding);}finally{checkDb.close();}
    const config=phaseBoundResearchConfig(deps.loadConfig);
    const openWritable=deps.openWritable??(file=>new Database(file,{fileMustExist:true}));
    return await (deps.lock??withResearchInvocationLock)(binding.artifactRoot,async()=>{
        const db=openWritable(binding.databasePath);
        try{
            assertAuthorizedResearchCheckpoint(db,binding);
            return await (deps.withBudget??withPhaseLauncherBudget)(binding,async(ledger:ResearchPhaseLedger)=>
                (deps.runStage??runResearchStage)(db,binding.jobId,{
                    config,
                    phaseLlm:{ledger,attemptId:binding.attemptId,artifactRoot:binding.artifactRoot},
                    densoHostRequestGuard:{enabled:true},
                }));
        }finally{db.close();}
    });
}
