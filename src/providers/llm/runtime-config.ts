import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";
import { z } from "zod";

const RuntimeConfigSchema =
    z.object({
        SYCL: z.object({
            verified_device:
                z.object({
                    id: z.string().min(1),
                    name: z.string().min(1),
                }),

            GPU_layer_offload:
                z.object({
                    initial_attempt:
                        z.object({
                            n_gpu_layers:
                                z
                                    .number()
                                    .int()
                                    .nonnegative(),
                        }),
                }),

            environment:
                z
                    .object({
                        recommended:
                            z
                                .object({
                                    ZES_ENABLE_SYSMAN:
                                        z.string(),
                                })
                                .optional(),
                    })
                    .optional(),
        }),

        LLM: z.object({
            server: z.object({
                primary:
                    z.object({
                        engine:
                            z.literal(
                                "llama.cpp",
                            ),

                        backend:
                            z.literal(
                                "SYCL",
                            ),

                        executable_path:
                            z
                                .string()
                                .min(1),

                        host:
                            z
                                .string()
                                .min(1),

                        port:
                            z
                                .number()
                                .int()
                                .min(1)
                                .max(65535),

                        parallel_slots:
                            z
                                .number()
                                .int()
                                .positive(),
                    }),
            }),

            model: z.object({
                primary:
                    z.object({
                        family:
                            z.string(),
                        size:
                            z.string(),

                        format:
                            z.literal(
                                "GGUF",
                            ),

                        alias:
                            z
                                .string()
                                .min(1),

                        path:
                            z
                                .string()
                                .min(1),
                    }),
            }),

            context:
                z.object({
                    initial_tokens:
                        z
                            .number()
                            .int()
                            .positive(),
                }),

            batch_size:
                z.object({
                    initial:
                        z
                            .number()
                            .int()
                            .positive(),
                }),
        }),

        timeouts:
            z.object({
                LLM_request_seconds:
                    z.object({
                        simple:
                            z
                                .number()
                                .positive(),

                        normal:
                            z
                                .number()
                                .positive(),

                        complex:
                            z
                                .number()
                                .positive(),
                    }),
            }),

        retries:
            z.object({
                LLM:
                    z.object({
                        transport_failure_attempts:
                            z
                                .number()
                                .int()
                                .min(1)
                                .max(5),

                        malformed_structured_output_attempts:
                            z
                                .number()
                                .int()
                                .min(1)
                                .max(5),
                    }),
            }),
    });

export type LlmTimeoutClass =
    | "simple"
    | "normal"
    | "complex";

export interface LlmRuntimeConfig {
    executablePath: string;
    modelPath: string;
    modelAlias: string;

    host: string;
    port: number;

    deviceId: string;
    deviceName: string;

    contextTokens: number;
    batchSize: number;
    parallelSlots: number;
    gpuLayers: number;

    zesEnableSysman: string;

    requestTimeoutMs: {
        simple: number;
        normal: number;
        complex: number;
    };

    transportFailureAttempts: number;
    malformedStructuredOutputAttempts: number;
}

export function loadLlmRuntimeConfig():
    LlmRuntimeConfig {
    const configPath =
        path.resolve(
            process.cwd(),
            "config",
            "runtime.yaml",
        );

    const raw =
        fs.readFileSync(
            configPath,
            "utf8",
        );

    const parsed =
        RuntimeConfigSchema.parse(
            parse(raw),
        );

    return {
        executablePath:
        parsed.LLM.server
            .primary
            .executable_path,

        modelPath:
        parsed.LLM.model
            .primary.path,

        modelAlias:
        parsed.LLM.model
            .primary.alias,

        host:
        parsed.LLM.server
            .primary.host,

        port:
        parsed.LLM.server
            .primary.port,

        deviceId:
        parsed.SYCL
            .verified_device.id,

        deviceName:
        parsed.SYCL
            .verified_device.name,

        contextTokens:
        parsed.LLM.context
            .initial_tokens,

        batchSize:
        parsed.LLM.batch_size
            .initial,

        parallelSlots:
        parsed.LLM.server
            .primary
            .parallel_slots,

        gpuLayers:
        parsed.SYCL
            .GPU_layer_offload
            .initial_attempt
            .n_gpu_layers,

        zesEnableSysman:
            parsed.SYCL.environment
                ?.recommended
                ?.ZES_ENABLE_SYSMAN ??
            "1",

        requestTimeoutMs: {
            simple:
                parsed.timeouts
                    .LLM_request_seconds
                    .simple *
                1000,

            normal:
                parsed.timeouts
                    .LLM_request_seconds
                    .normal *
                1000,

            complex:
                parsed.timeouts
                    .LLM_request_seconds
                    .complex *
                1000,
        },

        transportFailureAttempts:
        parsed.retries.LLM
            .transport_failure_attempts,

        malformedStructuredOutputAttempts:
        parsed.retries.LLM
            .malformed_structured_output_attempts,
    };
}

export function getLlmBaseUrl(
    config: LlmRuntimeConfig,
): string {
    return `http://${config.host}:${config.port}`;
}