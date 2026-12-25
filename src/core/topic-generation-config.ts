import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";
import { z } from "zod";

const StrategySchema =
    z
        .object({
            content_generation:
                z
                    .object({
                        shorts:
                            z
                                .object({
                                    candidates_per_day:
                                        z
                                            .number()
                                            .int()
                                            .positive(),
                                })
                                .passthrough(),
                    })
                    .passthrough(),

            editorial_formats:
                z
                    .object({
                        rotate_between:
                            z
                                .array(
                                    z.string().min(1),
                                )
                                .min(1),
                    })
                    .passthrough(),

            topic_intelligence:
                z
                    .object({
                        generation:
                            z
                                .object({
                                    max_refill_rounds: z.number().int().min(0).max(10).default(3),

                                    max_attempts:
                                        z
                                            .number()
                                            .int()
                                            .min(1)
                                            .max(5),

                                    mode:
                                        z.string().min(1),
                                })
                                .passthrough(),

                        deduplication:
                            z
                                .object({
                                    near_duplicate_threshold:
                                        z
                                            .number()
                                            .min(0)
                                            .max(1),
                                })
                                .passthrough(),
                    })
                    .passthrough(),
        })
        .passthrough();

const ConstitutionSchema =
    z
        .object({
            brand:
                z
                    .object({
                        mission:
                            z.string().min(1),

                        promise:
                            z.string().min(1),
                    })
                    .passthrough(),

            audience:
                z
                    .object({
                        target_viewer:
                            z.string().min(1),

                        primary_markets:
                            z
                                .array(
                                    z.string().min(1),
                                )
                                .min(1),
                    })
                    .passthrough(),

            content_scope:
                z
                    .object({
                        primary:
                            z
                                .array(
                                    z.string().min(1),
                                )
                                .min(1),

                        secondary:
                            z
                                .array(
                                    z.string().min(1),
                                )
                                .min(1),
                    })
                    .passthrough(),
        })
        .passthrough();

export interface TopicGenerationConfig {
    candidatesPerDay:
        number;

    maxRefillRounds: number;

    maxAttempts:
        number;

    mode:
        string;

    nearDuplicateThreshold:
        number;

    editorialFormats:
        string[];

    topicAreas:
        string[];

    mission:
        string;

    brandPromise:
        string;

    targetViewer:
        string;

    primaryMarkets:
        string[];
}

function readYaml(
    fileName: string,
): unknown {
    const filePath =
        path.resolve(
            process.cwd(),
            "config",
            fileName,
        );

    return parse(
        fs.readFileSync(
            filePath,
            "utf8",
        ),
    );
}

export function loadTopicGenerationConfig():
    TopicGenerationConfig {
    const strategy =
        StrategySchema.parse(
            readYaml(
                "strategy.yaml",
            ),
        );

    const constitution =
        ConstitutionSchema.parse(
            readYaml(
                "content-constitution.yaml",
            ),
        );

    return {
        candidatesPerDay:
        strategy
            .content_generation
            .shorts
            .candidates_per_day,

        maxRefillRounds: strategy.topic_intelligence.generation.max_refill_rounds,

        maxAttempts:
        strategy
            .topic_intelligence
            .generation
            .max_attempts,

        mode:
        strategy
            .topic_intelligence
            .generation
            .mode,

        nearDuplicateThreshold:
        strategy
            .topic_intelligence
            .deduplication
            .near_duplicate_threshold,

        editorialFormats:
        strategy
            .editorial_formats
            .rotate_between,

        topicAreas: [
            ...constitution
                .content_scope
                .primary,

            ...constitution
                .content_scope
                .secondary,
        ],

        mission:
        constitution
            .brand
            .mission,

        brandPromise:
        constitution
            .brand
            .promise,

        targetViewer:
        constitution
            .audience
            .target_viewer,

        primaryMarkets:
        constitution
            .audience
            .primary_markets,
    };
}