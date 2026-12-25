import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { runDailyTopicIntelligence } from "../core/daily-topic-intelligence.js";
import { registerTopicCandidate } from "../core/register-topic-candidate.js";
import { finalizeTopicCandidateEvaluation } from "../core/evaluate-topic-candidate.js";
import { buildTopicEvaluation, type TopicEvaluationDraft } from "../core/topic-evaluation.js";
import { loadTopicScoringConfig } from "../core/topic-strategy.js";
import { loadTopicGenerationConfig } from "../core/topic-generation-config.js";
import { getTopicCandidateById } from "../db/topic-candidates.js";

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


const topics = [
    "How does DNS resolve domain names?",
    "What makes lithium ion batteries degrade?",
    "How do capacitive touchscreens detect fingers?",
    "Why did mechanical hard drives make clicking noises?",
    "How does Bluetooth pair wireless headphones?",
    "What happens inside an inkjet printer nozzle?",
    "How do satellites measure ocean elevation?",
];

for (const scenario of ["duplicate", "partial", "exhaustion", "first round"] as const) {
    test(`daily replenishment: ${scenario}`, async () => {
        const db = new Database(":memory:");
        initializeSchema(db);
        const config = loadTopicGenerationConfig();
        const requests: number[] = [];
        const exclusions: string[][] = [];
        const evaluated: string[] = [];
        let comparisonCalls = 0;
        try {
            const history = Array.from({ length: 41 }, (_, index) => `Archived mechanism ${index}`);
            for (const topic of history) {
                registerTopicCandidate(db, { topic });
            }
            const jobTopic = "How do submarine cables cross the ocean?";
            db.prepare(`INSERT INTO jobs (id, brand_id, content_type, topic, status)
                VALUES ('history-job', 'oddly-technical', 'short', ?, 'created')`).run(jobTopic);
            if (scenario === "duplicate" || scenario === "partial") {
                registerTopicCandidate(db, { topic: topics[0]! });
            }
            db.prepare("UPDATE topic_candidates SET status = 'shortlisted'").run();
            const auditTopic = "How do obsolete test widgets rotate?";
            const audit = registerTopicCandidate(db, { topic: auditTopic, batchId: "prior-test-run" });
            db.prepare("UPDATE topic_candidates SET status = 'rejected' WHERE id = ?").run(audit.candidate.id);
            const result = await runDailyTopicIntelligence(db, {
                generate: async (excluded, count) => {
                    assert.ok(count);
                    assert.ok(!excluded?.includes(auditTopic));
                    for (const topic of [...history, jobTopic]) {
                        assert.ok(excluded?.includes(topic), `Missing exclusion: ${topic}`);
                    }
                    requests.push(count);
                    exclusions.push([...excluded ?? []]);
                    const selected = scenario === "exhaustion"
                        ? Array.from({ length: count }, () => topics[0]!)
                        : requests.length === 1 ? topics.slice(0, 5) : topics.slice(5, 5 + count);
                    return {
                        ideas: selected.map((topic) => ({
                            topic,
                            premise: "Investigate the mechanism and its behavior.",
                            topicArea: config.topicAreas[0]!,
                            editorialFormat: config.editorialFormats[0]!,
                            viewerValue: "Understand everyday technology.",
                            visualPotential: "Explain using original diagrams.",
                        })),
                        generationTokensPerSecond: null,
                    };
                },
                evaluate: async (database, id) => {
                    const candidate = getTopicCandidateById(database, id)!;
                    assert.equal(candidate.status, "pending");
                    assert.ok(!evaluated.includes(id));
                    evaluated.push(id);
                    const weak = scenario === "exhaustion" ||
                        (scenario === "partial" && candidate.topic === topics[1]);
                    return finalizeTopicCandidateEvaluation(database, id,
                        createEvaluation(candidate.topic, weak ? 50 : 85));
                },
                compare: async (candidates) => {
                    comparisonCalls += 1;
                    assert.equal(candidates.length, 5);
                    assert.ok(candidates.every((candidate) => candidate.status === "evaluated"));
                    return {
                        ranking: candidates.map((candidate, index) => ({
                            candidateId: candidate.id, rank: index + 1, reason: "Deterministic comparison.",
                        })),
                        confidence: 90,
                        generationTokensPerSecond: null,
                    };
                },
            });
            assert.ok(result.candidates.every((candidate) => candidate.status !== "pending"));
            assert.equal(result.totalAttempted, requests.reduce((sum, count) => sum + count, 0));
            assert.equal(result.generationRounds, requests.length);
            if (scenario === "exhaustion") {
                assert.equal(requests.length, 1 + config.maxRefillRounds);
                assert.equal(result.viableCount, 0);
                assert.equal(result.targetReached, false);
                assert.equal(result.shortlisted.length, 0);
                assert.equal(result.historyDuplicatesRejected, result.totalAttempted - 1);
                assert.equal(evaluated.length, 1);
                assert.equal(comparisonCalls, 0);
            } else {
                assert.deepEqual(requests, scenario === "first round" ? [5] : scenario === "partial" ? [5, 2] : [5, 1]);
                assert.equal(result.viableCount, 5);
                assert.equal(result.targetReached, true);
                assert.equal(result.historyDuplicatesRejected, scenario === "first round" ? 0 : 1);
                assert.equal(result.shortlisted.length, 2);
                assert.equal(result.comparativeRankingUsed, true);
                assert.equal(comparisonCalls, 1);
            }
            if (requests.length > 1) {
                for (const topic of result.generatedIdeas.slice(0, 5).map((idea) => idea.topic)) {
                    assert.ok(exclusions[1]!.includes(topic));
                }
            }
        } finally {
            db.close();
        }
    });
}
