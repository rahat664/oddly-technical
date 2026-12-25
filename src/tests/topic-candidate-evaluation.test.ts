import test from "node:test";
import assert from "node:assert/strict";

import Database from "better-sqlite3";

import {
    initializeSchema,
} from "../db/schema.js";

import {
    registerTopicCandidate,
} from "../core/register-topic-candidate.js";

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
    dimensionScore = 80,
) {
    const draft:
        TopicEvaluationDraft = {
        topic,

        angle:
            "Explain the hidden mechanism behind the technology.",

        curiosityGap:
            "How can something that looks broken still work?",

        targetViewer:
            "Everyday technology users.",

        whyNow:
            "Evergreen",

        estimatedDurationSeconds:
            35,

        dimensions: {
            audience_curiosity:
            dimensionScore,

            brand_fit:
            dimensionScore,

            short_form_potential:
            dimensionScore,

            originality_opportunity:
            dimensionScore,

            demand_or_trend:
            dimensionScore,

            historical_channel_fit:
            dimensionScore,

            target_market_relevance:
            dimensionScore,

            evergreen_value:
            dimensionScore,

            subscriber_conversion_potential:
            dimensionScore,

            share_potential:
            dimensionScore,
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

test(
    "candidate evaluation persists final score",
    () => {
        const db =
            createDatabase();

        try {
            const registered =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "Why do QR codes survive damage?",
                    },
                );

            const evaluation =
                createEvaluation(
                    registered
                        .candidate
                        .topic,
                    80,
                );

            const result =
                finalizeTopicCandidateEvaluation(
                    db,
                    registered
                        .candidate
                        .id,
                    evaluation,
                );

            assert.equal(
                result.scoring.baseScore,
                80,
            );

            assert.equal(
                result.scoring.historyPenalty,
                0,
            );

            assert.equal(
                result.scoring.finalScore,
                80,
            );

            assert.equal(
                result.candidate.score,
                80,
            );

            assert.equal(
                result.candidate.status,
                "evaluated",
            );

            assert.equal(
                result.candidate.approved,
                true,
            );

            assert.ok(
                result
                    .candidate
                    .evaluationJson,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "history penalty is applied exactly once to candidate score",
    () => {
        const db =
            createDatabase();

        try {
            registerTopicCandidate(
                db,
                {
                    topic:
                        "Why can QR codes still work when part of the code is damaged?",
                },
            );

            db.prepare("UPDATE topic_candidates SET status = 'shortlisted'").run();

            const second =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "How do QR codes keep working even when damaged?",
                    },
                );

            assert.equal(
                second
                    .candidate
                    .historyPenalty,
                -20,
            );

            const evaluation =
                createEvaluation(
                    second
                        .candidate
                        .topic,
                    80,
                );

            const result =
                finalizeTopicCandidateEvaluation(
                    db,
                    second
                        .candidate
                        .id,
                    evaluation,
                );

            assert.equal(
                result
                    .evaluation
                    .score,
                80,
            );

            assert.equal(
                result
                    .scoring
                    .historyPenalty,
                -20,
            );

            assert.equal(
                result
                    .scoring
                    .finalScore,
                60,
            );

            assert.equal(
                result.candidate.score,
                60,
            );

            assert.equal(
                result.candidate.status,
                "rejected",
            );

            assert.equal(
                result.candidate.approved,
                false,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "candidate between shortlist floor and approval threshold remains evaluated",
    () => {
        const db =
            createDatabase();

        try {
            const registered =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "Why does airplane mode not always disable Bluetooth?",
                    },
                );

            const evaluation =
                createEvaluation(
                    registered
                        .candidate
                        .topic,
                    67,
                );

            const result =
                finalizeTopicCandidateEvaluation(
                    db,
                    registered
                        .candidate
                        .id,
                    evaluation,
                );

            assert.equal(
                result.scoring.finalScore,
                67,
            );

            assert.equal(
                result
                    .scoring
                    .provisionalShortlistEligible,
                true,
            );

            assert.equal(
                result.scoring.approved,
                false,
            );

            assert.equal(
                result.candidate.status,
                "evaluated",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "candidate evaluation cannot be overwritten",
    () => {
        const db =
            createDatabase();

        try {
            const registered =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "Why does your phone know which way is up?",
                    },
                );

            const evaluation =
                createEvaluation(
                    registered
                        .candidate
                        .topic,
                );

            finalizeTopicCandidateEvaluation(
                db,
                registered
                    .candidate
                    .id,
                evaluation,
            );

            assert.throws(
                () =>
                    finalizeTopicCandidateEvaluation(
                        db,
                        registered
                            .candidate
                            .id,
                        evaluation,
                    ),
                /must be pending/i,
            );
        } finally {
            db.close();
        }
    },
);

