import type Database from "better-sqlite3";

import {
    getTopicCandidateById,
    listRecentCandidateTopics,
    applySemanticTopicHistoryMatch,
    type TopicCandidateRecord,
} from "../db/topic-candidates.js";

import {
    loadTopicScoringConfig,
} from "./topic-strategy.js";

import {
    topicLexicalSimilarity,
} from "./topic-normalization.js";

import {
    compareTopicSemantics,
    type SemanticHistoryComparison,
} from "./topic-semantic-history.js";

export type TopicSemanticComparator =
    (
        currentTopic: string,
        historicalTopic: string,
    ) => Promise<
        SemanticHistoryComparison
    >;

export async function applySemanticTopicHistory(
    db: Database.Database,
    candidateId: string,
    compare:
    TopicSemanticComparator =
    compareTopicSemantics,
): Promise<TopicCandidateRecord> {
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
        return candidate;
    }

    /*
     * Exact and lexical duplicate detection
     * already ran during registration.
     */
    if (
        candidate.duplicateKind !==
        null ||
        candidate.duplicateMethod !==
        null
    ) {
        return candidate;
    }

    const config =
        loadTopicScoringConfig();

    const history =
        listRecentCandidateTopics(
            db,
            {
                currentBatchId: candidate.batchId,
                beforeCandidateId: candidate.id,
                brandId:
                candidate.brandId,

                contentType:
                candidate.contentType,

                recentWindowDays:
                config
                    .deduplication
                    .recentWindowDays,
            },
        )
            .filter(
                (historical) =>
                    historical.id !==
                    candidate.id,
            )
            .map(
                (historical) => ({
                    historical,

                    lexicalSimilarity:
                        topicLexicalSimilarity(
                            candidate.topic,
                            historical.topic,
                        ),
                }),
            )
            .filter(
                (entry) =>
                    entry.lexicalSimilarity >=
                    config
                        .deduplication
                        .semanticPrefilterThreshold,
            )
            .sort(
                (
                    first,
                    second,
                ) =>
                    second
                        .lexicalSimilarity -
                    first
                        .lexicalSimilarity,
            )
            .slice(
                0,
                config
                    .deduplication
                    .semanticMaxComparisons,
            );

    for (
        const entry of
        history
        ) {
        const comparison =
            await compare(
                candidate.topic,
                entry
                    .historical
                    .topic,
            );

        if (
            !comparison.sameCoreTopic
        ) {
            continue;
        }

        if (
            comparison.confidence <
            config
                .deduplication
                .semanticMatchConfidence
        ) {
            continue;
        }

        return applySemanticTopicHistoryMatch(
            db,
            {
                candidateId:
                candidate.id,

                duplicateCandidateId:
                entry
                    .historical
                    .id,

                semanticConfidence:
                comparison
                    .confidence,

                historyPenalty:
                config
                    .penalties
                    .recently_repeated_topic,
            },
        );
    }

    return candidate;
}