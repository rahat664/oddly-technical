import {
    randomUUID,
} from "node:crypto";

import type Database from "better-sqlite3";

import {
    registerTopicCandidate,
} from "./register-topic-candidate.js";

import {
    evaluateTopicCandidate,
    type TopicCandidateEvaluationResult,
} from "./evaluate-topic-candidate.js";

import {
    loadTopicScoringConfig,
} from "./topic-strategy.js";

import {
    applyTopicCandidateShortlist,
    listTopicCandidatesByBatch,
    type TopicCandidateRecord,
} from "../db/topic-candidates.js";

import {
    compareTopicCandidates,
    type CompareTopicCandidatesResult,
} from "./compare-topic-candidates.js";

export type TopicCandidateEvaluator =
    (
        db: Database.Database,
        candidateId: string,
    ) => Promise<
        TopicCandidateEvaluationResult
    >;

export interface RunTopicCandidateBatchInput {
    topics:
        string[];

    batchId?:
        string;

    brandId?:
        string;

    comparativeRanking?:
        boolean;

    contentType?:
        "short"
        | "long_form";

    sourceKind?:
        string;
}

export interface RankedTopicCandidate {
    rank:
        number;

    candidate:
        TopicCandidateRecord;
}

export interface TopicCandidateBatchResult {
    batchId:
        string;

    candidates:
        TopicCandidateRecord[];

    shortlisted:
        RankedTopicCandidate[];

    exactDuplicatesRejected:
        number;

    comparativeRankingUsed:
        boolean;

    comparativeRankingConfidence:
        number | null;

    comparativeRankingError:
        string | null;

    evaluatedCount:
        number;

    rejectedCount:
        number;
}

function compareCandidates(
    first:
    TopicCandidateRecord,

    second:
    TopicCandidateRecord,
): number {
    const scoreDifference =
        (second.score ?? -1) -
        (first.score ?? -1);

    if (
        scoreDifference !==
        0
    ) {
        return scoreDifference;
    }

    /*
     * For equal final scores, prefer the
     * qualities most important to the
     * Oddly Technical concept itself.
     */
    for (
        const dimension of [
        "audience_curiosity",
        "originality_opportunity",
        "short_form_potential",
        "brand_fit",
    ] as const
        ) {
        const difference =
            getDimension(
                second,
                dimension,
            ) -
            getDimension(
                first,
                dimension,
            );

        if (
            difference !==
            0
        ) {
            return difference;
        }
    }

    const confidenceDifference =
        (second.confidence ?? -1) -
        (first.confidence ?? -1);

    if (
        confidenceDifference !==
        0
    ) {
        return confidenceDifference;
    }

    return first.id.localeCompare(
        second.id,
    );
}

export type TopicCandidateComparator =
    (
        candidates:
        TopicCandidateRecord[],
    ) => Promise<
        CompareTopicCandidatesResult
    >;

export interface ComparativeBatchRankingResult {
    shortlisted:
        RankedTopicCandidate[];

    comparativeUsed:
        boolean;

    comparison:
        CompareTopicCandidatesResult | null;

    comparisonError:
        string | null;
}

export function rankTopicCandidateBatch(
    db: Database.Database,
    batchId: string,
): RankedTopicCandidate[] {
    const config =
        loadTopicScoringConfig();

    const candidates =
        listTopicCandidatesByBatch(
            db,
            batchId,
        );

    if (
        candidates.length ===
        0
    ) {
        throw new Error(
            `Topic candidate batch not found or empty: ${batchId}`,
        );
    }

    const pending =
        candidates.filter(
            (candidate) =>
                candidate.status ===
                "pending",
        );

    if (
        pending.length >
        0
    ) {
        throw new Error(
            `Cannot rank topic batch while ${pending.length} candidate(s) are still pending`,
        );
    }

    const eligible =
        candidates
            .filter(
                (candidate) =>
                    (
                        candidate.status ===
                        "evaluated" ||
                        candidate.status ===
                        "shortlisted"
                    ) &&
                    candidate.score !==
                    null,
            )
            .sort(
                compareCandidates,
            );

    const chosen =
        eligible.slice(
            0,
            config
                .candidateRanking
                .selectTop,
        );

    applyTopicCandidateShortlist(
        db,
        batchId,
        chosen.map(
            (candidate) =>
                candidate.id,
        ),
    );

    return chosen.map(
        (
            candidate,
            index,
        ) => ({
            rank:
                index + 1,

            candidate,
        }),
    );
}

export async function rankTopicCandidateBatchComparatively(
    db: Database.Database,
    batchId: string,

    compare:
    TopicCandidateComparator =
    compareTopicCandidates,
): Promise<ComparativeBatchRankingResult> {
    const config =
        loadTopicScoringConfig();

    const candidates =
        listTopicCandidatesByBatch(
            db,
            batchId,
        );

    if (
        candidates.length ===
        0
    ) {
        throw new Error(
            `Topic candidate batch not found or empty: ${batchId}`,
        );
    }

    const pending =
        candidates.filter(
            (candidate) =>
                candidate.status ===
                "pending",
        );

    if (
        pending.length >
        0
    ) {
        throw new Error(
            `Cannot rank topic batch while ${pending.length} candidate(s) are still pending`,
        );
    }

    const eligible =
        candidates
            .filter(
                (candidate) =>
                    (
                        candidate.status ===
                        "evaluated" ||
                        candidate.status ===
                        "shortlisted"
                    ) &&
                    candidate.score !==
                    null,
            )
            .sort(
                compareCandidates,
            );

    if (
        eligible.length ===
        0
    ) {
        applyTopicCandidateShortlist(
            db,
            batchId,
            [],
        );

        return {
            shortlisted: [],
            comparativeUsed:
                false,

            comparison:
                null,

            comparisonError:
                null,
        };
    }

    const deterministicChoice =
        eligible.slice(
            0,
            config
                .candidateRanking
                .selectTop,
        );

    if (
        !config
            .comparativeRanking
            .enabled ||
        eligible.length <
        2
    ) {
        applyTopicCandidateShortlist(
            db,
            batchId,
            deterministicChoice.map(
                (candidate) =>
                    candidate.id,
            ),
        );

        return {
            shortlisted:
                deterministicChoice.map(
                    (
                        candidate,
                        index,
                    ) => ({
                        rank:
                            index + 1,

                        candidate,
                    }),
                ),

            comparativeUsed:
                false,

            comparison:
                null,

            comparisonError:
                null,
        };
    }

    const highestScore =
        eligible[0]?.score;

    if (
        highestScore ===
        null ||
        highestScore ===
        undefined
    ) {
        throw new Error(
            "Highest-ranked candidate has no score",
        );
    }

    /*
     * Only candidates close to the best
     * deterministic score may be reordered.
     */
    const comparisonGroup =
        eligible
            .filter(
                (candidate) =>
                    candidate.score !==
                    null &&
                    highestScore -
                    candidate.score <=
                    config
                        .comparativeRanking
                        .scoreBandPoints,
            )
            .slice(
                0,
                config
                    .comparativeRanking
                    .maxCandidatesPerComparison,
            );

    if (
        comparisonGroup.length <
        2
    ) {
        applyTopicCandidateShortlist(
            db,
            batchId,
            deterministicChoice.map(
                (candidate) =>
                    candidate.id,
            ),
        );

        return {
            shortlisted:
                deterministicChoice.map(
                    (
                        candidate,
                        index,
                    ) => ({
                        rank:
                            index + 1,

                        candidate,
                    }),
                ),

            comparativeUsed:
                false,

            comparison:
                null,

            comparisonError:
                null,
        };
    }

    try {
        const comparison =
            await compare(
                comparisonGroup,
            );

        const candidateById =
            new Map(
                comparisonGroup.map(
                    (candidate) => [
                        candidate.id,
                        candidate,
                    ],
                ),
            );

        const comparativeOrder =
            [...comparison.ranking]
                .sort(
                    (
                        first,
                        second,
                    ) =>
                        first.rank -
                        second.rank,
                )
                .map(
                    (item) => {
                        const candidate =
                            candidateById.get(
                                item.candidateId,
                            );

                        if (!candidate) {
                            throw new Error(
                                `Comparative ranking returned unknown candidate: ${item.candidateId}`,
                            );
                        }

                        return candidate;
                    },
                );

        const comparedIds =
            new Set(
                comparativeOrder.map(
                    (candidate) =>
                        candidate.id,
                ),
            );

        /*
         * Candidates outside the comparison band
         * preserve deterministic ordering and
         * remain below the compared top group.
         */
        const finalOrder = [
            ...comparativeOrder,

            ...eligible.filter(
                (candidate) =>
                    !comparedIds.has(
                        candidate.id,
                    ),
            ),
        ];

        const chosen =
            finalOrder.slice(
                0,
                config
                    .candidateRanking
                    .selectTop,
            );

        applyTopicCandidateShortlist(
            db,
            batchId,
            chosen.map(
                (candidate) =>
                    candidate.id,
            ),
        );

        return {
            shortlisted:
                chosen.map(
                    (
                        candidate,
                        index,
                    ) => ({
                        rank:
                            index + 1,

                        candidate,
                    }),
                ),

            comparativeUsed:
                true,

            comparison,

            comparisonError:
                null,
        };
    } catch (
        error: unknown
        ) {
        /*
         * Comparative ranking is secondary.
         * Failure must never destroy a valid
         * deterministic ranking.
         */
        applyTopicCandidateShortlist(
            db,
            batchId,
            deterministicChoice.map(
                (candidate) =>
                    candidate.id,
            ),
        );

        return {
            shortlisted:
                deterministicChoice.map(
                    (
                        candidate,
                        index,
                    ) => ({
                        rank:
                            index + 1,

                        candidate,
                    }),
                ),

            comparativeUsed:
                false,

            comparison:
                null,

            comparisonError:
                error instanceof Error
                    ? error.message
                    : String(
                        error,
                    ),
        };
    }
}

export async function runTopicCandidateBatch(
    db: Database.Database,
    input:
    RunTopicCandidateBatchInput,

    evaluateCandidate:
    TopicCandidateEvaluator =
    evaluateTopicCandidate,
): Promise<TopicCandidateBatchResult> {
    if (
        input.topics.length ===
        0
    ) {
        throw new Error(
            "Topic candidate batch requires at least one topic",
        );
    }

    const batchId =
        input.batchId ??
        randomUUID();

    const brandId =
        input.brandId ??
        "oddly-technical";

    const contentType =
        input.contentType ??
        "short";

    /*
     * Registration is intentionally sequential.
     *
     * A later candidate in the same batch can
     * therefore detect an earlier duplicate.
     */
    for (
        const topic of
        input.topics
        ) {
        registerTopicCandidate(
            db,
            {
                topic,

                batchId,

                brandId,

                contentType,

                sourceKind:
                    input.sourceKind ??
                    "manual_batch",
            },
        );
    }

    let candidates =
        listTopicCandidatesByBatch(
            db,
            batchId,
        );

    /*
     * One local LLM slot is currently configured,
     * so evaluation is deliberately sequential.
     */
    for (
        const candidate of
        candidates
        ) {
        if (
            candidate.status !==
            "pending"
        ) {
            continue;
        }

        await evaluateCandidate(
            db,
            candidate.id,
        );
    }

    const ranking =
        input.comparativeRanking
            ? await rankTopicCandidateBatchComparatively(
                db,
                batchId,
            )
            : {
                shortlisted:
                    rankTopicCandidateBatch(
                        db,
                        batchId,
                    ),

                comparativeUsed:
                    false,

                comparison:
                    null,

                comparisonError:
                    null,
            };

    const shortlisted =
        ranking.shortlisted;

    candidates =
        listTopicCandidatesByBatch(
            db,
            batchId,
        );

    return {
        batchId,

        candidates,

        shortlisted,

        exactDuplicatesRejected:
        candidates.filter(
            (candidate) =>
                candidate
                    .duplicateKind ===
                "exact" &&
                candidate.status ===
                "rejected",
        ).length,

        comparativeRankingUsed:
        ranking.comparativeUsed,

        comparativeRankingConfidence:
            ranking.comparison
                ?.confidence ??
            null,

        comparativeRankingError:
        ranking.comparisonError,

        evaluatedCount:
        candidates.filter(
            (candidate) =>
                candidate.evaluatedAt !==
                null,
        ).length,

        rejectedCount:
        candidates.filter(
            (candidate) =>
                candidate.status ===
                "rejected",
        ).length,
    };
}

interface CandidateEvaluationPayload {
    evaluation?: {
        dimensions?: {
            audience_curiosity?: number;
            originality_opportunity?: number;
            short_form_potential?: number;
            brand_fit?: number;
        };
    };
}

function getDimension(
    candidate:
    TopicCandidateRecord,
    dimension:
        | "audience_curiosity"
        | "originality_opportunity"
        | "short_form_potential"
        | "brand_fit",
): number {
    if (
        !candidate.evaluationJson
    ) {
        return -1;
    }

    try {
        const parsed =
            JSON.parse(
                candidate.evaluationJson,
            ) as CandidateEvaluationPayload;

        return (
            parsed
                .evaluation
                ?.dimensions
                ?.[dimension] ??
            -1
        );
    } catch {
        return -1;
    }
}