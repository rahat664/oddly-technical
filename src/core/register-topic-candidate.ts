import {
    randomUUID,
} from "node:crypto";

import type Database from "better-sqlite3";

import {
    normalizeTopic,
    topicLexicalSimilarity,
} from "./topic-normalization.js";

import {
    loadTopicScoringConfig,
} from "./topic-strategy.js";

import {
    insertTopicCandidate,
    listRecentCandidateTopics,
    listRecentJobTopics,
    type TopicCandidateRecord,
} from "../db/topic-candidates.js";

export interface RegisterTopicCandidateInput {
    topic: string;

    batchId?:
        string | null;

    brandId?:
        string;

    contentType?:
        "short"
        | "long_form";

    sourceKind?:
        string;

    sourceRef?:
        string | null;
}

export interface TopicHistoryMatch {
    source:
        "candidate"
        | "job";

    id:
        string;

    topic:
        string;

    kind:
        "exact"
        | "near";

    similarity:
        number;
}

export interface RegisterTopicCandidateResult {
    candidate:
        TopicCandidateRecord;

    historyMatch:
        TopicHistoryMatch | null;
}

export function registerTopicCandidate(
    db: Database.Database,
    input:
    RegisterTopicCandidateInput,
): RegisterTopicCandidateResult {
    const topic =
        input.topic.trim();

    if (
        topic.length < 3
    ) {
        throw new Error(
            "Topic candidate must contain at least 3 characters",
        );
    }

    const brandId =
        input.brandId ??
        "oddly-technical";

    const contentType =
        input.contentType ??
        "short";

    const scoring =
        loadTopicScoringConfig();

    const normalizedTopic =
        normalizeTopic(
            topic,
        );

    const recentCandidates =
        listRecentCandidateTopics(
            db,
            {
                currentBatchId: input.batchId ?? null,
                brandId,
                contentType,

                recentWindowDays:
                scoring
                    .deduplication
                    .recentWindowDays,
            },
        );

    const recentJobs =
        listRecentJobTopics(
            db,
            {
                brandId,
                contentType,

                recentWindowDays:
                scoring
                    .deduplication
                    .recentWindowDays,
            },
        );

    let historyMatch:
        TopicHistoryMatch | null =
        null;

    /*
     * Exact candidate match first.
     * This gives us a persistent candidate ID
     * when one exists.
     */
    const exactCandidate =
        recentCandidates.find(
            (candidate) =>
                candidate
                    .normalizedTopic ===
                normalizedTopic,
        );

    if (exactCandidate) {
        historyMatch = {
            source:
                "candidate",

            id:
            exactCandidate.id,

            topic:
            exactCandidate.topic,

            kind:
                "exact",

            similarity:
                1,
        };
    }

    if (!historyMatch) {
        const exactJob =
            recentJobs.find(
                (job) =>
                    normalizeTopic(
                        job.topic,
                    ) ===
                    normalizedTopic,
            );

        if (exactJob) {
            historyMatch = {
                source:
                    "job",

                id:
                exactJob.id,

                topic:
                exactJob.topic,

                kind:
                    "exact",

                similarity:
                    1,
            };
        }
    }

    /*
     * If there is no exact match, find the
     * strongest recent lexical similarity.
     */
    if (!historyMatch) {
        let best:
            TopicHistoryMatch | null =
            null;

        for (
            const candidate of
            recentCandidates
            ) {
            const similarity =
                topicLexicalSimilarity(
                    topic,
                    candidate.topic,
                );

            if (
                similarity <
                scoring
                    .deduplication
                    .nearDuplicateThreshold
            ) {
                continue;
            }

            if (
                !best ||
                similarity >
                best.similarity
            ) {
                best = {
                    source:
                        "candidate",

                    id:
                    candidate.id,

                    topic:
                    candidate.topic,

                    kind:
                        "near",

                    similarity,
                };
            }
        }

        for (
            const job of
            recentJobs
            ) {
            const similarity =
                topicLexicalSimilarity(
                    topic,
                    job.topic,
                );

            if (
                similarity <
                scoring
                    .deduplication
                    .nearDuplicateThreshold
            ) {
                continue;
            }

            if (
                !best ||
                similarity >
                best.similarity
            ) {
                best = {
                    source:
                        "job",

                    id:
                    job.id,

                    topic:
                    job.topic,

                    kind:
                        "near",

                    similarity,
                };
            }
        }

        historyMatch =
            best;
    }

    const historyPenalty =
        historyMatch
            ? scoring
                .penalties
                .recently_repeated_topic
            : 0;

    /*
     * Exact duplicates are not worth spending
     * another LLM evaluation on.
     *
     * Near duplicates stay pending but carry
     * the deterministic history penalty.
     */
    const status =
        historyMatch?.kind ===
        "exact"
            ? "rejected"
            : "pending";

    const id =
        randomUUID();

    const candidate =
        insertTopicCandidate(
            db,
            {
                id,

                batchId:
                    input.batchId ??
                    null,

                brandId,

                contentType,

                sourceKind:
                    input.sourceKind ??
                    "manual",

                sourceRef:
                    input.sourceRef ??
                    null,

                topic,

                normalizedTopic,

                status,

                duplicateKind:
                    historyMatch?.kind ??
                    null,

                duplicateMethod:
                    historyMatch?.kind ===
                    "exact"
                        ? "normalization"
                        : historyMatch?.kind ===
                        "near"
                            ? "lexical"
                            : null,

                duplicateCandidateId:
                    historyMatch?.source ===
                    "candidate"
                        ? historyMatch.id
                        : null,

                duplicateSimilarity:
                    historyMatch
                        ?.similarity ??
                    null,

                historyPenalty,
            },
        );

    return {
        candidate,
        historyMatch,
    };
}