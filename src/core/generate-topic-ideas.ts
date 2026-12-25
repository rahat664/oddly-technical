import {
    requestStructuredJson,
} from "../providers/llm/client.js";

import {
    loadTopicGenerationConfig,
} from "./topic-generation-config.js";

import {
    normalizeGeneratedTopicQuestion,
    createGeneratedTopicJsonSchema,
    createGeneratedTopicSetSchema,
    validateGeneratedTopicSet,
    type GeneratedTopicIdea,
} from "./topic-generation.js";

export interface GenerateTopicIdeasResult {
    ideas:
        GeneratedTopicIdea[];

    generationTokensPerSecond:
        number | null;
}

export async function generateTopicIdeas(
    excludedTopics: string[] = [],
    requestedCount?: number,
): Promise<GenerateTopicIdeasResult> {
    const config =
        loadTopicGenerationConfig();

    const count = requestedCount ?? config.candidatesPerDay;
    if (!Number.isInteger(count) || count < 1) {
        throw new Error("Requested candidate count must be a positive integer");
    }

    const responseSchema =
        createGeneratedTopicSetSchema(
            count,
        );

    const jsonSchema =
        createGeneratedTopicJsonSchema(
            count,
            config,
        );

    let lastError:
        unknown = null;

    for (
        let attempt = 1;
        attempt <=
        config.maxAttempts;
        attempt += 1
    ) {
        const correction =
            attempt === 1
                ? ""
                : `
The previous candidate set failed editorial or diversity validation.

Failure:
${lastError instanceof Error
                    ? lastError.message
                    : String(lastError)}

Generate a corrected complete set that fixes the reported failure and still satisfies all question-form, premise safety, specificity, and diversity rules.
                `.trim();

        const response =
            await requestStructuredJson(
                {
                    system: `
You generate topic ideas for Oddly Technical.

Mission:
${config.mission}

Brand promise:
${config.brandPromise}

Target viewer:
${config.targetViewer}

Primary markets:
${config.primaryMarkets.join(", ")}

Allowed topic areas:
${config.topicAreas
                        .map(
                            (area) =>
                                `- ${area}`,
                        )
                        .join("\n")}

Allowed editorial formats:
${config.editorialFormats
                        .map(
                            (format) =>
                                `- ${format}`,
                        )
                        .join("\n")}

Generate exactly ${count} distinct Short-form technology concepts.

The topic field is NOT a final YouTube title.

It must be a direct, neutral interrogative research question that ends with a question mark.
Use an explicit question form such as "How does ...?", "What happens when ...?", "Why can ...?", or "Can ...?".
Do not use a declarative title, an indirect question, or an instruction in topic.
"Investigate", "Explore", "Examine", "Trace", and "Determine" belong in premise, never in topic.
Adding a question mark to a statement does not make it a question.

Structural syntax examples only:
- "How does <specific technology> perform <specific behavior>?"
- "What actually happens when <specific technical event>?"
- "Can <specific mechanism> operate under <specific condition>?"
Angle-bracket placeholders illustrate syntax only. Never output them literally.
Choose your own specific technology and behavior; these patterns are not topic suggestions.

The question must not assume that an uncertain, disputed, device-specific, platform-specific, or current claim is already true.
Use "Why can ...?" only when the underlying behavior is stable and well-established.

The research stage will determine the answer.
Do not build the answer into the question.

Specificity rule:

Every candidate must identify the actual technology, mechanism, behavior, protocol, feature, or phenomenon being investigated.

Name the mechanism and the behavior to investigate directly.
Do not ask for an unspecified hidden feature or something surprising without identifying it.

Do not generate placeholder topics where the research stage would first need to discover what the topic actually is.

This is IDEATION only.

Do not claim:
- that something is trending
- that something is viral
- that something just happened
- current popularity
- specific statistics
- specific research findings
- unverified product capabilities

No external evidence has been supplied.

Prefer:
- everyday technology mysteries
- hidden mechanisms
- surprising design decisions
- misconceptions
- relatable technology problems
- useful privacy or security explanations
- understandable AI or algorithm concepts
- technology history with a clear payoff

Recent topic history:

The following concepts were shortlisted/selected previously, belong to recent jobs, or were already attempted in this run.
Do not generate the same core viewer question again, even with different wording.

${excludedTopics.length > 0
                        ? excludedTopics
                            .map(
                                (topic) =>
                                    `- ${topic}`,
                            )
                            .join("\n")
                        : "- No recent topics supplied."}

A topic is considered repeated when it would require substantially the same core explanation as one of the recent topics.

Do not merely paraphrase a recent topic.
Choose a genuinely different mechanism, behavior, protocol, system, or viewer question.

Avoid:
- generic "top 5" content
- generic AI news
- vague speculation without a specific mechanism
- topics requiring copyrighted footage to work
- multiple variations of the same mechanism
- superficial wording changes
- clickbait without a satisfying explanation

premise:
Describe the research question or mechanism the video will investigate.

The premise must begin with one of:
- Investigate
- Explore
- Examine
- Trace
- Determine
- This video investigates
- This video explores
- This video examines
- This video traces
- This video determines

Do not use the premise to assert the answer before research.

Premise syntax only: "Investigate how <specific mechanism> performs <specific behavior> and which conditions need verification."
Replace every placeholder with a concrete subject; do not assert the proposed answer.

The research stage, not the ideation stage, determines what is actually true.

viewerValue:
Explain why a normal person would care.

visualPotential:
Describe how the idea could be explained visually using original graphics, diagrams, typography, or licensed stock assets.



${correction}

Return only the required JSON.
                    `.trim(),

                    user:
                        `Generate today's ${count} Oddly Technical topic candidates.`,

                    schema:
                    jsonSchema,

                    maxTokens:
                        1200,

                    timeoutClass:
                        "normal",
                },

                responseSchema,
            );

        try {
            const normalizedCandidates =
                response
                    .data
                    .candidates
                    .map(
                        (idea) => ({
                            ...idea,

                            topic:
                                normalizeGeneratedTopicQuestion(
                                    idea.topic,
                                ),
                        }),
                    );

            validateGeneratedTopicSet(
                normalizedCandidates,
                config,
            );

            return {
                ideas:
                normalizedCandidates,

                generationTokensPerSecond:
                    response
                        .timings
                        ?.generationTokensPerSecond ??
                    null,
            };
        } catch (
            error: unknown
            ) {
            lastError =
                error;
        }
    }

    throw new Error(
        `Unable to generate a valid diverse topic set after ${config.maxAttempts} attempt(s): ${
            lastError instanceof Error
                ? lastError.message
                : String(lastError)
        }`,
    );
}