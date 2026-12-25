import { z } from "zod";

import {
    requestStructuredJson,
} from "../providers/llm/client.js";

import {
    loadTopicScoringConfig,
} from "./topic-strategy.js";

function createSemanticHistorySchema(
    minimumMatchConfidence:
    number,
) {
    return z
        .object({
            sameCoreTopic:
                z.boolean(),

            confidence:
                z
                    .number()
                    .int()
                    .min(0)
                    .max(100),

            reason:
                z
                    .string()
                    .min(1),
        })
        .strict()
        .superRefine(
            (
                value,
                ctx,
            ) => {
                if (
                    value.sameCoreTopic &&
                    value.confidence <
                    minimumMatchConfidence
                ) {
                    ctx.addIssue({
                        code:
                        z
                            .ZodIssueCode
                            .custom,

                        path: [
                            "confidence",
                        ],

                        message:
                            `When sameCoreTopic is true, confidence must be at least ${minimumMatchConfidence}. Otherwise set sameCoreTopic to false.`,
                    });
                }
            },
        );
}

const SEMANTIC_HISTORY_JSON_SCHEMA = {
    type:
        "object",

    additionalProperties:
        false,

    required: [
        "sameCoreTopic",
        "confidence",
        "reason",
    ],

    properties: {
        sameCoreTopic: {
            type:
                "boolean",
        },

        confidence: {
            type:
                "integer",

            minimum:
                0,

            maximum:
                100,
        },

        reason: {
            type:
                "string",
        },
    },
} as const;

export interface SemanticHistoryComparison {
    sameCoreTopic:
        boolean;

    confidence:
        number;

    reason:
        string;
}

export async function compareTopicSemantics(
    currentTopic: string,
    historicalTopic: string,
): Promise<SemanticHistoryComparison> {
    const config =
        loadTopicScoringConfig();

    const minimumMatchConfidence =
        config
            .deduplication
            .semanticMatchConfidence;

    const responseSchema =
        createSemanticHistorySchema(
            minimumMatchConfidence,
        );

    const response =
        await requestStructuredJson(
            {
                system: `
You compare two technology video concepts for duplicate-topic detection.

Determine whether they would require substantially the same core explanation for the viewer.

Ignore:
- wording differences
- title style
- question phrasing
- minor framing changes
- synonyms

Mark sameCoreTopic = true ONLY when ALL of these are true:

- the central viewer question is essentially the same
- the primary mechanism being explained is essentially the same
- the expected explanation and payoff would substantially overlap
- producing both videos would feel repetitive to a viewer

Important:
Sharing the same device, product, subsystem, or broad technology category is NOT enough.

Overlapping background knowledge is NOT enough.

If two videos would teach different mechanisms, set sameCoreTopic = false even if both discuss the same device.

Do NOT mark them the same merely because they:
- mention the same device
- belong to the same technology category
- share a few keywords
- could appear in the same playlist
- one is about sensing while the other is about image processing
- one is about triggering an action while the other is about quality or performance
- one is about authentication while the other is about display, camera, battery, networking, or another independent subsystem
- their explanations share introductory background but diverge in the main mechanism

Examples:

A:
How does a phone's camera know when to take a picture?

B:
How can a smartphone's camera take a photo in low-light conditions?

Result:
different core topics

Reason:
The first is about capture triggering or control logic.
The second is about low-light imaging, sensor behavior, and computational photography.
Sharing the same camera system does not make them duplicate topics.

A:
Why can QR codes work when damaged?

B:
How does QR error correction recover missing parts?

Result:
same core topic

A:
What happens when you delete an email?

B:
Can a deleted email still exist on a mail server?

Result:
same core topic

A:
How does Face ID work in darkness?

B:
Why does a phone automatically dim its screen?

Result:
different core topics

A:
How does Wi-Fi Direct connect two phones?

B:
Why does Wi-Fi become slower through walls?

Result:
different core topics

Be conservative.

When uncertain, prefer false.

sameCoreTopic is for duplicate-topic prevention, not topic-category similarity.

Do not set sameCoreTopic = true merely because the two videos would mention some of the same components.

confidence:
This means your certainty that the sameCoreTopic decision is correct.

It does NOT mean:
- factual confidence about the technology
- confidence in the wording
- confidence that research claims are true

Examples:

sameCoreTopic = true, confidence = 95
means you are highly confident both concepts require substantially the same core explanation.

sameCoreTopic = false, confidence = 95
means you are highly confident they are different topics.

Only set sameCoreTopic = true when your confidence is at least ${minimumMatchConfidence}.

If you think the topics might be the same but you are less than ${minimumMatchConfidence}% certain, set sameCoreTopic = false instead.

Never output sameCoreTopic = true with confidence = 0.

Return only the required JSON.
                `.trim(),

                user: `
Current topic:
${currentTopic}

Historical topic:
${historicalTopic}
                `.trim(),

                schema:
                SEMANTIC_HISTORY_JSON_SCHEMA,

                maxTokens:
                    180,

                timeoutClass:
                    "simple",
            },

            responseSchema,
        );

    return response.data;
}