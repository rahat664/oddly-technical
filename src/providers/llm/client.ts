import { finishPhaseLlmAttempt, spendResearchBudget, ResearchBudgetExceeded, researchBudget, withResearchBudgetOperation, recordResearchBudgetOutcome, recordResearchBudgetStructuredOutputFailure, recordResearchBudgetRetry } from "../../core/research-budget.js";
import { currentOperatorLlmAdmissionContext } from "../../core/operator-llm-admission-context.js";
import { currentHookDiagnosticLedger, HookDiagnosticBudgetExceeded } from "../../core/hook-diagnostic-ledger.js";
import { currentScriptProviderAttribution, withScriptProviderAttribution } from "../../core/script-generation-attribution.js";
import { z } from "zod";

import {
    getLlmBaseUrl,
    loadLlmRuntimeConfig,
    type LlmRuntimeConfig,
    type LlmTimeoutClass,
} from "./runtime-config.js";

const ChatResponseSchema =
    z.object({
        choices: z
            .array(
                z.object({
                    message:
                        z.object({
                            content:
                                z.string(),
                        }),
                }),
            )
            .min(1),

        timings:
            z
                .object({
                    prompt_per_second:
                        z
                            .number()
                            .optional(),

                    predicted_per_second:
                        z
                            .number()
                            .optional(),
                })
                .optional(),

        usage:z.object({prompt_tokens:z.number().nonnegative().optional(),completion_tokens:z.number().nonnegative().optional()}).passthrough().optional(),
    });

const ModelListSchema =
    z.object({
        data:
            z.array(
                z
                    .object({
                        id:
                            z.string(),
                    })
                    .passthrough(),
            ),
    })
        .passthrough();

export interface StructuredLlmRequest {
    // Strictly bounded operations (claim repair) must not regenerate on failure.
    singleAttempt?: boolean;
    signal?: AbortSignal;
    system: string;
    user: string;

    schema: Record<
        string,
        unknown
    >;

    maxTokens?: number;

    timeoutClass?:
        LlmTimeoutClass;
}

export interface StructuredLlmResponse<T> {
    data: T;

    raw: string;

    timings?: {
        promptTokensPerSecond?: number;
        generationTokensPerSecond?: number;
    };
}

export interface LlmModelInfo {
    expectedModel: string;
    expectedModelLoaded: boolean;
    loadedModels: string[];
}

export interface LlmHealthResult {
    healthy: boolean;
    detail: string;

    model?: LlmModelInfo;

    structuredOutputPassed:
        boolean;
}

/** Reserve once immediately before each provider HTTP request, including metadata probes. */
async function withProviderRequest<T>(
    operation: "model_readiness" | "provider_health",
    config: LlmRuntimeConfig,
    request: () => Promise<T>,
): Promise<T> {
    const started=performance.now();
    const diagnostic = currentHookDiagnosticLedger();
    const diagnosticCallId = diagnostic?.admit({ method: "GET", endpoint: `${getLlmBaseUrl(config)}/v1/models`, provider: "llama.cpp", model: config.modelAlias });
    const callId = diagnostic ? undefined : withScriptProviderAttribution({ substage: operation }, () =>
        withResearchBudgetOperation(operation, () =>
            spendResearchBudget("llm", { provider: "llama.cpp", model: config.modelAlias }),
        ),
    );
    let result: T;
    try {
        result = await request();
    } catch (error: unknown) {
        const timedOut=error instanceof Error&&/timeout|timed out|abort/i.test(`${error.name} ${error.message}`);
        recordResearchBudgetOutcome({operation,status:timedOut?"timed_out":"failed",latencyMs:performance.now()-started});
        if (diagnosticCallId) diagnostic!.finish(diagnosticCallId, error instanceof Error && /timeout|timed out|abort/i.test(`${error.name} ${error.message}`) ? "interrupted" : "failed", "provider_transport_failure");
        if (callId) {
            const interrupted = error instanceof Error && /timeout|timed out|abort/i.test(`${error.name} ${error.message}`);
            finishPhaseLlmAttempt(callId, interrupted ? "interrupted" : "failed", interrupted ? "request_interrupted_or_timeout" : "provider_transport_failure");
        }
        throw error;
    }
    recordResearchBudgetOutcome({operation,status:result instanceof Response&&!result.ok?"failed":"succeeded",latencyMs:performance.now()-started});
    if (diagnosticCallId) diagnostic!.finish(diagnosticCallId, result instanceof Response && !result.ok ? "failed" : "succeeded", result instanceof Response && !result.ok ? `http_${result.status}` : undefined);
    if (callId) {
        if (result instanceof Response && !result.ok) {
            finishPhaseLlmAttempt(callId, "failed", `http_${result.status}`);
        } else {
            finishPhaseLlmAttempt(callId, "succeeded");
        }
    }
    return result;
}

class LlmHttpError extends Error {
    public readonly status:
        number;

    public readonly retryable:
        boolean;

    public constructor(
        status: number,
        retryable: boolean,
        detail: string,
    ) {
        super(
            `LLM HTTP ${status}: ${detail}`,
        );

        this.name =
            "LlmHttpError";

        this.status =
            status;

        this.retryable =
            retryable;
    }
}

const modelVerifiedUntil=new Map<string,number>();
const modelReadinessInFlight=new Map<string,Promise<void>>();
const modelReadinessKey=(config:LlmRuntimeConfig)=>`${getLlmBaseUrl(config)}\0${config.modelAlias}`;

export function modelReadinessCacheTtlMs(raw=process.env.HARNESS_LLM_MODEL_READINESS_TTL_MS):number {
    if(raw===undefined)return 300_000;
    if(!/^\d{1,6}$/u.test(raw))throw new Error("harness_llm_model_readiness_ttl_ms_invalid");
    const value=Number(raw);
    if(value<30_000||value>300_000)throw new Error("harness_llm_model_readiness_ttl_ms_out_of_bounds");
    return value;
}

function sleep(
    milliseconds: number,
): Promise<void> {
    return new Promise(
        (resolve) =>
            setTimeout(
                resolve,
                milliseconds,
            ),
    );
}

function truncate(
    value: string,
    maximum = 1000,
): string {
    if (
        value.length <=
        maximum
    ) {
        return value;
    }

    return (
        value.slice(
            0,
            maximum,
        ) +
        "..."
    );
}

function isRetryableHttpStatus(
    status: number,
): boolean {
    return (
        status === 408 ||
        status === 429 ||
        status === 500 ||
        status === 502 ||
        status === 503 ||
        status === 504
    );
}

function getTimeoutMs(
    config:
    LlmRuntimeConfig,
    timeoutClass:
    LlmTimeoutClass,
): number {
    return config
        .requestTimeoutMs[
        timeoutClass
        ];
}

export async function getLlmModelInfo():
    Promise<LlmModelInfo> {
    const config =
        loadLlmRuntimeConfig();

    const baseUrl =
        getLlmBaseUrl(
            config,
        );

    let response:
        Response;

    try {
        response = await withProviderRequest("model_readiness", config, () =>
            fetch(`${baseUrl}/v1/models`, {
                signal: AbortSignal.timeout(5000),
                redirect: "error",
            }),
        );
    } catch (
        error: unknown
        ) {
        if (error instanceof ResearchBudgetExceeded || (error instanceof Error && /^(phase_4c4h_llm_budget_exhausted|phase_llm_)/u.test(error.message))) {
            throw error;
        }
        const detail =
            error instanceof Error
                ? error.message
                : String(error);

        throw new Error(
            `LLM server unavailable at ${baseUrl}. Start it with "pnpm run llm:start". ${detail}`,
        );
    }

    if (!response.ok) {
        const detail =
            await response.text();

        throw new Error(
            `Unable to read LLM models: HTTP ${response.status}: ${truncate(detail)}`,
        );
    }

    const raw:
        unknown =
        await response.json();

    const parsed =
        ModelListSchema.parse(
            raw,
        );

    const loadedModels =
        parsed.data.map(
            (model) =>
                model.id,
        );

    return {
        expectedModel:
        config.modelAlias,

        expectedModelLoaded:
            loadedModels.includes(
                config.modelAlias,
            ),

        loadedModels,
    };
}

async function ensureExpectedModelLoaded(
    config:
    LlmRuntimeConfig,
): Promise<void> {
    const key=modelReadinessKey(config);
    if(Date.now()<(modelVerifiedUntil.get(key)??0))return;
    let pending=modelReadinessInFlight.get(key);
    if(!pending){
        pending=(async()=>{
            const info=await getLlmModelInfo();
            if(!info.expectedModelLoaded)throw new Error([
                `Expected LLM model is not loaded: ${config.modelAlias}.`,
                `Loaded models: ${info.loadedModels.join(", ") || "none"}`,
            ].join(" "));
            modelVerifiedUntil.set(key,Date.now()+modelReadinessCacheTtlMs());
        })();
        modelReadinessInFlight.set(key,pending);
    }
    try{await pending;}finally{if(modelReadinessInFlight.get(key)===pending)modelReadinessInFlight.delete(key);}
}

async function postChatWithTransportRetry(
    config:
    LlmRuntimeConfig,

    request:
    StructuredLlmRequest,

    systemPrompt:
    string,
    retryOrdinalBase = 0,
): Promise<unknown> {
    const baseUrl =
        getLlmBaseUrl(
            config,
        );

    const timeoutClass =
        request.timeoutClass ??
        "normal";

    const timeoutMs =
        getTimeoutMs(
            config,
            timeoutClass,
        );

    let lastError:
        unknown;

    for (
        let attempt = 1;
        attempt <=
        config.transportFailureAttempts;
        attempt += 1
    ) {
        const attemptStarted=performance.now();
        let phaseCallId:string|undefined;
        let phaseOutcomeRecorded=false;
        try {
            const diagnostic = currentHookDiagnosticLedger();
            const attribution = { ...currentScriptProviderAttribution(), retryOrdinal: retryOrdinalBase + attempt };
            phaseCallId = diagnostic
                ? diagnostic.admit({ method: "POST", endpoint: `${baseUrl}/v1/chat/completions`, provider: "llama.cpp", model: config.modelAlias })
                : withScriptProviderAttribution(attribution, () => spendResearchBudget("llm",{provider:"llama.cpp",model:config.modelAlias}));
            const response =
                await fetch(
                    `${baseUrl}/v1/chat/completions`,
                    {
                        method:
                            "POST",

                        headers: {
                            "Content-Type":
                                "application/json",
                        },

                        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...[request.signal, researchBudget.getStore()?.signal].filter((signal): signal is AbortSignal => signal !== undefined)]),

                        // A redirect would create another HTTP transaction without a
                        // corresponding pretransport admission. Fail it at this hop.
                        redirect: "error",

                        body:
                            JSON.stringify({
                                model:
                                config.modelAlias,

                                messages: [
                                    {
                                        role:
                                            "system",
                                        content:
                                        systemPrompt,
                                    },
                                    {
                                        role:
                                            "user",
                                        content:
                                        request.user,
                                    },
                                ],

                                max_tokens:
                                    request.maxTokens ??
                                    300,

                                reasoning_effort:
                                    "none",

                                chat_template_kwargs: {
                                    enable_thinking:
                                        false,
                                },

                                response_format: {
                                    type:
                                        "json_object",

                                    schema:
                                    request.schema,
                                },
                            }),
                    },
                );

            if (
                !response.ok
            ) {
                recordResearchBudgetOutcome({status:"failed",latencyMs:performance.now()-attemptStarted});
                const body =
                    await response.text();

                const retryable =
                    isRetryableHttpStatus(
                        response.status,
                    );

                const error =
                    new LlmHttpError(
                        response.status,
                        retryable,
                        truncate(
                            body,
                        ),
                    );

                if (currentHookDiagnosticLedger()) {
                    if (!phaseCallId) throw new Error("hook_diagnostic_admission_missing");
                    currentHookDiagnosticLedger()!.finish(phaseCallId, "failed", `http_${response.status}`);
                }
                else finishPhaseLlmAttempt(phaseCallId,"failed",`http_${response.status}`);
                phaseOutcomeRecorded=true;

                if (
                    !retryable
                ) {
                    throw error;
                }

                lastError =
                    error;

                if (
                    attempt ===
                    config.transportFailureAttempts
                ) {
                    throw error;
                }

                recordResearchBudgetRetry();

                await sleep(
                    250 *
                    2 **
                    (attempt - 1),
                );

                continue;
            }

            const body=await response.json();
            const usage=(body&&typeof body==="object"? (body as any).usage:undefined);
            recordResearchBudgetOutcome({status:"succeeded",latencyMs:performance.now()-attemptStarted,
                ...(typeof usage?.prompt_tokens==="number"?{promptTokens:usage.prompt_tokens}:{}),
                ...(typeof usage?.completion_tokens==="number"?{completionTokens:usage.completion_tokens}:{})});
            if (currentHookDiagnosticLedger()) {
                if (!phaseCallId) throw new Error("hook_diagnostic_admission_missing");
                currentHookDiagnosticLedger()!.finish(phaseCallId, "succeeded");
            }
            else finishPhaseLlmAttempt(phaseCallId,"succeeded");
            phaseOutcomeRecorded=true;
            return body;
        } catch (
            error: unknown
            ) {
            if (error instanceof ResearchBudgetExceeded || error instanceof HookDiagnosticBudgetExceeded) throw error;
            if (error instanceof Error && (error.message.startsWith("phase_llm_") || error.message.startsWith("operator_llm_") || error.message === "script_generation_http_attempt_budget_exhausted")) throw error;
            if(!phaseOutcomeRecorded) {
                const interrupted=request.signal?.aborted || researchBudget.getStore()?.signal?.aborted ||
                    (Boolean(currentOperatorLlmAdmissionContext()) && error instanceof Error && /timeout|timed out|abort/i.test(`${error.name} ${error.message}`));
                const timedOut=error instanceof Error&&/timeout|timed out|abort/i.test(`${error.name} ${error.message}`);
                recordResearchBudgetOutcome({status:timedOut?"timed_out":"failed",latencyMs:performance.now()-attemptStarted});
                const failureCode=error instanceof LlmHttpError ? `http_${error.status}` :
                    error instanceof Error && /timeout|timed out|abort/i.test(error.name+" "+error.message) ? "request_interrupted_or_timeout" :
                    error instanceof SyntaxError ? "invalid_json_response" : "provider_transport_failure";
                if(phaseCallId){
                    if (currentHookDiagnosticLedger()) currentHookDiagnosticLedger()!.finish(phaseCallId, interrupted ? "interrupted" : "failed", failureCode);
                    else finishPhaseLlmAttempt(phaseCallId,interrupted?"interrupted":"failed",failureCode);
                }
                phaseOutcomeRecorded=true;
            }
            if (
                error instanceof
                LlmHttpError &&
                !error.retryable
            ) {
                throw error;
            }

            lastError =
                error;

            if (
                attempt ===
                config.transportFailureAttempts
            ) {
                break;
            }

            recordResearchBudgetRetry();

            await sleep(
                250 *
                2 **
                (attempt - 1),
            );
        }
    }

    const detail =
        lastError instanceof Error
            ? lastError.message
            : String(
                lastError,
            );

    throw new Error(
        `LLM transport failed after ${config.transportFailureAttempts} attempt(s): ${detail}`,
    );
}

export async function requestStructuredJson<T>(
    request:
    StructuredLlmRequest,

    validator:
    z.ZodType<T>,
): Promise<
    StructuredLlmResponse<T>
> {
    const config =
        loadLlmRuntimeConfig();
    if (request.singleAttempt) {
        config.transportFailureAttempts = 1;
        config.malformedStructuredOutputAttempts = 1;
    }

    await ensureExpectedModelLoaded(
        config,
    );

    let lastValidationError:
        unknown;
    let lastTopLevelKeys: string[] = [];

    for (
        let schemaAttempt = 1;
        schemaAttempt <=
        config.malformedStructuredOutputAttempts;
        schemaAttempt += 1
    ) {
        const systemPrompt =
            schemaAttempt === 1
                ? request.system
                : [
                    request.system,
                    "",
                    "Your previous response did not satisfy the required structured output.",
                    "Return only valid JSON matching the supplied schema exactly.",
                    "Do not add commentary, markdown, or additional fields.",
                ].join(
                    "\n",
                );

        /*
         * Transport errors are handled
         * independently and propagate if
         * their bounded retry budget is
         * exhausted.
         */
        const rawResponse =
            await postChatWithTransportRetry(
                config,
                request,
                systemPrompt,
                (schemaAttempt - 1) * config.transportFailureAttempts,
            );

        let content:
            string;

        let timings:
            z.infer<
                typeof ChatResponseSchema
            >["timings"];

        try {
            const parsedResponse =
                ChatResponseSchema.parse(
                    rawResponse,
                );

            const messageContent =
                parsedResponse
                    .choices[0]
                    ?.message
                    .content;

            if (
                !messageContent
            ) {
                throw new Error(
                    "LLM returned empty content",
                );
            }

            content =
                messageContent;

            timings =
                parsedResponse.timings;

            const json:
                unknown =
                JSON.parse(
                    content,
                );

            if (typeof json === "object" && json !== null && !Array.isArray(json)) {
                lastTopLevelKeys = Object.keys(json).slice(0, 20).sort();
            }

            const validated =
                validator.parse(
                    json,
                );

            return {
                data:
                validated,

                raw:
                content,

                ...(timings
                    ? {
                        timings: {
                            ...(timings
                                .prompt_per_second !==
                            undefined
                                ? {
                                    promptTokensPerSecond:
                                    timings
                                        .prompt_per_second,
                                }
                                : {}),

                            ...(timings
                                .predicted_per_second !==
                            undefined
                                ? {
                                    generationTokensPerSecond:
                                    timings
                                        .predicted_per_second,
                                }
                                : {}),
                        },
                    }
                    : {}),
            };
        } catch (
            error: unknown
            ) {
            lastValidationError =
                error;
            recordResearchBudgetStructuredOutputFailure();

            if (
                schemaAttempt ===
                config.malformedStructuredOutputAttempts
            ) {
                break;
            }
            recordResearchBudgetRetry();
        }
    }

    const detail =
        lastValidationError instanceof Error
            ? lastValidationError.message
            : String(
                lastValidationError,
            );

    const keys = lastTopLevelKeys.length ? ` Returned top-level keys: ${lastTopLevelKeys.join(", ")}.` : "";
    throw new Error(
        `LLM structured output validation failed after ${config.malformedStructuredOutputAttempts} attempt(s): ${truncate(detail)}${keys}`,
    );
}

export async function checkLlmHealth(
    options: {
        structuredOutputTest?:
            boolean;
    } = {},
): Promise<LlmHealthResult> {
    const config =
        loadLlmRuntimeConfig();

    const baseUrl =
        getLlmBaseUrl(
            config,
        );

    try {
        const healthResponse = await withProviderRequest("provider_health", config, () =>
            fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5000), redirect: "error" }),
        );

        if (
            !healthResponse.ok
        ) {
            return {
                healthy:
                    false,

                detail:
                    `llama.cpp health endpoint returned HTTP ${healthResponse.status}`,

                structuredOutputPassed:
                    false,
            };
        }

        const model =
            await getLlmModelInfo();

        if (
            !model.expectedModelLoaded
        ) {
            return {
                healthy:
                    false,

                detail:
                    `Wrong model loaded. Expected ${model.expectedModel}. Loaded: ${model.loadedModels.join(", ") || "none"}`,

                model,

                structuredOutputPassed:
                    false,
            };
        }

        modelVerifiedUntil.set(modelReadinessKey(config),Date.now()+modelReadinessCacheTtlMs());

        if (
            options
                .structuredOutputTest
        ) {
            const validator =
                z
                    .object({
                        ok:
                            z.literal(
                                true,
                            ),
                    })
                    .strict();

            await requestStructuredJson(
                {
                    system:
                        "You are a local LLM health-check responder.",

                    user:
                        "Return an object whose only field is ok and whose value is true.",

                    schema: {
                        type:
                            "object",

                        additionalProperties:
                            false,

                        required: [
                            "ok",
                        ],

                        properties: {
                            ok: {
                                type:
                                    "boolean",

                                const:
                                    true,
                            },
                        },
                    },

                    maxTokens:
                        32,

                    timeoutClass:
                        "simple",
                },

                validator,
            );

            return {
                healthy:
                    true,

                detail:
                    `Healthy. Expected model ${config.modelAlias} loaded and structured output passed.`,

                model,

                structuredOutputPassed:
                    true,
            };
        }

        return {
            healthy:
                true,

            detail:
                `Healthy. Expected model ${config.modelAlias} loaded.`,

            model,

            structuredOutputPassed:
                false,
        };
    } catch (
        error: unknown
        ) {
        const detail =
            error instanceof Error
                ? error.message
                : String(
                    error,
                );

        return {
            healthy:
                false,

            detail,

            structuredOutputPassed:
                false,
        };
    }
}

/** Readiness-only contract: one health GET followed by one model-list GET, no polling or inference. */
export async function checkLlmReadinessOnly():Promise<{healthVerified:true;expectedModel:string;loadedModels:string[];inferenceTested:false}> {
    const result=await checkLlmHealth();
    if(!result.healthy||!result.model?.expectedModelLoaded)
        throw new Error(`llm_readiness_failed:${result.detail}`);
    return {healthVerified:true,expectedModel:result.model.expectedModel,loadedModels:result.model.loadedModels,inferenceTested:false};
}
