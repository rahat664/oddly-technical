import { z } from "zod";

import {
    normalizeTopic,
    topicLexicalSimilarity,
} from "./topic-normalization.js";

import type {
    TopicGenerationConfig,
} from "./topic-generation-config.js";

export const GeneratedTopicIdeaTransportSchema =
    z
        .object({
            topic:
                z
                    .string()
                    .min(8),

            premise:
                z
                    .string()
                    .min(10),

            topicArea:
                z
                    .string()
                    .min(1),

            editorialFormat:
                z
                    .string()
                    .min(1),

            viewerValue:
                z
                    .string()
                    .min(5),

            visualPotential:
                z
                    .string()
                    .min(5),
        })
        .strict();

// Conservative editorial forms, not a general English parser. Keep these out of
// the transport schema: ambiguous titles must be regenerated, not rewritten.
const AUXILIARY =
    "(?:can|could|does|do|did|is|are|was|were|will|would|should|has|have|had|must|may|might)";
const QUESTION_FORMS = [
    new RegExp(`^(?:how|what|why|when|where|who|which)\\s+${AUXILIARY}\\s+\\S`, "iu"),
    new RegExp(`^${AUXILIARY}\\s+\\S`, "iu"),
    /^(?:what|who)\s+(?:actually\s+)?(?:happens|happened|makes|causes|controls|determines|prevents|allows|uses|invented)\s+\S/iu,
];

function hasQuestionForm(topic: string): boolean {
    return QUESTION_FORMS.some((form) => form.test(topic));
}

export function isGeneratedResearchQuestion(
    topic: string,
): boolean {
    const trimmed =
        topic.trim();

    if (
        !trimmed.endsWith("?")
    ) {
        return false;
    }

    return !/<[^>]*>/u.test(trimmed) && hasQuestionForm(trimmed);
}

export function normalizeGeneratedTopicQuestion(
    topic: string,
): string {
    const trimmed =
        topic.trim();

    if (
        trimmed.endsWith("?")
    ) {
        return trimmed;
    }

    if (
        hasQuestionForm(trimmed)
    ) {
        return `${trimmed.replace(
            /[.!]+$/u,
            "",
        )}?`;
    }

    return trimmed;
}

export const GeneratedTopicIdeaSchema =
    z
        .object({
            topic:
                z
                    .string()
                    .min(8)
                    .refine(
                        isGeneratedResearchQuestion,
                        {
                            message:
                                "Generated topic must be an actual research question using a question form such as How, What, Why, Can, Does, or Is, and must end with ?",
                        },
                    )
                    .refine(
                        (value) => {
                            const normalized =
                                value
                                    .trim()
                                    .toLowerCase();

                            const vaguePatterns = [
                                "a hidden feature",
                                "a secret feature",
                                "a surprising feature",
                                "something your phone",
                                "something your computer",
                                "a technology you",
                                "a feature most people",
                                "one feature",
                                "some feature",
                            ];

                            return !vaguePatterns.some(
                                (pattern) =>
                                    normalized.includes(
                                        pattern,
                                    ),
                            );
                        },
                        {
                            message:
                                "Generated topic must identify a specific technology, mechanism, behavior, or feature before research begins.",
                        },
                    ),

            premise:
                z
                    .string()
                    .min(10)
                    .refine(
                        (value) => {
                            const normalized =
                                value
                                    .trim()
                                    .toLowerCase();

                            const allowedStarts = [
                                "investigate ",
                                "explore ",
                                "examine ",
                                "trace ",
                                "determine ",
                                "this video investigates ",
                                "this video explores ",
                                "this video examines ",
                                "this video traces ",
                                "this video determines ",
                            ];

                            return allowedStarts.some(
                                (prefix) =>
                                    normalized.startsWith(
                                        prefix,
                                    ),
                            );
                        },
                        {
                            message:
                                "Premise must describe what will be investigated, not assert an unverified conclusion.",
                        },
                    ),

            topicArea:
                z
                    .string()
                    .min(1),

            editorialFormat:
                z
                    .string()
                    .min(1),

            viewerValue:
                z
                    .string()
                    .min(5),

            visualPotential:
                z
                    .string()
                    .min(5),
        })
        .strict();

export type GeneratedTopicIdea =
    z.infer<
        typeof GeneratedTopicIdeaSchema
    >;

export function createGeneratedTopicSetSchema(
    count: number,
) {
    return z
        .object({
            candidates:
                z
                    .array(
                        GeneratedTopicIdeaTransportSchema,
                    )
                    .length(
                        count,
                    ),
        })
        .strict();
}

export function createGeneratedTopicJsonSchema(
    count: number,
    config:
    TopicGenerationConfig,
) {
    return {
        type:
            "object",

        additionalProperties:
            false,

        required: [
            "candidates",
        ],

        properties: {
            candidates: {
                type:
                    "array",

                minItems:
                count,

                maxItems:
                count,

                items: {
                    type:
                        "object",

                    additionalProperties:
                        false,

                    required: [
                        "topic",
                        "premise",
                        "topicArea",
                        "editorialFormat",
                        "viewerValue",
                        "visualPotential",
                    ],

                    properties: {
                        topic: {
                            type:
                                "string",

                            minLength:
                                8,
                        },

                        premise: {
                            type:
                                "string",

                            minLength:
                                10,
                        },

                        topicArea: {
                            type:
                                "string",

                            enum:
                            config.topicAreas,
                        },

                        editorialFormat: {
                            type:
                                "string",

                            enum:
                            config
                                .editorialFormats,
                        },

                        viewerValue: {
                            type:
                                "string",
                        },

                        visualPotential: {
                            type:
                                "string",
                        },
                    },
                },
            },
        },
    } as const;
}

export function validateGeneratedTopicSet(
    ideas:
    GeneratedTopicIdea[],

    config:
    TopicGenerationConfig,
): void {
    for (
        const [
            index,
            idea,
        ] of
        ideas.entries()
        ) {
        try {
            GeneratedTopicIdeaSchema.parse(
                idea,
            );
        } catch (
            error: unknown
            ) {
            if (
                error instanceof
                z.ZodError
            ) {
                throw new Error(
                    `Candidate ${index + 1} failed editorial validation. Topic: "${idea.topic}". ${error.issues
                        .map(
                            (issue) =>
                                `${issue.path.join(".")}: ${issue.message}`,
                        )
                        .join("; ")}`,
                );
            }

            throw error;
        }
    }

    const allowedAreas =
        new Set(
            config.topicAreas,
        );

    const allowedFormats =
        new Set(
            config.editorialFormats,
        );

    for (
        const idea of
        ideas
        ) {
        if (
            !allowedAreas.has(
                idea.topicArea,
            )
        ) {
            throw new Error(
                `Generated topic uses unknown topic area: ${idea.topicArea}`,
            );
        }

        if (
            !allowedFormats.has(
                idea.editorialFormat,
            )
        ) {
            throw new Error(
                `Generated topic uses unknown editorial format: ${idea.editorialFormat}`,
            );
        }
    }

    for (
        let firstIndex = 0;
        firstIndex <
        ideas.length;
        firstIndex += 1
    ) {
        for (
            let secondIndex =
                firstIndex + 1;
            secondIndex <
            ideas.length;
            secondIndex += 1
        ) {
            const first =
                ideas[firstIndex];

            const second =
                ideas[secondIndex];

            if (
                !first ||
                !second
            ) {
                continue;
            }

            if (
                normalizeTopic(
                    first.topic,
                ) ===
                normalizeTopic(
                    second.topic,
                )
            ) {
                throw new Error(
                    `Generated batch contains exact duplicate topics: "${first.topic}" and "${second.topic}"`,
                );
            }

            const similarity =
                topicLexicalSimilarity(
                    first.topic,
                    second.topic,
                );

            if (
                similarity >=
                config
                    .nearDuplicateThreshold
            ) {
                throw new Error(
                    `Generated batch contains near-duplicate topics (${similarity.toFixed(2)}): "${first.topic}" and "${second.topic}"`,
                );
            }
        }
    }
}