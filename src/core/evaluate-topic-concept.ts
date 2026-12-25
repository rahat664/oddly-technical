import {
    TOPIC_EVALUATION_DRAFT_JSON_SCHEMA,
    TopicEvaluationDraftSchema,
    buildTopicEvaluation,
    type TopicEvaluation,
} from "./topic-evaluation.js";

import {
    loadTopicScoringConfig,
} from "./topic-strategy.js";

import {
    requestStructuredJson,
} from "../providers/llm/client.js";

import {
    loadLlmRuntimeConfig,
} from "../providers/llm/runtime-config.js";
import { SCRIPT_GENERATION_CONFIG } from "./script-generation-config.js";

export interface TopicConceptEvaluationResult {
    evaluation:
        TopicEvaluation;

    generationTokensPerSecond:
        number | null;
}

export async function evaluateTopicConcept(
    topic: string,
): Promise<TopicConceptEvaluationResult> {
    const normalizedTopic =
        topic.trim();

    if (
        normalizedTopic.length <
        3
    ) {
        throw new Error(
            "Topic must contain at least 3 characters",
        );
    }

    const scoring =
        loadTopicScoringConfig();

    const llmConfig =
        loadLlmRuntimeConfig();

    const dimensionLines =
        Object.entries(
            scoring.weights,
        )
            .map(
                (
                    [
                        key,
                        weight,
                    ],
                ) =>
                    `- ${key}: ${weight}%`,
            )
            .join(
                "\n",
            );

    const penaltyLines =
        Object.entries(
            scoring.penalties,
        )
            .map(
                (
                    [
                        key,
                        value,
                    ],
                ) =>
                    `- ${key}: ${value}`,
            )
            .join(
                "\n",
            );

    const response =
        await requestStructuredJson(
            {
                system: `
You evaluate technology content concepts for the Oddly Technical brand.

Brand promise:
Tech is weird. We explain why.

Audience:
A global English-speaking viewer, especially viewers in the United States, United Kingdom, Canada, and Australia, who uses technology but may not understand what happens behind it.

Important:
You are evaluating the IDEA only.
Do not perform research.
Do not invent facts, statistics, trends, studies, product capabilities, source claims, or current popularity signals.
If the idea is evergreen, say so in whyNow instead of inventing urgency.

Rate every scoring dimension from 0 to 100.

Use the full scoring range.

Calibration:
- 0-39: weak
- 40-54: below average
- 55-64: usable
- 65-74: good
- 75-84: strong
- 85-92: exceptional
- 93-100: extremely rare

Do not give most viable ideas nearly identical scores.
A score above 85 requires a clear reason.
A score around 75 should represent a genuinely strong concept, not merely an acceptable one.

Weights:
${dimensionLines}

Assess all mandatory editorial questions:
- Is something weird, surprising, misunderstood, hidden, or interesting?
- Why should a normal person care?
- Can it be explained clearly?
- Is there a satisfying payoff?
- Is there an original Oddly Technical perspective available?

Important field-writing rules:

angle:
Write the actual editorial framing of the video.
Do not repeat or answer any evaluation question.
Do not write phrases such as "Why should a normal person care?"
Do not describe the evaluation process.

curiosityGap:
Write the specific unanswered question, contradiction, or surprising gap that will make the viewer continue watching.
Do not say "the concept creates a curiosity gap".
Do not start with Yes or No.
Do not discuss scoring or evaluation.

targetViewer:
Describe the natural viewer for this specific idea, not the channel audience generically.

whyNow:
Explain whether the topic is evergreen, timely, or currently relevant.
Do not invent popularity, trend growth, breaking news, or urgency.
"Evergreen" is a valid answer when appropriate.

Applicable penalties:
${penaltyLines}

Only include a penalty when there is a genuine reason to apply it.

Do not calculate the final score yourself.
Trusted application code will calculate the weighted score, penalties, editorial gate, and approval decision.

Scoring guidance:

audience_curiosity:
How strongly does the concept create a genuine information gap or surprising question?

brand_fit:
How naturally does it fit Oddly Technical's mission of explaining strange, hidden, clever, confusing, or surprising technology?

short_form_potential:
Can the central idea be explained clearly and satisfyingly in short-form video?

originality_opportunity:
Is there room for an original explanation, framing, analogy, example, or visual treatment rather than generic repetition?

demand_or_trend:
Do not pretend current demand has been verified.
Without external evidence, use a conservative neutral range instead of assuming popularity.

historical_channel_fit:
This is a cold-start channel with limited performance history.
Use a conservative neutral score around 50 unless explicit channel-performance evidence is supplied.

target_market_relevance:
Judge natural relevance to global English-speaking technology users.
Do not artificially favor a topic merely because the target markets are US, UK, Canada, and Australia.

evergreen_value:
How likely is the idea to remain useful or interesting beyond a short news cycle?

subscriber_conversion_potential:
Could this idea make the right viewer want more explanations from this specific brand?

share_potential:
Is there a natural reason someone would send or share this explanation with another person?

Editorial checks are hard gates.
Set each one independently and truthfully.

The estimated duration is for a Short. The acceptable narration range is ${SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds} to ${SCRIPT_GENERATION_CONFIG.maximumShortDurationSeconds} seconds. Prefer ${SCRIPT_GENERATION_CONFIG.preferredShortDurationMinSeconds} to ${SCRIPT_GENERATION_CONFIG.preferredShortDurationMaxSeconds} seconds when the idea genuinely needs that room; the preferred interval is not an eligibility gate. Do not pad duration or choose a longer runtime merely because the platform allows it.

Output only the exact supplied JSON structure.
Do not output markdown.
Do not add fields.
                `.trim(),

                user:
                    `Evaluate this Oddly Technical topic concept:\n\n${normalizedTopic}`,

                schema:
                TOPIC_EVALUATION_DRAFT_JSON_SCHEMA,

                maxTokens:
                    700,

                timeoutClass:
                    "normal",
            },

            TopicEvaluationDraftSchema,
        );

    /*
     * The caller-supplied topic is authoritative.
     * The model may improve the angle but may not
     * silently rename the original concept.
     */
    const draft =
        TopicEvaluationDraftSchema.parse({
            ...response.data,

            topic:
            normalizedTopic,
            penalties:
                response.data.penalties.filter(
                    (penalty) =>
                        penalty.code !==
                        "recently_repeated_topic",
                ),
            /*
             * Until real analytics/history data exists,
             * the model must not manufacture channel fit.
             */
            dimensions: {
                ...response.data.dimensions,

                historical_channel_fit:
                    50,

                /*
                 * Until real trend/demand evidence is
                 * supplied, keep this neutral.
                 */
                demand_or_trend:
                    50,
            },

        });

    const evaluation =
        buildTopicEvaluation(
            draft,
            scoring,
        );

    /*
     * Loading the runtime config here also ensures
     * the current LLM configuration remains valid
     * whenever this reusable evaluator runs.
     */
    void llmConfig;

    return {
        evaluation,

        generationTokensPerSecond:
            response.timings
                ?.generationTokensPerSecond ??
            null,
    };
}
