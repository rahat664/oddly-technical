import { AsyncLocalStorage } from "node:async_hooks";

const executionContext = new AsyncLocalStorage<{ suppressAdvance: boolean }>();

export function runWithoutPipelineAdvance<T>(work: () => Promise<T>): Promise<T> {
  return executionContext.run({ suppressAdvance: true }, work);
}

export function shouldSuppressPipelineAdvance(): boolean {
  return executionContext.getStore()?.suppressAdvance === true;
}
