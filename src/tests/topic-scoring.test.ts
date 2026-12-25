import test from "node:test";
import assert from "node:assert/strict";

import {
    buildTopicEvaluation,
    type TopicEvaluationDraft,
} from "../core/topic-evaluation.js";

import {
    loadTopicScoringConfig,
} from "../core/topic-strategy.js";

function createDraft():
    TopicEvaluationDraft {
    return {
        topic:
            "Why QR codes still work when damaged",

        angle:
            "Explain error correction through a damaged QR code.",

        curiosityGap:
            "The code looks broken but can still scan.",

        targetViewer:
            "Everyday technology users.",

        whyNow:
            "Evergreen.",

        estimatedDurationSeconds:
            35,

        dimensions: {
            audience_curiosity:
                80,

            brand_fit:
                80,

            short_form_potential:
                80,

            originality_opportunity:
                80,

            demand_or_trend:
                80,

            historical_channel_fit:
                80,

            target_market_relevance:
                80,

            evergreen_value:
                80,

            subscriber_conversion_potential:
                80,

            share_potential:
                80,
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
            80,

        strengths: [
            "Clear curiosity gap.",
        ],

        concerns: [],
    };
}

test(
    "topic weights total 100",
    () => {
        const config =
            loadTopicScoringConfig();

        const total =
            Object.values(
                config.weights,
            ).reduce(
                (
                    sum,
                    value,
                ) =>
                    sum +
                    value,
                0,
            );

        assert.equal(
            total,
            100,
        );
    },
);

test(
    "weighted topic score is calculated by application code",
    () => {
        const config =
            loadTopicScoringConfig();

        const result =
            buildTopicEvaluation(
                createDraft(),
                config,
            );

        assert.equal(
            result
                .weightedScoreBeforePenalties,
            80,
        );

        assert.equal(
            result.score,
            80,
        );

        assert.equal(
            result.approved,
            true,
        );
    },
);

test(
    "configured penalty reduces final topic score",
    () => {
        const config =
            loadTopicScoringConfig();

        const draft =
            createDraft();

        draft.penalties = [
            {
                code:
                    "weak_payoff",

                reason:
                    "The explanation lacks a strong ending.",
            },
        ];

        const result =
            buildTopicEvaluation(
                draft,
                config,
            );

        assert.equal(
            result.penaltyTotal,
            -20,
        );

        assert.equal(
            result.score,
            60,
        );

        assert.equal(
            result.approved,
            false,
        );
    },
);

test(
    "constitutional editorial failure blocks approval regardless of score",
    () => {
        const config =
            loadTopicScoringConfig();

        const draft =
            createDraft();

        draft.editorialChecks
            .satisfying_payoff =
            false;

        const result =
            buildTopicEvaluation(
                draft,
                config,
            );

        assert.equal(
            result.score,
            80,
        );

        assert.equal(
            result.editorialPassed,
            false,
        );

        assert.equal(
            result.approved,
            false,
        );
    },
);

test(
    "comparative ranking configuration loads safely",
    () => {
        const config =
            loadTopicScoringConfig();

        assert.equal(
            config
                .comparativeRanking
                .enabled,
            true,
        );

        assert.equal(
            config
                .comparativeRanking
                .scoreBandPoints,
            3,
        );

        assert.equal(
            config
                .comparativeRanking
                .maxCandidatesPerComparison,
            5,
        );
    },
);