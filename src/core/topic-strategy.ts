import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";
import { z } from "zod";

export const TOPIC_PENALTY_CODES = [
    "heavy_competition_without_unique_angle",
    "recently_repeated_topic",
    "weak_source_quality",
    "copyright_dependency",
    "generic_ai_list_content",
    "weak_payoff",
] as const;

export type TopicPenaltyCode =
    typeof TOPIC_PENALTY_CODES[number];

const WeightEntrySchema =
    z
        .object({
            weight:
                z
                    .number()
                    .int()
                    .nonnegative(),
        })
        .strict();

const RawDimensionWeightsSchema =
    z
        .object({
            audience_curiosity:
            WeightEntrySchema,

            brand_fit:
            WeightEntrySchema,

            short_form_potential:
            WeightEntrySchema,

            originality_opportunity:
            WeightEntrySchema,

            demand_or_trend:
            WeightEntrySchema,

            historical_channel_fit:
            WeightEntrySchema,

            target_market_relevance:
            WeightEntrySchema,

            evergreen_value:
            WeightEntrySchema,

            subscriber_conversion_potential:
            WeightEntrySchema,

            share_potential:
            WeightEntrySchema,
        })
        .strict();

const DimensionWeightsSchema =
    z
        .object({
            audience_curiosity:
                z.number().int().nonnegative(),

            brand_fit:
                z.number().int().nonnegative(),

            short_form_potential:
                z.number().int().nonnegative(),

            originality_opportunity:
                z.number().int().nonnegative(),

            demand_or_trend:
                z.number().int().nonnegative(),

            historical_channel_fit:
                z.number().int().nonnegative(),

            target_market_relevance:
                z.number().int().nonnegative(),

            evergreen_value:
                z.number().int().nonnegative(),

            subscriber_conversion_potential:
                z.number().int().nonnegative(),

            share_potential:
                z.number().int().nonnegative(),
        })
        .strict();

const PenaltiesSchema =
    z
        .object({
            heavy_competition_without_unique_angle:
                z.number().int().max(0),

            recently_repeated_topic:
                z.number().int().max(0),

            weak_source_quality:
                z.number().int().max(0),

            copyright_dependency:
                z.number().int().max(0),

            generic_ai_list_content:
                z.number().int().max(0),

            weak_payoff:
                z.number().int().max(0),
        })
        .strict();

const StrategySchema =
    z
        .object({
            content_generation:
                z
                    .object({
                        shorts:
                            z
                                .object({
                                    candidate_ranking:
                                        z
                                            .object({
                                                select_top:
                                                    z
                                                        .number()
                                                        .int()
                                                        .positive(),

                                                minimum_requirements:
                                                    z
                                                        .object({
                                                            topic_score:
                                                                z
                                                                    .number()
                                                                    .int()
                                                                    .min(0)
                                                                    .max(100),
                                                        })
                                                        .passthrough(),
                                            })
                                            .passthrough(),
                                })
                                .passthrough(),
                    })
                    .passthrough(),
            version:
                z.string().min(1),

            topic_intelligence:
                z

                    .object({
                        deduplication:
                            z
                                .object({
                                    recent_window_days:
                                        z
                                            .number()
                                            .int()
                                            .positive(),

                                    near_duplicate_threshold:
                                        z
                                            .number()
                                            .min(0)
                                            .max(1),

                                    semantic_prefilter_threshold:
                                        z
                                            .number()
                                            .min(0)
                                            .max(1),

                                    semantic_match_confidence:
                                        z
                                            .number()
                                            .int()
                                            .min(0)
                                            .max(100),

                                    semantic_max_comparisons:
                                        z
                                            .number()
                                            .int()
                                            .positive()
                                            .max(20),
                                })
                                .passthrough(),

                        comparative_ranking:
                            z
                                .object({
                                    enabled:
                                        z.boolean(),

                                    score_band_points:
                                        z
                                            .number()
                                            .int()
                                            .min(0)
                                            .max(20),

                                    max_candidates_per_comparison:
                                        z
                                            .number()
                                            .int()
                                            .min(2)
                                            .max(10),
                                })
                                .passthrough(),

                        topic_scoring:
                            z
                                .object({
                                    approval_threshold:
                                        z
                                            .number()
                                            .int()
                                            .min(0)
                                            .max(100),

                                    dimensions:
                                    RawDimensionWeightsSchema,

                                    total:
                                        z
                                            .number()
                                            .int()
                                            .positive(),
                                })
                                .passthrough(),

                        penalties:
                        PenaltiesSchema,
                    })
                    .passthrough(),
        })
        .passthrough();

export type TopicDimensionWeights =
    z.infer<
        typeof DimensionWeightsSchema
    >;

export interface TopicScoringConfig {
    candidateRanking: {
        selectTop: number;
        minimumTopicScore: number;
    };

    strategyVersion: string;

    approvalThreshold: number;

    comparativeRanking: {
        enabled:
            boolean;

        scoreBandPoints:
            number;

        maxCandidatesPerComparison:
            number;
    };

    weights:
        TopicDimensionWeights;

    deduplication: {
        recentWindowDays:
            number;

        nearDuplicateThreshold:
            number;

        semanticPrefilterThreshold:
            number;

        semanticMatchConfidence:
            number;

        semanticMaxComparisons:
            number;
    };

    penalties:
        Record<
            TopicPenaltyCode,
            number
        >;
}

export function loadTopicScoringConfig():
    TopicScoringConfig {
    const configPath =
        path.resolve(
            process.cwd(),
            "config",
            "strategy.yaml",
        );

    const raw =
        fs.readFileSync(
            configPath,
            "utf8",
        );

    const config =
        StrategySchema.parse(
            parse(raw),
        );

    const rawWeights =
        config
            .topic_intelligence
            .topic_scoring
            .dimensions;

    const weights =
        DimensionWeightsSchema.parse({
            audience_curiosity:
            rawWeights
                .audience_curiosity
                .weight,

            brand_fit:
            rawWeights
                .brand_fit
                .weight,

            short_form_potential:
            rawWeights
                .short_form_potential
                .weight,

            originality_opportunity:
            rawWeights
                .originality_opportunity
                .weight,

            demand_or_trend:
            rawWeights
                .demand_or_trend
                .weight,

            historical_channel_fit:
            rawWeights
                .historical_channel_fit
                .weight,

            target_market_relevance:
            rawWeights
                .target_market_relevance
                .weight,

            evergreen_value:
            rawWeights
                .evergreen_value
                .weight,

            subscriber_conversion_potential:
            rawWeights
                .subscriber_conversion_potential
                .weight,

            share_potential:
            rawWeights
                .share_potential
                .weight,
        });

    const actualTotal =
        Object.values(
            weights,
        ).reduce(
            (
                sum,
                weight,
            ) =>
                sum +
                weight,
            0,
        );

    const declaredTotal =
        config
            .topic_intelligence
            .topic_scoring
            .total;

    if (
        actualTotal !==
        declaredTotal
    ) {
        throw new Error(
            `Topic scoring weight mismatch: dimensions total ${actualTotal}, strategy declares ${declaredTotal}`,
        );
    }

    if (
        actualTotal !==
        100
    ) {
        throw new Error(
            `Topic scoring weights must total 100. Current total: ${actualTotal}`,
        );
    }

    return {
        comparativeRanking: {
            enabled:
            config
                .topic_intelligence
                .comparative_ranking
                .enabled,

            scoreBandPoints:
            config
                .topic_intelligence
                .comparative_ranking
                .score_band_points,

            maxCandidatesPerComparison:
            config
                .topic_intelligence
                .comparative_ranking
                .max_candidates_per_comparison,
        },

        candidateRanking: {
            selectTop:
            config
                .content_generation
                .shorts
                .candidate_ranking
                .select_top,

            minimumTopicScore:
            config
                .content_generation
                .shorts
                .candidate_ranking
                .minimum_requirements
                .topic_score,
        },

        deduplication: {
            recentWindowDays:
            config
                .topic_intelligence
                .deduplication
                .recent_window_days,

            nearDuplicateThreshold:
            config
                .topic_intelligence
                .deduplication
                .near_duplicate_threshold,

            semanticPrefilterThreshold:
            config
                .topic_intelligence
                .deduplication
                .semantic_prefilter_threshold,

            semanticMatchConfidence:
            config
                .topic_intelligence
                .deduplication
                .semantic_match_confidence,

            semanticMaxComparisons:
            config
                .topic_intelligence
                .deduplication
                .semantic_max_comparisons,
        },

        strategyVersion:
        config.version,

        approvalThreshold:
        config
            .topic_intelligence
            .topic_scoring
            .approval_threshold,

        weights,

        penalties:
        config
            .topic_intelligence
            .penalties,
    };
}