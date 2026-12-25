import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { loadDiscoveryConfig } from "../../core/research-discovery-config.js";
import { researchBudget, withPhaseLlmAttemptLedger } from "../../core/research-budget.js";
import { PHASE_4C4H_ID, PHASE_4C4H_LEDGER_PATH, ResearchPhaseLedger } from "../../core/research-phase-ledger.js";

export interface PhaseLauncherBinding {
    phaseId:string;
    attemptId:string;
    jobId:string;
    databasePath:string;
    artifactRoot:string;
    ledgerPath:string;
}

const FLAGS={
    "--phase-id":"phaseId",
    "--attempt-id":"attemptId",
    "--job-id":"jobId",
    "--database-path":"databasePath",
    "--artifact-root":"artifactRoot",
    "--ledger-path":"ledgerPath",
} as const;

/** No phase name alone can opt startup into budget spending. All isolated bindings are required. */
export function parsePhaseLauncherBinding(args:string[]):PhaseLauncherBinding|null {
    const values:Partial<Record<keyof PhaseLauncherBinding,string>>={};
    for(let i=0;i<args.length;i++) {
        const arg=args[i]!;
        const [flag,inline]=arg.split("=",2);
        if(!flag)continue;
        if(!(flag in FLAGS))continue;
        const key=FLAGS[flag as keyof typeof FLAGS];
        const value=inline ?? args[++i];
        if(!value || value.startsWith("--") || values[key])throw new Error("phase_launcher_binding_invalid");
        values[key]=value;
    }
    const supplied=Object.keys(values).length;
    if(supplied===0)return null;
    if(supplied!==Object.keys(FLAGS).length)throw new Error("phase_launcher_binding_incomplete");
    const binding=values as PhaseLauncherBinding;
    if(binding.phaseId!==PHASE_4C4H_ID)throw new Error("phase_launcher_unsupported_phase");
    if(!path.isAbsolute(binding.databasePath)||!path.isAbsolute(binding.artifactRoot)||!path.isAbsolute(binding.ledgerPath))
        throw new Error("phase_launcher_paths_must_be_absolute");
    if(path.resolve(binding.ledgerPath).toLowerCase()!==path.resolve(PHASE_4C4H_LEDGER_PATH).toLowerCase())
        throw new Error("phase_launcher_ledger_path_mismatch");
    return binding;
}

/** Validates the existing isolated attempt and holds one shared per-run + durable phase budget context. */
export async function withPhaseLauncherBudget<T>(binding:PhaseLauncherBinding,action:(ledger:ResearchPhaseLedger)=>Promise<T>,options:{maxLlmCalls?:number;invocationId?:string;stageRunId?:string}={}):Promise<T> {
    if(binding.phaseId!==PHASE_4C4H_ID||!binding.attemptId||!binding.jobId||!path.isAbsolute(binding.ledgerPath)||
        path.resolve(binding.ledgerPath).toLowerCase()!==path.resolve(PHASE_4C4H_LEDGER_PATH).toLowerCase())
        throw new Error("phase_launcher_binding_invalid");
    if(!fs.existsSync(binding.databasePath)||!fs.existsSync(binding.artifactRoot))throw new Error("phase_launcher_isolated_storage_missing");
    const discovery=loadDiscoveryConfig();
    // Phase 4C.4H preserves the configured production per-run ceiling; only the durable phase ledger is shared.
    if(discovery.max_llm_calls!==64)throw new Error("phase_launcher_per_run_budget_mismatch");
    const maxLlmCalls=options.maxLlmCalls??discovery.max_llm_calls;
    if(!Number.isInteger(maxLlmCalls)||maxLlmCalls<1||maxLlmCalls>discovery.max_llm_calls)throw new Error("phase_launcher_per_run_budget_override_invalid");
    const database=new Database(binding.databasePath,{readonly:true,fileMustExist:true});
    let ledger:ResearchPhaseLedger|undefined;
    try {
        // Invocation-bound execution requires the durable per-invocation schema.
        // Read-only/preflight contexts may still inspect a legacy phase ledger.
        ledger=ResearchPhaseLedger.openExistingDurable(options.invocationId!==undefined);
        ledger.assertAttemptBindings({attemptId:binding.attemptId,jobId:binding.jobId,database,artifactRoot:binding.artifactRoot});
        ledger.snapshot();
        if((options.invocationId===undefined)!==(options.stageRunId===undefined))throw new Error("phase_launcher_invocation_binding_incomplete");
        if(options.invocationId)ledger.beginInvocation({invocationId:options.invocationId,attemptId:binding.attemptId,jobId:binding.jobId,
            stageRunId:options.stageRunId!,database,maxAttempts:maxLlmCalls});
        try {
            const result=await researchBudget.run({llm:0,network:0,maxLlm:maxLlmCalls,maxNetwork:0,llmAttemptsByOperation:{}},
                ()=>withPhaseLlmAttemptLedger(ledger!,binding.attemptId,()=>action(ledger!),{maxAttempts:maxLlmCalls,...(options.invocationId?{invocationId:options.invocationId}:{})}));
            if(options.invocationId)ledger.finishInvocation(options.invocationId,"completed");
            return result;
        } catch(error) {
            if(options.invocationId)try{ledger.finishInvocation(options.invocationId,"failed");}catch{/* preserve original failure and fail closed on reuse */}
            throw error;
        }
    } finally {
        ledger?.close();
        database.close();
    }
}
