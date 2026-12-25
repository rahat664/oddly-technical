export interface ScriptGenerationErrorDiagnostic {
  version: 2;
  category: "provider_budget_exhausted" | "invalid_structured_output" | "unexpected_programming_error" | "pipeline_exception";
  errorName: string;
  errorCode: string | null;
  safeMessage: string;
  callSite: string | null;
  stackFrames: string[];
  causeChain: Array<{ errorName: string; safeMessage: string }>;
  serializationFallback: boolean;
}

const MAX_MESSAGE = 700;
const MAX_STACK_FRAMES = 20;
const MAX_CAUSES = 3;

function redact(value: string, maximum = MAX_MESSAGE): string {
  return value
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/giu, "[REDACTED PRIVATE KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replace(/((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|credential|private[_-]?key)\s*[:=]\s*)[^\s,;]+/giu, "$1[REDACTED]")
    .replace(/([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|credential)=)[^&#\s]+/giu, "$1[REDACTED]")
    .replace(/[\r\n\t]+/gu, " ")
    .slice(0, maximum);
}

function readProperty(value: unknown, key: PropertyKey): unknown {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") return undefined;
  return Reflect.get(value, key);
}

function safeString(value: unknown, fallback: string, maximum = MAX_MESSAGE): string {
  return typeof value === "string" ? redact(value, maximum) : fallback;
}

function errorName(error: unknown): string {
  return safeString(readProperty(error, "name"), error !== null && typeof error === "object" ? "NonErrorThrownValue" : typeof error, 100);
}

function errorMessage(error: unknown): string {
  if (errorName(error) === "LlmHttpError") {
    const status = readProperty(error, "status");
    return typeof status === "number" && Number.isFinite(status)
      ? `LLM provider request failed (HTTP ${status})`
      : "LLM provider request failed";
  }
  if (errorName(error) === "ZodError") {
    const issues = readProperty(error, "issues");
    if (Array.isArray(issues)) {
      const safeIssues: string[] = [];
      for (const issue of issues.slice(0, 8)) {
        const code = safeString(readProperty(issue, "code"), "invalid", 80);
        const path = readProperty(issue, "path");
        const pathText = Array.isArray(path) ? path.slice(0, 6).map((part) => safeString(part, "?", 80)).join(".") : "";
        safeIssues.push(`${code}:${pathText}`);
      }
      return redact(`Structured output validation failed: ${safeIssues.join(", ")}`);
    }
    return "Structured output validation failed";
  }
  return safeString(readProperty(error, "message"), typeof error === "string" ? error : "Non-Error value thrown");
}

function errorCode(error: unknown): string | null {
  return safeString(readProperty(error, "code"), "", 120) || null;
}

function classify(name: string, message: string): ScriptGenerationErrorDiagnostic["category"] {
  if (/script_generation_http_attempt_budget_exhausted|phase_(?:4c4h_llm|llm)_budget_exhausted|ResearchBudgetExceeded/iu.test(`${name} ${message}`)) return "provider_budget_exhausted";
  if (name === "ZodError" || /structured output validation failed/iu.test(message)) return "invalid_structured_output";
  if (["TypeError", "ReferenceError", "RangeError"].includes(name)) return "unexpected_programming_error";
  return "pipeline_exception";
}

function fallbackDiagnostic(): ScriptGenerationErrorDiagnostic {
  return {
    version: 2,
    category: "pipeline_exception",
    errorName: "DiagnosticSerializationError",
    errorCode: null,
    safeMessage: "The thrown error could not be fully serialized safely",
    callSite: null,
    stackFrames: [],
    causeChain: [],
    serializationFallback: true,
  };
}

/** Must not throw: this is called from the last-resort stage failure path. */
export function serializeScriptGenerationError(error: unknown): ScriptGenerationErrorDiagnostic {
  try {
    const safeMessage = errorMessage(error);
    const name = errorName(error);
    const rawStack = readProperty(error, "stack");
    const stackFrames = typeof rawStack === "string"
      ? rawStack.split(/\r?\n/u).slice(1, MAX_STACK_FRAMES + 1).map((line) => redact(line.trim(), 500)).filter(Boolean)
      : [];
    const callSite = stackFrames.find((frame) => /(?:\.tsx?|\.mjs|\.cjs|\.js):\d+:\d+\)?$/u.test(frame)) ?? null;
    const causeChain: ScriptGenerationErrorDiagnostic["causeChain"] = [];
    let cause = readProperty(error, "cause");
    const seen = new Set<unknown>();
    while (cause !== undefined && causeChain.length < MAX_CAUSES && !seen.has(cause)) {
      seen.add(cause);
      causeChain.push({ errorName: errorName(cause), safeMessage: errorMessage(cause) });
      cause = readProperty(cause, "cause");
    }
    return {
      version: 2,
      category: classify(name, safeMessage),
      errorName: name,
      errorCode: errorCode(error),
      safeMessage,
      callSite,
      stackFrames,
      causeChain,
      serializationFallback: false,
    };
  } catch {
    return fallbackDiagnostic();
  }
}
