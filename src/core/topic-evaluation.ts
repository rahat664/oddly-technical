import { z } from "zod";

export const TopicEvaluationSchema = z
    .object({
        topic: z
            .string()
            .min(3),

        score: z
            .number()
            .int()
            .min(0)
            .max(100),

        approved: z
            .boolean(),

        reasons: z
            .array(
                z.string().min(1),
            )
            .min(1)
            .max(3),
    })
    .strict();

export type TopicEvaluation = z.infer<
    typeof TopicEvaluationSchema
>;

export const TOPIC_EVALUATION_JSON_SCHEMA = {
    type: "object",

    additionalProperties: false,

    required: [
        "topic",
        "score",
        "approved",
        "reasons",
    ],

    properties: {
        topic: {
            type: "string",
        },

        score: {
            type: "integer",
            minimum: 0,
            maximum: 100,
        },

        approved: {
            type: "boolean",
        },

        reasons: {
            type: "array",

            minItems: 1,
            maxItems: 3,

            items: {
                type: "string",
            },
        },
    },
} as const;