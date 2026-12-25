import { AsyncLocalStorage } from "node:async_hooks";
import type { ScriptGenerationLedger, ScriptLedgerBinding } from "./script-generation-ledger.js";

export interface ScriptGenerationExecutionContext {
    binding: ScriptLedgerBinding;
    ledger: ScriptGenerationLedger;
    ownerId: string;
}

const context = new AsyncLocalStorage<ScriptGenerationExecutionContext>();

export function withScriptGenerationExecution<T>(value: ScriptGenerationExecutionContext, action: () => T): T {
    return context.run(value, action);
}

export function currentScriptGenerationExecution(): ScriptGenerationExecutionContext | undefined {
    return context.getStore();
}

export function assertScriptGenerationExecution(jobId: string, stageRunId: string): ScriptGenerationExecutionContext {
    const active = context.getStore();
    if (!active) throw new Error("phase_script_execution_context_required");
    const { binding } = active;
    if (binding.phaseId !== "4C.4H" || binding.attemptId !== "4a42dbdb-121f-4944-8208-86f58c7ba2df" ||
        binding.jobId !== jobId || binding.stageRunId !== stageRunId || active.ownerId.length < 1) {
        throw new Error("phase_script_execution_binding_mismatch");
    }
    return active;
}
