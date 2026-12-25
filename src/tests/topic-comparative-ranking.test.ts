import test from "node:test";
import assert from "node:assert/strict";

import {
    scoresFitComparativeBand,
    validateComparativeRankingOutput,
} from "../core/compare-topic-candidates.js";

test(
    "close candidate scores fit comparative band",
    () => {
        assert.equal(
            scoresFitComparativeBand(
                [
                    78,
                    78,
                    77,
                    76,
                ],
                3,
            ),
            true,
        );
    },
);

test(
    "distant candidate scores do not fit comparative band",
    () => {
        assert.equal(
            scoresFitComparativeBand(
                [
                    90,
                    76,
                ],
                3,
            ),
            false,
        );
    },
);

test(
    "comparative ranking requires every candidate exactly once",
    () => {
        const result =
            validateComparativeRankingOutput(
                [
                    "candidate-a",
                    "candidate-b",
                    "candidate-c",
                ],
                {
                    ranking: [
                        {
                            candidateId:
                                "candidate-b",

                            reason:
                                "Stronger curiosity and clearer short-form payoff.",
                        },
                        {
                            candidateId:
                                "candidate-a",

                            reason:
                                "Good concept but slightly less distinctive.",
                        },
                        {
                            candidateId:
                                "candidate-c",

                            reason:
                                "Useful topic but comparatively weaker curiosity.",
                        },
                    ],

                    confidence:
                        88,
                },
            );

        assert.equal(
            result
                .ranking
                .length,
            3,
        );
    },
);

test(
    "comparative ranking rejects duplicate candidate IDs",
    () => {
        assert.throws(
            () =>
                validateComparativeRankingOutput(
                    [
                        "candidate-a",
                        "candidate-b",
                    ],
                    {
                        ranking: [
                            {
                                candidateId:
                                    "candidate-a",

                                reason:
                                    "Strong curiosity and clear payoff.",
                            },
                            {
                                candidateId:
                                    "candidate-a",

                                reason:
                                    "Repeated candidate should be rejected.",
                            },
                        ],

                        confidence:
                            90,
                    },
                ),
            /duplicate candidate id|missing candidate id/i,
        );
    },
);