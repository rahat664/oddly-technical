import test from "node:test";
import assert from "node:assert/strict";

import Database from "better-sqlite3";

import {
    initializeSchema,
} from "../db/schema.js";

import {
    rankTopicCandidateBatchComparatively,
} from "../core/topic-candidate-batch.js";

import {
    runTopicCandidateBatch,
} from "../core/topic-candidate-batch.js";

import {
    finalizeTopicCandidateEvaluation,
} from "../core/evaluate-topic-candidate.js";

import {
    buildTopicEvaluation,
    type TopicEvaluationDraft,
} from "../core/topic-evaluation.js";

import {
    loadTopicScoringConfig,
} from "../core/topic-strategy.js";

import {
    getTopicCandidateById,
} from "../db/topic-candidates.js";

function createDatabase():
    Database.Database {
    const db =
        new Database(
            ":memory:",
        );

    db.pragma(
        "foreign_keys = ON",
    );

    initializeSchema(
        db,
    );

    return db;
}

function createEvaluation(
    topic: string,
    score: number,
) {
    const draft:
        TopicEvaluationDraft = {
        topic,

        angle:
            "Explain the hidden mechanism.",

        curiosityGap:
            "How does this technology actually work?",

        targetViewer:
            "Everyday technology users.",

        whyNow:
            "Evergreen",

        estimatedDurationSeconds:
            35,

        dimensions: {
            audience_curiosity:
            score,

            brand_fit:
            score,

            short_form_potential:
            score,

            originality_opportunity:
            score,

            demand_or_trend:
            score,

            historical_channel_fit:
            score,

            target_market_relevance:
            score,

            evergreen_value:
            score,

            subscriber_conversion_potential:
            score,

            share_potential:
            score,
        },

        editorialChecks: {
            weird_or_interesting:
                true,

            normal_person_cares:
                true,

            clearly_explainable:
                true,

            satisfying_payoff:
                true,

            original_perspective_opportunity:
                true,
        },

        penalties: [],

        confidence:
            85,

        strengths: [
            "Strong concept.",
        ],

        concerns: [],
    };

    return buildTopicEvaluation(
        draft,
        loadTopicScoringConfig(),
    );
}

function createFakeEvaluator(
    scores:
    Record<
        string,
        number
    >,

    calls?: string[],
) {
    return async (
        db: Database.Database,
        candidateId: string,
    ) => {
        calls?.push(
            candidateId,
        );

        const candidate =
            getTopicCandidateById(
                db,
                candidateId,
            );

        if (!candidate) {
            throw new Error(
                "Candidate missing",
            );
        }

        const score =
            scores[
                candidate.topic
                ];

        if (
            score ===
            undefined
        ) {
            throw new Error(
                `Missing fake score for: ${candidate.topic}`,
            );
        }

        return finalizeTopicCandidateEvaluation(
            db,
            candidateId,
            createEvaluation(
                candidate.topic,
                score,
            ),
        );
    };
}

test(
    "batch shortlists top two candidates by final score",
    async () => {
        const db =
            createDatabase();

        try {
            const topics = [
                "Topic Alpha",
                "Topic Beta",
                "Topic Gamma",
            ];

            const result =
                await runTopicCandidateBatch(
                    db,
                    {
                        topics,
                    },
                    createFakeEvaluator({
                        "Topic Alpha":
                            80,

                        "Topic Beta":
                            90,

                        "Topic Gamma":
                            70,
                    }),
                );

            assert.equal(
                result
                    .shortlisted
                    .length,
                2,
            );

            assert.equal(
                result
                    .shortlisted[0]
                    ?.candidate
                    .topic,
                "Topic Beta",
            );

            assert.equal(
                result
                    .shortlisted[1]
                    ?.candidate
                    .topic,
                "Topic Alpha",
            );

            assert.equal(
                result
                    .shortlisted[0]
                    ?.rank,
                1,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "weak batch may shortlist fewer than two candidates",
    async () => {
        const db =
            createDatabase();

        try {
            const result =
                await runTopicCandidateBatch(
                    db,
                    {
                        topics: [
                            "Strong Topic",
                            "Weak Topic One",
                            "Weak Topic Two",
                        ],
                    },

                    createFakeEvaluator({
                        "Strong Topic":
                            90,

                        "Weak Topic One":
                            60,

                        "Weak Topic Two":
                            55,
                    }),
                );

            assert.equal(
                result
                    .shortlisted
                    .length,
                1,
            );

            assert.equal(
                result
                    .shortlisted[0]
                    ?.candidate
                    .topic,
                "Strong Topic",
            );

            assert.equal(
                result.rejectedCount,
                2,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "exact duplicate in same batch is rejected without LLM evaluation",
    async () => {
        const db =
            createDatabase();

        try {
            const calls:
                string[] = [];

            const result =
                await runTopicCandidateBatch(
                    db,
                    {
                        topics: [
                            "Why do QR codes work when damaged?",
                            "WHY DO QR CODES WORK WHEN DAMAGED!!!",
                        ],
                    },

                    createFakeEvaluator(
                        {
                            "Why do QR codes work when damaged?":
                                80,
                        },
                        calls,
                    ),
                );

            assert.equal(
                calls.length,
                1,
            );

            assert.equal(
                result
                    .exactDuplicatesRejected,
                1,
            );

            assert.equal(
                result
                    .candidates
                    .filter(
                        (candidate) =>
                            candidate.status ===
                            "rejected",
                    )
                    .length,
                1,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "near duplicate history penalty affects final ranking",
    async () => {
        const db =
            createDatabase();

        try {
            const first =
                "Why can QR codes still work when part of the code is damaged?";

            const second =
                "How do QR codes keep working even when damaged?";

            const third =
                "Why does your phone battery drain faster in cold weather?";

            const result =
                await runTopicCandidateBatch(
                    db,
                    {
                        topics: [
                            first,
                            second,
                            third,
                        ],
                    },

                    createFakeEvaluator({
                        [first]:
                            70,

                        [second]:
                            95,

                        [third]:
                            80,
                    }),
                );

            const penalized =
                result
                    .candidates
                    .find(
                        (candidate) =>
                            candidate.topic ===
                            second,
                    );

            assert.equal(
                penalized
                    ?.historyPenalty,
                -20,
            );

            assert.equal(
                penalized
                    ?.score,
                75,
            );

            assert.equal(
                result
                    .shortlisted[0]
                    ?.candidate
                    .topic,
                third,
            );

            assert.equal(
                result
                    .shortlisted[1]
                    ?.candidate
                    .topic,
                second,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "comparative ranking can reorder close-scoring candidates",
    async () => {
        const db =
            createDatabase();

        try {
            const batchId =
                "comparative-close";

            const result =
                await runTopicCandidateBatch(
                    db,
                    {
                        batchId,

                        topics: [
                            "Topic Alpha",
                            "Topic Beta",
                            "Topic Gamma",
                        ],
                    },

                    createFakeEvaluator({
                        "Topic Alpha":
                            78,

                        "Topic Beta":
                            78,

                        "Topic Gamma":
                            77,
                    }),
                );

            const ranked =
                await rankTopicCandidateBatchComparatively(
                    db,
                    result.batchId,

                    async (
                        candidates,
                    ) => {
                        const alpha =
                            candidates.find(
                                (candidate) =>
                                    candidate.topic ===
                                    "Topic Alpha",
                            );

                        const beta =
                            candidates.find(
                                (candidate) =>
                                    candidate.topic ===
                                    "Topic Beta",
                            );

                        const gamma =
                            candidates.find(
                                (candidate) =>
                                    candidate.topic ===
                                    "Topic Gamma",
                            );

                        if (
                            !alpha ||
                            !beta ||
                            !gamma
                        ) {
                            throw new Error(
                                "Expected comparative test candidates are missing",
                            );
                        }

                        return {
                            ranking: [
                                {
                                    candidateId:
                                    beta.id,

                                    rank:
                                        1,

                                    reason:
                                        "Beta has the strongest comparative curiosity and payoff.",
                                },
                                {
                                    candidateId:
                                    gamma.id,

                                    rank:
                                        2,

                                    reason:
                                        "Gamma has stronger originality than Alpha.",
                                },
                                {
                                    candidateId:
                                    alpha.id,

                                    rank:
                                        3,

                                    reason:
                                        "Alpha is solid but comparatively less distinctive.",
                                },
                            ],

                            confidence:
                                90,

                            generationTokensPerSecond:
                                null,
                        };
                    },
                );

            assert.equal(
                ranked.comparativeUsed,
                true,
            );

            assert.equal(
                ranked
                    .shortlisted[0]
                    ?.candidate
                    .topic,
                "Topic Beta",
            );

            assert.equal(
                ranked
                    .shortlisted[1]
                    ?.candidate
                    .topic,
                "Topic Gamma",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "comparative ranking does not run when candidates exceed score band",
    async () => {
        const db =
            createDatabase();

        try {
            const result =
                await runTopicCandidateBatch(
                    db,
                    {
                        batchId:
                            "comparative-far",

                        topics: [
                            "Strong Topic",
                            "Weak Topic",
                        ],
                    },

                    createFakeEvaluator({
                        "Strong Topic":
                            90,

                        "Weak Topic":
                            70,
                    }),
                );

            let calls =
                0;

            const ranked =
                await rankTopicCandidateBatchComparatively(
                    db,
                    result.batchId,

                    async () => {
                        calls +=
                            1;

                        throw new Error(
                            "Comparator should not run",
                        );
                    },
                );

            assert.equal(
                calls,
                0,
            );

            assert.equal(
                ranked.comparativeUsed,
                false,
            );

            assert.equal(
                ranked
                    .shortlisted[0]
                    ?.candidate
                    .topic,
                "Strong Topic",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "comparative ranking failure falls back to deterministic ranking",
    async () => {
        const db =
            createDatabase();

        try {
            const result =
                await runTopicCandidateBatch(
                    db,
                    {
                        batchId:
                            "comparative-fallback",

                        topics: [
                            "Topic One",
                            "Topic Two",
                            "Topic Three",
                        ],
                    },

                    createFakeEvaluator({
                        "Topic One":
                            80,

                        "Topic Two":
                            79,

                        "Topic Three":
                            78,
                    }),
                );

            const ranked =
                await rankTopicCandidateBatchComparatively(
                    db,
                    result.batchId,

                    async () => {
                        throw new Error(
                            "Simulated comparator failure",
                        );
                    },
                );

            assert.equal(
                ranked.comparativeUsed,
                false,
            );

            assert.match(
                ranked
                    .comparisonError ??
                "",
                /simulated comparator failure/i,
            );

            assert.equal(
                ranked
                    .shortlisted[0]
                    ?.candidate
                    .topic,
                "Topic One",
            );

            assert.equal(
                ranked
                    .shortlisted[1]
                    ?.candidate
                    .topic,
                "Topic Two",
            );
        } finally {
            db.close();
        }
    },
);