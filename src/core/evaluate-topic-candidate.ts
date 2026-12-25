import type Database from "better-sqlite3";

import {
    evaluateTopicConcept,
} from "./evaluate-topic-concept.js";

import {
    type TopicEvaluation,
} from "./topic-evaluation.js";

import {
    loadTopicScoringConfig,
} from "./topic-strategy.js";

import {
    applySemanticTopicHistory,
} from "./apply-semantic-topic-history.js";

import {
    completeTopicCandidateEvaluation,
    getTopicCandidateById,
    type TopicCandidateRecord,
} from "../db/topic-candidates.js";

function clampScore(
    value: number,
): number {
    return Math.max(
        0,
        Math.min(
            100,
            value,
        ),
    );
}

export interface CandidateScoringSummary {
    baseScore:
        number;

    historyPenalty:
        number;

    finalScore:
        number;

    approvalThreshold:
        number;

    shortlistMinimumTopicScore:
        number;

    approved:
        boolean;

    provisionalShortlistEligible:
        boolean;
}

export interface TopicCandidateEvaluationResult {
    candidate:
        TopicCandidateRecord;

    evaluation:
        TopicEvaluation;

    scoring:
        CandidateScoringSummary;

    generationTokensPerSecond:
        number | null;
}

export function finalizeTopicCandidateEvaluation(
    db: Database.Database,
    candidateId: string,
    evaluation:
    TopicEvaluation,
): TopicCandidateEvaluationResult {
    const transaction =
        db.transaction(
            (): TopicCandidateEvaluationResult => {
                const candidate =
                    getTopicCandidateById(
                        db,
                        candidateId,
                    );

                if (!candidate) {
                    throw new Error(
                        `Topic candidate not found: ${candidateId}`,
                    );
                }

                if (
                    candidate.status !==
                    "pending"
                ) {
                    throw new Error(
                        `Topic candidate must be pending before evaluation. Current status: ${candidate.status}`,
                    );
                }

                if (
                    candidate.evaluationJson !==
                    null
                ) {
                    throw new Error(
                        "Topic candidate evaluation is immutable once persisted",
                    );
                }

                if (
                    evaluation.topic.trim() !==
                    candidate.topic.trim()
                ) {
                    throw new Error(
                        "Topic evaluation does not belong to this candidate",
                    );
                }

                const config =
                    loadTopicScoringConfig();

                const finalScore =
                    clampScore(
                        evaluation.score +
                        candidate.historyPenalty,
                    );

                const approved =
                    evaluation.editorialPassed &&
                    finalScore >=
                    evaluation
                        .approvalThreshold;

                /*
                 * This is only the topic-score floor.
                 *
                 * Research quality, factual confidence,
                 * originality and brand-fit gates are
                 * evaluated later.
                 */
                const provisionalShortlistEligible =
                    evaluation.editorialPassed &&
                    finalScore >=
                    config
                        .candidateRanking
                        .minimumTopicScore;

                const scoring:
                    CandidateScoringSummary = {
                    baseScore:
                    evaluation.score,

                    historyPenalty:
                    candidate.historyPenalty,

                    finalScore,

                    approvalThreshold:
                    evaluation
                        .approvalThreshold,

                    shortlistMinimumTopicScore:
                    config
                        .candidateRanking
                        .minimumTopicScore,

                    approved,

                    provisionalShortlistEligible,
                };

                const storedPayload =
                    JSON.stringify({
                        evaluation,

                        candidateScoring:
                        scoring,
                    });

                /*
                 * Below the candidate topic-score floor,
                 * reject now.
                 *
                 * Passing it means only "evaluated".
                 * Actual shortlist selection happens
                 * in the ranking stage.
                 */
                const status =
                    provisionalShortlistEligible
                        ? "evaluated"
                        : "rejected";

                const updatedCandidate =
                    completeTopicCandidateEvaluation(
                        db,
                        {
                            candidateId,

                            status,

                            evaluationJson:
                            storedPayload,

                            score:
                            finalScore,

                            approved,

                            confidence:
                            evaluation
                                .confidence,
                        },
                    );

                return {
                    candidate:
                    updatedCandidate,

                    evaluation,

                    scoring,

                    generationTokensPerSecond:
                        null,
                };
            },
        );

    return transaction();
}

export async function evaluateTopicCandidate(
    db: Database.Database,
    candidateId: string,
): Promise<TopicCandidateEvaluationResult> {
    /*
     * Check before spending LLM time.
     */
    const candidate =
        getTopicCandidateById(
            db,
            candidateId,
        );

    if (!candidate) {
        throw new Error(
            `Topic candidate not found: ${candidateId}`,
        );
    }

    if (
        candidate.status !==
        "pending"
    ) {
        throw new Error(
            `Only pending topic candidates can be evaluated. Current status: ${candidate.status}`,
        );
    }

    const historyCheckedCandidate =
        await applySemanticTopicHistory(
            db,
            candidateId,
        );

    const result =
        await evaluateTopicConcept(
            historyCheckedCandidate.topic,
        );

    const finalized =
        finalizeTopicCandidateEvaluation(
            db,
            candidateId,
            result.evaluation,
        );

    return {
        ...finalized,

        generationTokensPerSecond:
        result
            .generationTokensPerSecond,
    };
}