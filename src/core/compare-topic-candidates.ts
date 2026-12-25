import { z } from "zod";

import {
    requestStructuredJson,
} from "../providers/llm/client.js";

import {
    loadTopicScoringConfig,
} from "./topic-strategy.js";

import type {
    TopicCandidateRecord,
} from "../db/topic-candidates.js";

const StoredEvaluationSchema =
    z
        .object({
            evaluation:
                z
                    .object({
                        topic:
                            z.string(),

                        angle:
                            z.string(),

                        curiosityGap:
                            z.string(),

                        estimatedDurationSeconds:
                            z.number(),

                        confidence:
                            z.number(),

                        dimensions:
                            z
                                .object({
                                    audience_curiosity:
                                        z.number(),

                                    brand_fit:
                                        z.number(),

                                    short_form_potential:
                                        z.number(),

                                    originality_opportunity:
                                        z.number(),

                                    subscriber_conversion_potential:
                                        z.number(),

                                    share_potential:
                                        z.number(),
                                })
                                .passthrough(),

                        strengths:
                            z.array(
                                z.string(),
                            ),

                        concerns:
                            z.array(
                                z.string(),
                            ),
                    })
                    .passthrough(),

            candidateScoring:
                z
                    .object({
                        finalScore:
                            z.number(),
                    })
                    .passthrough(),
        })
        .passthrough();

interface ComparisonEvidence {
    candidateId:
        string;

    topic:
        string;

    finalScore:
        number;

    angle:
        string;

    curiosityGap:
        string;

    estimatedDurationSeconds:
        number;

    evaluationConfidence:
        number;

    dimensions: {
        audienceCuriosity:
            number;

        brandFit:
            number;

        shortFormPotential:
            number;

        originalityOpportunity:
            number;

        subscriberConversionPotential:
            number;

        sharePotential:
            number;
    };

    strengths:
        string[];

    concerns:
        string[];
}

export interface ComparativeRankedTopic {
    candidateId:
        string;

    rank:
        number;

    reason:
        string;
}

export interface CompareTopicCandidatesResult {
    ranking:
        ComparativeRankedTopic[];

    confidence:
        number;

    generationTokensPerSecond:
        number | null;
}

export function scoresFitComparativeBand(
    scores: number[],
    scoreBandPoints: number,
): boolean {
    if (
        scores.length < 2
    ) {
        return false;
    }

    const highest =
        Math.max(
            ...scores,
        );

    const lowest =
        Math.min(
            ...scores,
        );

    return (
            highest -
            lowest
        ) <=
        scoreBandPoints;
}

function createRankingSchema(
    candidateIds:
    string[],
) {
    return z
        .object({
            ranking:
                z
                    .array(
                        z
                            .object({
                                candidateId:
                                    z.string(),

                                reason:
                                    z
                                        .string()
                                        .min(10)
                                        .max(400),
                            })
                            .strict(),
                    )
                    .length(
                        candidateIds.length,
                    ),

            confidence:
                z
                    .number()
                    .int()
                    .min(0)
                    .max(100),
        })
        .strict()
        .superRefine(
            (
                value,
                ctx,
            ) => {
                const expected =
                    new Set(
                        candidateIds,
                    );

                const seen =
                    new Set<string>();

                value.ranking.forEach(
                    (
                        item,
                        index,
                    ) => {
                        if (
                            !expected.has(
                                item.candidateId,
                            )
                        ) {
                            ctx.addIssue({
                                code:
                                z
                                    .ZodIssueCode
                                    .custom,

                                path: [
                                    "ranking",
                                    index,
                                    "candidateId",
                                ],

                                message:
                                    `Unknown candidate ID: ${item.candidateId}`,
                            });
                        }

                        if (
                            seen.has(
                                item.candidateId,
                            )
                        ) {
                            ctx.addIssue({
                                code:
                                z
                                    .ZodIssueCode
                                    .custom,

                                path: [
                                    "ranking",
                                    index,
                                    "candidateId",
                                ],

                                message:
                                    `Duplicate candidate ID: ${item.candidateId}`,
                            });
                        }

                        seen.add(
                            item.candidateId,
                        );
                    },
                );

                for (
                    const candidateId of
                    expected
                    ) {
                    if (
                        !seen.has(
                            candidateId,
                        )
                    ) {
                        ctx.addIssue({
                            code:
                            z
                                .ZodIssueCode
                                .custom,

                            path: [
                                "ranking",
                            ],

                            message:
                                `Missing candidate ID: ${candidateId}`,
                        });
                    }
                }
            },
        );
}

function createRankingJsonSchema(
    candidateIds:
    string[],
) {
    return {
        type:
            "object",

        additionalProperties:
            false,

        required: [
            "ranking",
            "confidence",
        ],

        properties: {
            ranking: {
                type:
                    "array",

                minItems:
                candidateIds.length,

                maxItems:
                candidateIds.length,

                items: {
                    type:
                        "object",

                    additionalProperties:
                        false,

                    required: [
                        "candidateId",
                        "reason",
                    ],

                    properties: {
                        candidateId: {
                            type:
                                "string",

                            enum:
                            candidateIds,
                        },

                        reason: {
                            type:
                                "string",
                        },
                    },
                },
            },

            confidence: {
                type:
                    "integer",

                minimum:
                    0,

                maximum:
                    100,
            },
        },
    } as const;
}

export function validateComparativeRankingOutput(
    candidateIds:
    string[],
    input:
    unknown,
) {
    return createRankingSchema(
        candidateIds,
    ).parse(
        input,
    );
}

function buildEvidence(
    candidate:
    TopicCandidateRecord,
): ComparisonEvidence {
    if (
        candidate.score ===
        null
    ) {
        throw new Error(
            `Candidate has no final score: ${candidate.id}`,
        );
    }

    if (
        !candidate.evaluationJson
    ) {
        throw new Error(
            `Candidate has no persisted evaluation: ${candidate.id}`,
        );
    }

    const stored =
        StoredEvaluationSchema.parse(
            JSON.parse(
                candidate.evaluationJson,
            ),
        );

    return {
        candidateId:
        candidate.id,

        topic:
        candidate.topic,

        finalScore:
        candidate.score,

        angle:
        stored
            .evaluation
            .angle,

        curiosityGap:
        stored
            .evaluation
            .curiosityGap,

        estimatedDurationSeconds:
        stored
            .evaluation
            .estimatedDurationSeconds,

        evaluationConfidence:
        stored
            .evaluation
            .confidence,

        dimensions: {
            audienceCuriosity:
            stored
                .evaluation
                .dimensions
                .audience_curiosity,

            brandFit:
            stored
                .evaluation
                .dimensions
                .brand_fit,

            shortFormPotential:
            stored
                .evaluation
                .dimensions
                .short_form_potential,

            originalityOpportunity:
            stored
                .evaluation
                .dimensions
                .originality_opportunity,

            subscriberConversionPotential:
            stored
                .evaluation
                .dimensions
                .subscriber_conversion_potential,

            sharePotential:
            stored
                .evaluation
                .dimensions
                .share_potential,
        },

        strengths:
        stored
            .evaluation
            .strengths,

        concerns:
        stored
            .evaluation
            .concerns,
    };
}

export async function compareTopicCandidates(
    candidates:
    TopicCandidateRecord[],
): Promise<CompareTopicCandidatesResult> {
    const config =
        loadTopicScoringConfig();

    if (
        !config
            .comparativeRanking
            .enabled
    ) {
        throw new Error(
            "Comparative topic ranking is disabled",
        );
    }

    if (
        candidates.length < 2
    ) {
        throw new Error(
            "Comparative ranking requires at least 2 candidates",
        );
    }

    if (
        candidates.length >
        config
            .comparativeRanking
            .maxCandidatesPerComparison
    ) {
        throw new Error(
            `Comparative ranking supports at most ${config.comparativeRanking.maxCandidatesPerComparison} candidates`,
        );
    }

    const candidateIds =
        candidates.map(
            (candidate) =>
                candidate.id,
        );

    if (
        new Set(
            candidateIds,
        ).size !==
        candidateIds.length
    ) {
        throw new Error(
            "Comparative ranking candidate IDs must be unique",
        );
    }

    for (
        const candidate of
        candidates
        ) {
        if (
            candidate.status !==
            "evaluated" &&
            candidate.status !==
            "shortlisted"
        ) {
            throw new Error(
                `Candidate cannot enter comparative ranking from status ${candidate.status}: ${candidate.id}`,
            );
        }
    }

    const scores =
        candidates.map(
            (candidate) => {
                if (
                    candidate.score ===
                    null
                ) {
                    throw new Error(
                        `Candidate has no score: ${candidate.id}`,
                    );
                }

                return candidate.score;
            },
        );

    if (
        !scoresFitComparativeBand(
            scores,
            config
                .comparativeRanking
                .scoreBandPoints,
        )
    ) {
        throw new Error(
            `Candidates exceed comparative score band of ${config.comparativeRanking.scoreBandPoints} points`,
        );
    }

    const evidence =
        candidates.map(
            buildEvidence,
        );

    const responseSchema =
        createRankingSchema(
            candidateIds,
        );

    const response =
        await requestStructuredJson(
            {
                system: `
You comparatively rank close-scoring Oddly Technical topic candidates.

The deterministic scoring system has already evaluated these candidates.
Their scores are close enough that a direct comparative editorial judgment is useful.

Use ONLY the supplied candidate evidence.

Do not:
- research anything
- invent facts
- infer current trends or popularity
- assume audience-performance history
- reward a topic merely because its wording sounds more dramatic
- change the candidate topics
- introduce new evidence

Compare the candidates primarily on:

1. audience curiosity
2. originality and distinctiveness
3. short-form explanation potential
4. strength of the curiosity gap
5. satisfying payoff potential
6. Oddly Technical brand fit
7. subscriber-conversion potential
8. share potential
9. clarity and specificity of the concept
10. concerns already identified in the evaluation

The existing deterministic scores remain authoritative quality evidence.

Because these candidates are already inside a narrow score band, identify which concept is strongest RELATIVE to the others.

Rank every supplied candidate exactly once from strongest to weakest.

For each candidate, give a concise reason based only on the supplied evaluation evidence.

confidence means your confidence in the relative ordering itself.

Return only the required JSON.
                `.trim(),

                user:
                    JSON.stringify(
                        {
                            candidates:
                            evidence,
                        },
                        null,
                        2,
                    ),

                schema:
                    createRankingJsonSchema(
                        candidateIds,
                    ),

                maxTokens:
                    700,

                timeoutClass:
                    "normal",
            },

            responseSchema,
        );

    return {
        ranking:
            response
                .data
                .ranking
                .map(
                    (
                        item,
                        index,
                    ) => ({
                        candidateId:
                        item
                            .candidateId,

                        rank:
                            index + 1,

                        reason:
                        item.reason,
                    }),
                ),

        confidence:
        response
            .data
            .confidence,

        generationTokensPerSecond:
            response
                .timings
                ?.generationTokensPerSecond ??
            null,
    };
}