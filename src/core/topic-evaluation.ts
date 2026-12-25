import { z } from "zod";
import { SCRIPT_GENERATION_CONFIG } from "./script-generation-config.js";

import {
    TOPIC_PENALTY_CODES,
    type TopicScoringConfig,
} from "./topic-strategy.js";

export const TopicDimensionsSchema =
    z
        .object({
            audience_curiosity:
                z.number().int().min(0).max(100),

            brand_fit:
                z.number().int().min(0).max(100),

            short_form_potential:
                z.number().int().min(0).max(100),

            originality_opportunity:
                z.number().int().min(0).max(100),

            demand_or_trend:
                z.number().int().min(0).max(100),

            historical_channel_fit:
                z.number().int().min(0).max(100),

            target_market_relevance:
                z.number().int().min(0).max(100),

            evergreen_value:
                z.number().int().min(0).max(100),

            subscriber_conversion_potential:
                z.number().int().min(0).max(100),

            share_potential:
                z.number().int().min(0).max(100),
        })
        .strict();

export const TopicEditorialChecksSchema =
    z
        .object({
            weird_or_interesting:
                z.boolean(),

            normal_person_cares:
                z.boolean(),

            clearly_explainable:
                z.boolean(),

            satisfying_payoff:
                z.boolean(),

            original_perspective_opportunity:
                z.boolean(),
        })
        .strict();

const TopicPenaltyCodeSchema =
    z.enum(
        TOPIC_PENALTY_CODES,
    );

export const TopicPenaltyAssessmentSchema =
    z
        .object({
            code:
            TopicPenaltyCodeSchema,

            reason:
                z.string().min(1),
        })
        .strict();

export const TopicEvaluationDraftSchema =
    z
        .object({
            topic:
                z.string().min(3),

            angle:
                z.string().min(3),

            curiosityGap:
                z.string().min(3),

            targetViewer:
                z.string().min(3),

            whyNow:
                z.string().min(1),

            estimatedDurationSeconds:
                z
                    .number()
                    .int()
                    .min(SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds)
                    .max(SCRIPT_GENERATION_CONFIG.maximumShortDurationSeconds),

            dimensions:
            TopicDimensionsSchema,

            editorialChecks:
            TopicEditorialChecksSchema,

            penalties:
                z
                    .array(
                        TopicPenaltyAssessmentSchema,
                    )
                    .max(
                        TOPIC_PENALTY_CODES.length,
                    ),

            confidence:
                z
                    .number()
                    .int()
                    .min(0)
                    .max(100),

            strengths:
                z
                    .array(
                        z.string().min(1),
                    )
                    .min(1)
                    .max(3),

            concerns:
                z
                    .array(
                        z.string().min(1),
                    )
                    .max(3),
        })
        .strict()
        .superRefine(
            (
                value,
                ctx,
            ) => {
                const seen =
                    new Set<string>();

                for (
                    const penalty of
                    value.penalties
                    ) {
                    if (
                        seen.has(
                            penalty.code,
                        )
                    ) {
                        ctx.addIssue({
                            code:
                            z.ZodIssueCode.custom,

                            path: [
                                "penalties",
                            ],

                            message:
                                `Duplicate penalty code: ${penalty.code}`,
                        });
                    }

                    seen.add(
                        penalty.code,
                    );
                }

                const normalizedAngle =
                    value.angle
                        .trim()
                        .toLowerCase();

                const forbiddenAnglePhrases = [
                    "why should a normal person care",
                    "can we explain it clearly",
                    "is there a satisfying payoff",
                    "what is weird",
                    "original oddly technical perspective",
                ];

                for (
                    const phrase of
                    forbiddenAnglePhrases
                    ) {
                    if (
                        normalizedAngle.includes(
                            phrase,
                        )
                    ) {
                        ctx.addIssue({
                            code:
                            z.ZodIssueCode.custom,

                            path: [
                                "angle",
                            ],

                            message:
                                "Angle must contain the actual editorial framing, not an editorial evaluation question.",
                        });

                        break;
                    }
                }

                const normalizedGap =
                    value.curiosityGap
                        .trim()
                        .toLowerCase();

                const metaGapPhrases = [
                    "the concept creates",
                    "genuine information gap",
                    "this concept",
                    "audience curiosity",
                ];

                if (
                    normalizedGap.startsWith(
                        "yes",
                    ) ||
                    normalizedGap.startsWith(
                        "no",
                    ) ||
                    metaGapPhrases.some(
                        (phrase) =>
                            normalizedGap.includes(
                                phrase,
                            ),
                    )
                ) {
                    ctx.addIssue({
                        code:
                        z.ZodIssueCode.custom,

                        path: [
                            "curiosityGap",
                        ],

                        message:
                            "Curiosity gap must describe the actual viewer-facing mystery, not the evaluation process.",
                    });
                }
            },
        );

export type TopicEvaluationDraft =
    z.infer<
        typeof TopicEvaluationDraftSchema
    >;

export const TopicEvaluationSchema =
    TopicEvaluationDraftSchema
        .safeExtend({
            strategyVersion:
                z.string().min(1),

            weightedScoreBeforePenalties:
                z
                    .number()
                    .int()
                    .min(0)
                    .max(100),

            penaltyTotal:
                z
                    .number()
                    .int()
                    .min(-200)
                    .max(0),

            score:
                z
                    .number()
                    .int()
                    .min(0)
                    .max(100),

            editorialPassed:
                z.boolean(),

            approvalThreshold:
                z
                    .number()
                    .int()
                    .min(0)
                    .max(100),

            approved:
                z.boolean(),

            reasons:
                z
                    .array(
                        z.string().min(1),
                    )
                    .min(1)
                    .max(3),
        });

export type TopicEvaluation =
    z.infer<
        typeof TopicEvaluationSchema
    >;

export const TOPIC_EVALUATION_DRAFT_JSON_SCHEMA = {
    type: "object",

    additionalProperties: false,

    required: [
        "topic",
        "angle",
        "curiosityGap",
        "targetViewer",
        "whyNow",
        "estimatedDurationSeconds",
        "dimensions",
        "editorialChecks",
        "penalties",
        "confidence",
        "strengths",
        "concerns",
    ],

    properties: {
        topic: {
            type: "string",
        },

        angle: {
            type: "string",
        },

        curiosityGap: {
            type: "string",
        },

        targetViewer: {
            type: "string",
        },

        whyNow: {
            type: "string",
        },

        estimatedDurationSeconds: {
            type: "integer",
            minimum: SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds,
            maximum: SCRIPT_GENERATION_CONFIG.maximumShortDurationSeconds,
        },

        dimensions: {
            type: "object",

            additionalProperties: false,

            required: [
                "audience_curiosity",
                "brand_fit",
                "short_form_potential",
                "originality_opportunity",
                "demand_or_trend",
                "historical_channel_fit",
                "target_market_relevance",
                "evergreen_value",
                "subscriber_conversion_potential",
                "share_potential",
            ],

            properties: {
                audience_curiosity: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                brand_fit: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                short_form_potential: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                originality_opportunity: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                demand_or_trend: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                historical_channel_fit: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                target_market_relevance: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                evergreen_value: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                subscriber_conversion_potential: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },

                share_potential: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                },
            },
        },

        editorialChecks: {
            type: "object",

            additionalProperties: false,

            required: [
                "weird_or_interesting",
                "normal_person_cares",
                "clearly_explainable",
                "satisfying_payoff",
                "original_perspective_opportunity",
            ],

            properties: {
                weird_or_interesting: {
                    type: "boolean",
                },

                normal_person_cares: {
                    type: "boolean",
                },

                clearly_explainable: {
                    type: "boolean",
                },

                satisfying_payoff: {
                    type: "boolean",
                },

                original_perspective_opportunity: {
                    type: "boolean",
                },
            },
        },

        penalties: {
            type: "array",

            maxItems:
            TOPIC_PENALTY_CODES.length,

            items: {
                type: "object",

                additionalProperties: false,

                required: [
                    "code",
                    "reason",
                ],

                properties: {
                    code: {
                        type: "string",
                        enum:
                        TOPIC_PENALTY_CODES,
                    },

                    reason: {
                        type: "string",
                    },
                },
            },
        },

        confidence: {
            type: "integer",
            minimum: 0,
            maximum: 100,
        },

        strengths: {
            type: "array",
            minItems: 1,
            maxItems: 3,

            items: {
                type: "string",
            },
        },

        concerns: {
            type: "array",
            maxItems: 3,

            items: {
                type: "string",
            },
        },
    },
} as const;

function clampScore(
    score: number,
): number {
    return Math.max(
        0,
        Math.min(
            100,
            score,
        ),
    );
}

export function buildTopicEvaluation(
    draft:
    TopicEvaluationDraft,

    config:
    TopicScoringConfig,
): TopicEvaluation {
    let weightedScore =
        0;

    for (
        const [
            key,
            weight,
        ] of Object.entries(
        config.weights,
    )
        ) {
        const dimensionKey =
            key as keyof typeof draft.dimensions;

        weightedScore +=
            draft.dimensions[
                dimensionKey
                ] *
            weight /
            100;
    }

    const weightedScoreBeforePenalties =
        Math.round(
            weightedScore,
        );

    const penaltyTotal =
        draft.penalties.reduce(
            (
                total,
                penalty,
            ) =>
                total +
                config.penalties[
                    penalty.code
                    ],
            0,
        );

    const score =
        clampScore(
            weightedScoreBeforePenalties +
            penaltyTotal,
        );

    const editorialPassed =
        Object.values(
            draft.editorialChecks,
        ).every(
            (value) =>
                value,
        );

    const approved =
        editorialPassed &&
        score >=
        config.approvalThreshold;

    const reasons =
        editorialPassed
            ? [
                ...draft.strengths,
                ...draft.concerns.map(
                    (concern) =>
                        `Concern: ${concern}`,
                ),
            ].slice(
                0,
                3,
            )
            : [
                "Fails the mandatory Oddly Technical editorial test.",
                ...draft.concerns,
            ].slice(
                0,
                3,
            );

    return TopicEvaluationSchema.parse({
        ...draft,

        strategyVersion:
        config.strategyVersion,

        weightedScoreBeforePenalties,

        penaltyTotal,

        score,

        editorialPassed,

        approvalThreshold:
        config.approvalThreshold,

        approved,

        reasons,
    });
}
