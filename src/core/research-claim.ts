import { z } from "zod";

export const ExtractedClaimSchema = z
    .object({
        claim: z
            .string()
            .trim()
            .min(10)
            .max(500),

        evidence: z
            .string()
            .trim()
            .min(5)
            .max(700),

        importance: z
            .number()
            .int()
            .min(1)
            .max(5),

        confidence: z
            .number()
            .int()
            .min(0)
            .max(100),
    })
    .strict();

export const ResearchClaimExtractionSchema = z
    .object({
        claims: z
            .array(
                ExtractedClaimSchema,
            )
            .min(1)
            .max(8),
    })
    .strict();

export type ExtractedClaim = z.infer<
    typeof ExtractedClaimSchema
>;

export type ResearchClaimExtraction = z.infer<
    typeof ResearchClaimExtractionSchema
>;

export const RESEARCH_CLAIM_JSON_SCHEMA = {
    type: "object",

    additionalProperties: false,

    required: [
        "claims",
    ],

    properties: {
        claims: {
            type: "array",

            minItems: 1,
            maxItems: 8,

            items: {
                type: "object",

                additionalProperties: false,

                required: [
                    "claim",
                    "evidence",
                    "importance",
                    "confidence",
                ],

                properties: {
                    claim: {
                        type: "string",
                    },

                    evidence: {
                        type: "string",
                    },

                    importance: {
                        type: "integer",
                        minimum: 1,
                        maximum: 5,
                    },

                    confidence: {
                        type: "integer",
                        minimum: 0,
                        maximum: 100,
                    },
                },
            },
        },
    },
} as const;