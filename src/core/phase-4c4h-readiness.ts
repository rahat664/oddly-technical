import Database from "better-sqlite3";
import { assertAuthorizedPhaseStorage, assertAuthorizedResearchCheckpoint, type AuthorizedPhaseBinding } from "./phase-4c4h-bound-execution.js";
import { withPhaseLauncherBudget } from "../providers/llm/launcher-context.js";
import { classifyConfiguredListener, inspectWindowsListener, type ListenerInspection } from "../providers/llm/server-listener.js";
import { checkLlmReadinessOnly } from "../providers/llm/client.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { ResearchPhaseLedger } from "./research-phase-ledger.js";

export async function runPhaseBoundReadiness(binding:AuthorizedPhaseBinding,deps:{inspect?:(port:number)=>ListenerInspection;check?:typeof checkLlmReadinessOnly;
    openReadOnly?:(file:string)=>Database.Database;withBudget?:typeof withPhaseLauncherBudget;validateStorage?:typeof assertAuthorizedPhaseStorage}={}) {
    (deps.validateStorage??assertAuthorizedPhaseStorage)(binding);
    const db=deps.openReadOnly?.(binding.databasePath)??new Database(binding.databasePath,{readonly:true,fileMustExist:true});
    try{assertAuthorizedResearchCheckpoint(db,binding);}finally{db.close();}
    const config=loadLlmRuntimeConfig();
    if(config.host!=="127.0.0.1"||config.port!==8080||config.modelAlias!=="oddly-qwen3-4b")throw new Error("phase_provider_configuration_mismatch");
    const listener=(deps.inspect??inspectWindowsListener)(config.port);
    const identity=classifyConfiguredListener(listener,config);
    if(identity!=="matching")throw new Error(`phase_provider_listener_not_verified:${identity}`);
    const beforeAfter=await (deps.withBudget??withPhaseLauncherBudget)(binding,async (ledger:ResearchPhaseLedger)=>{
        const before=ledger.snapshot();
        const readiness=await (deps.check??checkLlmReadinessOnly)();
        return {readiness,before,after:ledger.snapshot()};
    });
    return {listenerIdentity:"verified",...beforeAfter};
}
