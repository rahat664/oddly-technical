import {
    randomUUID,
} from "node:crypto";

import type Database from "better-sqlite3";

import {
    generateTopicIdeas,
} from "./generate-topic-ideas.js";

import {
    registerTopicCandidate,
} from "./register-topic-candidate.js";

import {
    evaluateTopicCandidate,
} from "./evaluate-topic-candidate.js";



import {
    rankTopicCandidateBatchComparatively,
    type RankedTopicCandidate,
    type TopicCandidateEvaluator,
    type TopicCandidateComparator,
} from "./topic-candidate-batch.js";

import {
    listRecentCandidateTopics,
    listRecentJobTopics,
    listTopicCandidatesByBatch,
    type TopicCandidateRecord,
} from "../db/topic-candidates.js";

import {
    loadTopicScoringConfig,
} from "./topic-strategy.js";

import type {
    GeneratedTopicIdea,
} from "./topic-generation.js";

import { loadTopicGenerationConfig } from "./topic-generation-config.js";

export interface DailyTopicIntelligenceDependencies {
    generate?: typeof generateTopicIdeas;
    evaluate?: TopicCandidateEvaluator;
    compare?: TopicCandidateComparator;
    /** Caller-owned durable run identity for crash-safe orchestration. */
    batchId?: string;
}

export interface DailyTopicIntelligenceResult {
    generationRounds: number;
    totalAttempted: number;
    historyDuplicatesRejected: number;
    viableCount: number;
    targetCount: number;
    targetReached: boolean;
    batchId:
        string;

    generatedIdeas:
        GeneratedTopicIdea[];

    candidates:
        TopicCandidateRecord[];

    shortlisted:
        RankedTopicCandidate[];

    comparativeRankingUsed:
        boolean;

    comparativeRankingConfidence:
        number | null;

    comparativeRankingError:
        string | null;

    generationTokensPerSecond:
        number | null;
}

export async function runDailyTopicIntelligence(
    db: Database.Database,
    dependencies: DailyTopicIntelligenceDependencies = {},
): Promise<DailyTopicIntelligenceResult> {
    const config =
        loadTopicScoringConfig();

    const generationConfig = loadTopicGenerationConfig();
    const targetCount = generationConfig.candidatesPerDay;
    const generate = dependencies.generate ?? generateTopicIdeas;
    const evaluate = dependencies.evaluate ?? evaluateTopicCandidate;
    const batchId = dependencies.batchId ?? randomUUID();
    const generatedIdeas: GeneratedTopicIdea[] = [];
    let generationRounds = 0;
    let generationTokensPerSecond: number | null = null;
    let candidates: TopicCandidateRecord[] = [];
    let viableCount = 0;

    // One initial round plus a bounded number of refills. Count only persisted,
    // evaluated gate survivors, before shortlist selection changes their status.
    while (viableCount < targetCount &&
        generationRounds <= generationConfig.maxRefillRounds) {
        const historyOptions = {
            brandId: "oddly-technical",
            contentType: "short" as const,
            recentWindowDays: config.deduplication.recentWindowDays,
        };
        const excludedTopics = [...new Set([
            ...listRecentCandidateTopics(db, historyOptions).map((item) => item.topic),
            ...listRecentJobTopics(db, historyOptions).map((item) => item.topic),
            ...generatedIdeas.map((idea) => idea.topic),
        ])];
        const generated = await generate(excludedTopics, targetCount - viableCount);
        generationRounds += 1;
        generationTokensPerSecond = generated.generationTokensPerSecond;
        generatedIdeas.push(...generated.ideas);

        for (const idea of generated.ideas) {
            registerTopicCandidate(db, {
                topic: idea.topic,
                batchId,
                brandId: "oddly-technical",
                contentType: "short",
                sourceKind: "local_llm_ideation",
                sourceRef: JSON.stringify({
                    premise: idea.premise,
                    topicArea: idea.topicArea,
                    editorialFormat: idea.editorialFormat,
                    viewerValue: idea.viewerValue,
                    visualPotential: idea.visualPotential,
                }),
            });
        }

        // The local runtime has one LLM slot. Drain the entire round before
        // counting survivors or ranking; no pending rows may reach ranking.
        for (const candidate of listTopicCandidatesByBatch(db, batchId)) {
            if (candidate.status === "pending") {
                await evaluate(db, candidate.id);
            }
        }
        candidates = listTopicCandidatesByBatch(db, batchId);
        viableCount = candidates.filter((candidate) =>
            candidate.status === "evaluated" && candidate.score !== null,
        ).length;
    }

    const ranking =
        await rankTopicCandidateBatchComparatively(
            db,
            batchId,
            dependencies.compare,
        );

    const shortlisted =
        ranking.shortlisted;

    candidates =
        listTopicCandidatesByBatch(
            db,
            batchId,
        );

    return {
        batchId,

        generatedIdeas,
        generationRounds,
        totalAttempted: generatedIdeas.length,
        historyDuplicatesRejected: candidates.filter((candidate) =>
            candidate.status === "rejected" && candidate.duplicateKind !== null,
        ).length,
        viableCount,
        targetCount,
        targetReached: viableCount >= targetCount,

        candidates,

        shortlisted,

        comparativeRankingUsed:
        ranking.comparativeUsed,

        comparativeRankingConfidence:
            ranking.comparison
                ?.confidence ??
            null,

        comparativeRankingError:
        ranking.comparisonError,

        generationTokensPerSecond,
    };
}
