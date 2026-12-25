import type Database from "better-sqlite3";

import {
    evaluateTopicConcept,
    type TopicConceptEvaluationResult,
} from "./evaluate-topic-concept.js";

import {
    getJobById,
} from "../db/jobs.js";

import {
    saveRunningStageOutput,
} from "../db/stage-output.js";

import {
    advancePipelineStage,
} from "../db/stages.js";
import { researchBudget, withPhaseLlmAttemptLedger, withResearchBudgetOperation, type ResearchBudget } from "./research-budget.js";
import { loadDiscoveryConfig } from "./research-discovery-config.js";
import type { ResearchPhaseLedger } from "./research-phase-ledger.js";

export type TopicEvaluationResult =
    TopicConceptEvaluationResult;

export async function evaluateCurrentTopic(
    db: Database.Database,
    jobId: string,
    evaluate: typeof evaluateTopicConcept = evaluateTopicConcept,
    phaseLlm?: { ledger: ResearchPhaseLedger; attemptId: string; artifactRoot: string },
): Promise<TopicEvaluationResult> {
    const job =
        getJobById(
            db,
            jobId,
        );

    if (!job) {
        throw new Error(
            `Job not found: ${jobId}`,
        );
    }

    if (
        job.status !== "running" ||
        job.current_stage !== "topic_evaluation"
    ) {
        throw new Error(
            `Job must be running at topic_evaluation. Current: ${job.status}/${job.current_stage ?? "none"}`,
        );
    }

    phaseLlm?.ledger.assertAttemptBindings({attemptId:phaseLlm.attemptId,jobId,database:db,artifactRoot:phaseLlm.artifactRoot});
    const evaluateBoundTopic=()=>withResearchBudgetOperation("topic_evaluation",()=>evaluate(job.topic));
    const result = phaseLlm
        ? await researchBudget.run({llm:0,network:0,maxLlm:loadDiscoveryConfig().max_llm_calls,maxNetwork:0} satisfies ResearchBudget,
            () => withPhaseLlmAttemptLedger(phaseLlm.ledger,phaseLlm.attemptId,evaluateBoundTopic))
        : await evaluateBoundTopic();

    saveRunningStageOutput(
        db,
        jobId,
        "topic_evaluation",
        {
            evaluation:
            result.evaluation,

            provider: {
                engine:
                    "llama.cpp",

                model:
                    "oddly-qwen3-4b",

                generationTokensPerSecond:
                result
                    .generationTokensPerSecond,
            },

            strategy: {
                version:
                result.evaluation
                    .strategyVersion,

                approvalThreshold:
                result.evaluation
                    .approvalThreshold,
            },
        },
    );

    advancePipelineStage(
        db,
        jobId,
    );

    return result;
}
