import { AsyncLocalStorage } from "node:async_hooks";

export type OperatorLlmRequestOutcome = "succeeded" | "failed" | "interrupted";
export interface OperatorLlmAdmissionContext {
  readonly jobId: string;
  readonly stageRunId: string;
  readonly executionId: string;
  readonly requestLimit: number;
  admit(input: { operation: "llm_inference"; provider: string; model: string }): string;
  finish(requestId: string, outcome: OperatorLlmRequestOutcome, failureCode?: string): void;
}

const context = new AsyncLocalStorage<OperatorLlmAdmissionContext>();

export function withOperatorLlmAdmissionContext<T>(value: OperatorLlmAdmissionContext, action: () => T): T {
  return context.run(value, action);
}

export function currentOperatorLlmAdmissionContext(): OperatorLlmAdmissionContext | undefined {
  return context.getStore();
}

export function assertOperatorLlmAdmissionContext(binding?: { jobId: string; stageRunId: string }): OperatorLlmAdmissionContext {
  const current = context.getStore();
  if (!current) throw new Error("operator_llm_admission_context_required");
  if (binding && (current.jobId !== binding.jobId || current.stageRunId !== binding.stageRunId))
    throw new Error("operator_llm_admission_context_binding_mismatch");
  if (!current.executionId || !Number.isInteger(current.requestLimit) || current.requestLimit < 1)
    throw new Error("operator_llm_admission_context_invalid");
  return current;
}
