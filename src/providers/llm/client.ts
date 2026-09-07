import { z } from "zod";

const ChatResponseSchema = z.object({
    choices: z
        .array(
            z.object({
                message: z.object({
                    content: z.string(),
                }),
            }),
        )
        .min(1),

    timings: z
        .object({
            prompt_per_second:
                z.number().optional(),

            predicted_per_second:
                z.number().optional(),
        })
        .optional(),
});

export interface StructuredLlmRequest {
    system: string;
    user: string;

    schema: Record<
        string,
        unknown
    >;

    maxTokens?: number;
}

export interface StructuredLlmResponse<T> {
    data: T;

    raw: string;

    timings?: {
        promptTokensPerSecond?: number;
        generationTokensPerSecond?: number;
    };
}

export async function requestStructuredJson<T>(
    request: StructuredLlmRequest,
    validator: z.ZodType<T>,
): Promise<StructuredLlmResponse<T>> {
    const response = await fetch(
        "http://127.0.0.1:8080/v1/chat/completions",
        {
            method: "POST",

            headers: {
                "Content-Type":
                    "application/json",
            },

            body: JSON.stringify({
                model:
                    "oddly-qwen3-4b",

                messages: [
                    {
                        role: "system",
                        content:
                        request.system,
                    },
                    {
                        role: "user",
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

    if (!response.ok) {
        const body =
            await response.text();

        throw new Error(
            `LLM request failed: HTTP ${response.status}: ${body}`,
        );
    }

    const rawResponse:
        unknown =
        await response.json();

    const parsedResponse =
        ChatResponseSchema.parse(
            rawResponse,
        );

    const content =
        parsedResponse
            .choices[0]
            ?.message.content;

    if (!content) {
        throw new Error(
            "LLM returned empty content",
        );
    }

    let json: unknown;

    try {
        json = JSON.parse(
            content,
        );
    } catch {
        throw new Error(
            `LLM returned invalid JSON: ${content}`,
        );
    }

    const validated =
        validator.parse(
            json,
        );

    const timings =
        parsedResponse.timings;

    return {
        data: validated,

        raw: content,

        ...(timings
            ? {
                timings: {
                    ...(timings.prompt_per_second !==
                    undefined
                        ? {
                            promptTokensPerSecond:
                            timings.prompt_per_second,
                        }
                        : {}),

                    ...(timings.predicted_per_second !==
                    undefined
                        ? {
                            generationTokensPerSecond:
                            timings.predicted_per_second,
                        }
                        : {}),
                },
            }
            : {}),
    };
}