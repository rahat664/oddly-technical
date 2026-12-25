import { AsyncLocalStorage } from "node:async_hooks";
import type { PhaseLlmAttemptLedger } from "./research-phase-ledger.js";
import { currentScriptGenerationExecution } from "./script-generation-context.js";
import { currentScriptProviderAttribution } from "./script-generation-attribution.js";
import { currentOperatorLlmAdmissionContext } from "./operator-llm-admission-context.js";
import type { ResearchStageRunBudgetLedger } from "../db/research-stage-budget-ledger.js";

export type ResearchBudgetOperation = "topic_evaluation" | "verification_initial" | "targeted_extraction" | "verification_after_local_review" |
    "source_extraction" | "verification_after_source_extraction" | "model_readiness" | "provider_health" | "llm_inference" | "other";
const operationContext=new AsyncLocalStorage<{operation:ResearchBudgetOperation;sourceId?:string}>();
const phaseLedgerContext=new AsyncLocalStorage<{ledger:PhaseLlmAttemptLedger;attemptId:string;maxAttempts?:number;invocationId?:string;attempts:number}>();
const stageRunLedgerContext=new AsyncLocalStorage<{ledger:ResearchStageRunBudgetLedger;stageRunId:string;discoveryRunId:string;jobId:string}>();

export interface LlmAttemptIdentity { provider:string; model:string }

export class ResearchBudgetExceeded extends Error {
    constructor(public readonly kind: "llm" | "network") { super(`research_${kind}_budget_exhausted`); }
}
export interface ResearchBudget { llm: number; network: number; maxLlm: number; maxNetwork: number; exhausted?: string; exhaustedOperation?:string; signal?:AbortSignal;
    maxLlmCallsByOperation?:Record<string,number>;
    llmAttemptsByOperation?:Record<string,{attempts:number;sourceIds:string[];succeeded?:number;failed?:number;timedOut?:number;
        retries?:number;totalLatencyMs?:number;maxLatencyMs?:number;promptTokens?:number;completionTokens?:number;structuredOutputFailures?:number}> }
export const researchBudget = new AsyncLocalStorage<ResearchBudget>();
export function spendResearchBudget(kind: "llm" | "network", identity?:LlmAttemptIdentity):string|undefined {
    const budget=researchBudget.getStore();
    const phase=phaseLedgerContext.getStore();
    const stageRunLedger=stageRunLedgerContext.getStore();
    const script=currentScriptGenerationExecution();
    const operator=currentOperatorLlmAdmissionContext();
    if((script && (phase||stageRunLedger)) || (phase&&stageRunLedger) || (operator && (script || phase || stageRunLedger))) throw new Error("provider_budget_context_ambiguous");
    if(operator) {
        if(kind!=="llm") throw new Error("operator_llm_network_budget_not_supported");
        if(budget) throw new Error("operator_llm_research_budget_context_ambiguous");
        if(!identity?.provider || !identity.model) throw new Error("operator_llm_provider_identity_required");
        const operation=operationContext.getStore()?.operation ?? "llm_inference";
        // Model-list and health probes are readiness traffic, not inference. They
        // remain separately identifiable and are not charged to the 16 inference cap.
        if(operation==="model_readiness" || operation==="provider_health") return undefined;
        if(operation!=="llm_inference") throw new Error("operator_llm_operation_not_supported");
        return operator.admit({operation,provider:identity.provider,model:identity.model});
    }
    if(script) {
        if(kind!=="llm") throw new Error("script_generation_network_budget_not_supported");
        if(!identity?.provider || !identity.model) throw new Error("script_generation_provider_identity_required");
        if(budget) throw new Error("script_generation_budget_context_ambiguous");
        const current=operationContext.getStore()?.operation ?? "llm_inference";
        const operation=current==="model_readiness"||current==="provider_health"||current==="llm_inference"||current==="other"?current:"other";
        return script.ledger.admit({operation,provider:identity.provider,model:identity.model,attribution:currentScriptProviderAttribution()});
    }
    if(stageRunLedger){
        if(kind==="llm"){
            if(!identity?.provider||!identity.model)throw new Error("research_stage_run_provider_identity_required");
            budget?.signal?.throwIfAborted();
            const current=operationContext.getStore()??{operation:"llm_inference" as const};
            const item=budget?.llmAttemptsByOperation?.[current.operation],operationLimit=budget?.maxLlmCallsByOperation?.[current.operation];
            if(budget&&budget.llm>=budget.maxLlm){budget.exhausted="llm";budget.exhaustedOperation=current.operation;throw new ResearchBudgetExceeded("llm");}
            if(budget&&operationLimit!==undefined&&(item?.attempts??0)>=operationLimit){budget.exhausted="llm";budget.exhaustedOperation=current.operation;throw new ResearchBudgetExceeded("llm");}
            const callId=stageRunLedger.ledger.admit({stageRunId:stageRunLedger.stageRunId,discoveryRunId:stageRunLedger.discoveryRunId,
                jobId:stageRunLedger.jobId,operation:current.operation,...(current.sourceId?{sourceId:current.sourceId}:{}),provider:identity.provider,model:identity.model});
            if(budget){const currentItem=item??{attempts:0,sourceIds:[]};currentItem.attempts++;if(current.sourceId&&!currentItem.sourceIds.includes(current.sourceId))currentItem.sourceIds.push(current.sourceId);budget.llmAttemptsByOperation??={};budget.llmAttemptsByOperation[current.operation]=currentItem;budget.llm++;}
            return callId;
        }
    }
    if (!budget && !(kind==="llm" && phase)) return undefined;
    budget?.signal?.throwIfAborted();
    const operation=operationContext.getStore()?.operation;
    // The global ceiling counts every outbound LLM-provider request, including
    // health/model probes. Per-operation counters keep readiness distinguishable
    // without allowing probes to escape the invocation-wide hard limit.
    if (budget && budget[kind]>=budget[kind==="llm" ? "maxLlm" : "maxNetwork"]) {
        budget.exhausted=kind;
        if(kind==="llm")budget.exhaustedOperation=operationContext.getStore()?.operation??"llm_inference";
        throw new ResearchBudgetExceeded(kind);
    }
    let phaseCallId:string|undefined;
    if(kind==="llm") {
        const context=operationContext.getStore() ?? {operation:"llm_inference" as const};
        const budgetItem=budget?.llmAttemptsByOperation?.[context.operation];
        const operationLimit=budget?.maxLlmCallsByOperation?.[context.operation];
        if(budget&&operationLimit!==undefined&&(budgetItem?.attempts??0)>=operationLimit){
            budget.exhausted="llm";budget.exhaustedOperation=context.operation;throw new ResearchBudgetExceeded("llm");
        }
        if(phase) {
            if(!identity?.provider || !identity.model) throw new Error("phase_llm_attempt_identity_required");
            if(phase.maxAttempts!==undefined && phase.attempts>=phase.maxAttempts)throw new ResearchBudgetExceeded("llm");
            // Durable admission occurs before the in-memory attempt counter and, crucially,
            // before the provider client can issue its outbound request.
            phaseCallId=phase.ledger.admit({attemptId:phase.attemptId,operation:context.operation,sourceId:context.sourceId ?? null,...identity,
                ...(phase.invocationId?{invocationId:phase.invocationId}:{})});
            phase.attempts++;
        }
        if(budget) {
            const item=budgetItem ?? {attempts:0,sourceIds:[]};
            item.attempts++;
            if(context.sourceId && !item.sourceIds.includes(context.sourceId))item.sourceIds.push(context.sourceId);
            budget.llmAttemptsByOperation ??={};
            budget.llmAttemptsByOperation[context.operation]=item;
        }
    }
    if(budget)budget[kind]++;
    return phaseCallId;
}

export function finishPhaseLlmAttempt(callId:string|undefined,outcome:"succeeded"|"failed"|"interrupted",failureCode?:string):void {
    if(!callId)return;
    const operator=currentOperatorLlmAdmissionContext();
    const script=currentScriptGenerationExecution();
    if(script){script.ledger.finish(callId,outcome,failureCode);return;}
    if(operator){operator.finish(callId,outcome,failureCode);return;}
    const stageRun=stageRunLedgerContext.getStore();
    if(stageRun){stageRun.ledger.finish(callId,outcome,failureCode);return;}
    const phase=phaseLedgerContext.getStore();
    if(!phase)throw new Error("phase_llm_ledger_context_missing");
    phase.ledger.finish(callId,outcome,failureCode);
}

/** Keeps reservations attached to one immutable research stage run across discovery retries. */
export function withResearchStageRunBudgetLedger<T>(ledger:ResearchStageRunBudgetLedger,stageRunId:string,discoveryRunId:string,jobId:string,action:()=>T):T{
    const current=stageRunLedgerContext.getStore();
    if(current){if(current.ledger!==ledger||current.stageRunId!==stageRunId||current.jobId!==jobId)throw new Error("research_stage_run_nested_budget_mismatch");return action();}
    return stageRunLedgerContext.run({ledger,stageRunId,discoveryRunId,jobId},action);
}

export function withPhaseLlmAttemptLedger<T>(ledger:PhaseLlmAttemptLedger,attemptId:string,action:()=>T,options:{maxAttempts?:number;invocationId?:string}={}):T {
    if(options.maxAttempts!==undefined&&(!Number.isInteger(options.maxAttempts)||options.maxAttempts<1||options.maxAttempts>128))throw new Error("phase_llm_invocation_budget_invalid");
    const current=phaseLedgerContext.getStore();
    if(current){
        if(current.ledger!==ledger||current.attemptId!==attemptId)throw new Error("phase_llm_nested_context_mismatch");
        if(options.maxAttempts!==undefined&&options.maxAttempts!==current.maxAttempts)throw new Error("phase_llm_nested_budget_mismatch");
        if(options.invocationId!==undefined&&options.invocationId!==current.invocationId)throw new Error("phase_llm_nested_invocation_mismatch");
        // Nested service wrappers must share the same counter and ceiling; starting a
        // fresh AsyncLocalStorage context here would reset the invocation-wide cap.
        return action();
    }
    return phaseLedgerContext.run({ledger,attemptId,attempts:0,...(options.maxAttempts===undefined?{}:{maxAttempts:options.maxAttempts}),
        ...(options.invocationId===undefined?{}:{invocationId:options.invocationId})},action);
}

/** Attributes outbound inference HTTP attempts (including transport retries) to a bounded operation. */
export function withResearchBudgetOperation<T>(operation:ResearchBudgetOperation,action:()=>T,sourceId?:string):T {
    return operationContext.run({operation,...(sourceId ? {sourceId}: {})},action);
}

export function recordResearchBudgetOutcome(input:{operation?:ResearchBudgetOperation;status:"succeeded"|"failed"|"timed_out";latencyMs:number;
    promptTokens?:number;completionTokens?:number}):void {
    const budget=researchBudget.getStore();if(!budget)return;
    const operation=input.operation??operationContext.getStore()?.operation??"llm_inference";
    const item=budget.llmAttemptsByOperation?.[operation];if(!item)return;
    if(input.status==="succeeded")item.succeeded=(item.succeeded??0)+1;else item.failed=(item.failed??0)+1;
    if(input.status==="timed_out")item.timedOut=(item.timedOut??0)+1;
    const latency=Math.max(0,Number.isFinite(input.latencyMs)?input.latencyMs:0);
    item.totalLatencyMs=(item.totalLatencyMs??0)+latency;item.maxLatencyMs=Math.max(item.maxLatencyMs??0,latency);
    if(input.promptTokens!==undefined)item.promptTokens=(item.promptTokens??0)+input.promptTokens;
    if(input.completionTokens!==undefined)item.completionTokens=(item.completionTokens??0)+input.completionTokens;
}
export function recordResearchBudgetStructuredOutputFailure():void{const budget=researchBudget.getStore();const operation=operationContext.getStore()?.operation??"llm_inference";const item=budget?.llmAttemptsByOperation?.[operation];if(item)item.structuredOutputFailures=(item.structuredOutputFailures??0)+1;}
export function recordResearchBudgetRetry():void{const budget=researchBudget.getStore();const operation=operationContext.getStore()?.operation??"llm_inference";const item=budget?.llmAttemptsByOperation?.[operation];if(item)item.retries=(item.retries??0)+1;}
