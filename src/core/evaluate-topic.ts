import type Database from "better-sqlite3";

import {
    TOPIC_EVALUATION_JSON_SCHEMA,
    TopicEvaluationSchema,
    type TopicEvaluation,
} from "./topic-evaluation.js";

import {
    requestStructuredJson,
} from "../providers/llm/client.js";

import {
    getJobById,
} from "../db/jobs.js";

import {
    saveRunningStageOutput,
} from "../db/stage-output.js";

import {
    advancePipelineStage,
} from "../db/stages.js";

export interface TopicEvaluationResult {
    evaluation:
        TopicEvaluation;

    generationTokensPerSecond:
        number | null;
}

export async function evaluateCurrentTopic(
    db: Database.Database,
    jobId: string,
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
        job.status !==
        "running" ||
        job.current_stage !==
        "topic_evaluation"
    ) {
        throw new Error(
            `Job must be running at topic_evaluation. Current: ${job.status}/${job.current_stage ?? "none"}`,
        );
    }

    const response =
        await requestStructuredJson(
            {
                system: `
You evaluate technology content ideas for Oddly Technical.

Score the topic from 0 to 100.

Use this rubric:
- 0-39: weak, unclear, too generic, misleading, or poor audience fit.
- 40-59: usable but weak.
- 60-74: solid.
- 75-89: strong.
- 90-100: exceptional.

Consider:
- curiosity and hook potential
- usefulness
- factual explainer potential
- suitability for a short-form technology video
- fit for a global English-speaking audience
- whether the topic can be explained clearly without clickbait

approved must be true only when score is at least 70.

Output must conform exactly to the supplied JSON schema.
Do not add any fields.
        `.trim(),

                user:
                    `Evaluate this Shorts topic: ${job.topic}`,

                schema:
                TOPIC_EVALUATION_JSON_SCHEMA,

                maxTokens: 250,
            },

            TopicEvaluationSchema,
        );

    if (
        response.data.approved !==
        (response.data.score >= 70)
    ) {
        throw new Error(
            `Topic evaluation consistency failure: score=${response.data.score}, approved=${response.data.approved}`,
        );
    }

    saveRunningStageOutput(
        db,
        jobId,
        "topic_evaluation",
        {
            evaluation:
            response.data,

            provider: {
                engine:
                    "llama.cpp",

                model:
                    "Qwen3-4B-Q4_K_M",

                generationTokensPerSecond:
                    response.timings
                        ?.generationTokensPerSecond ??
                    null,
            },
        },
    );

    advancePipelineStage(
        db,
        jobId,
    );

    return {
        evaluation:
        response.data,

        generationTokensPerSecond:
            response.timings
                ?.generationTokensPerSecond ??
            null,
    };
}