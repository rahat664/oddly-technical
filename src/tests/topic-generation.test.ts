import test from "node:test";
import assert from "node:assert/strict";

import {
    GeneratedTopicIdeaSchema,
    validateGeneratedTopicSet,
    isGeneratedResearchQuestion,
    type GeneratedTopicIdea,
    GeneratedTopicIdeaTransportSchema,
    normalizeGeneratedTopicQuestion
} from "../core/topic-generation.js";



import type {
    TopicGenerationConfig,
} from "../core/topic-generation-config.js";

const config:
    TopicGenerationConfig = {
    maxRefillRounds: 3,
    candidatesPerDay:
        5,

    maxAttempts:
        2,

    mode:
        "evergreen_first",

    nearDuplicateThreshold:
        0.82,

    editorialFormats: [
        "everyday_tech_mystery",
        "myth_busting",
        "hidden_mechanism",
        "unexpected_fact",
        "relatable_tech_problem",
    ],

    topicAreas: [
        "everyday technology",
        "cybersecurity and privacy",
        "internet and networking",
        "consumer technology",
        "technology history",
    ],

    mission:
        "Explain strange technology.",

    brandPromise:
        "Teach something meaningful.",

    targetViewer:
        "Curious technology users.",

    primaryMarkets: [
        "United States",
        "United Kingdom",
    ],
};

function idea(
    topic: string,
    topicArea =
    "everyday technology",

    editorialFormat =
    "everyday_tech_mystery",
): GeneratedTopicIdea {
    return {
        topic:
            topic
                .trim()
                .endsWith("?")
                ? topic.trim()
                : `${topic.trim()}?`,

        premise:
            "Investigate the hidden mechanism behind this everyday technology.",

        topicArea,

        editorialFormat,

        viewerValue:
            "It explains something people use regularly.",

        visualPotential:
            "Use diagrams and simple motion graphics.",
    };
}

test(
    "valid diverse generated topic set passes",
    () => {
        assert.doesNotThrow(
            () =>
                validateGeneratedTopicSet(
                    [
                        idea(
                            "Why can QR codes survive physical damage",
                        ),

                        idea(
                            "Why do phone screens dim before your battery dies",
                            "consumer technology",
                        ),

                        idea(
                            "What actually happens when you delete a file",
                            "everyday technology",
                            "hidden_mechanism",
                        ),

                        idea(
                            "How does public WiFi handle unencrypted traffic",
                            "cybersecurity and privacy",
                        ),

                        idea(
                            "Why did old computers make so many strange noises",
                            "technology history",
                            "unexpected_fact",
                        ),
                    ],
                    config,
                ),
        );
    },
);

test(
    "exact duplicate inside generated set is rejected",
    () => {
        assert.throws(
            () =>
                validateGeneratedTopicSet(
                    [
                        idea(
                            "Why do QR codes survive damage",
                        ),

                        idea(
                            "WHY DO QR CODES SURVIVE DAMAGE!!!",
                        ),
                    ],
                    config,
                ),
            /exact duplicate/i,
        );
    },
);

test(
    "near duplicate inside generated set is rejected",
    () => {
        assert.throws(
            () =>
                validateGeneratedTopicSet(
                    [
                        idea(
                            "Why can QR codes still work when damaged",
                        ),

                        idea(
                            "How do QR codes keep working even when damaged",
                        ),
                    ],
                    config,
                ),
            /near-duplicate/i,
        );
    },
);

test(
    "unknown editorial format is rejected",
    () => {
        assert.throws(
            () =>
                validateGeneratedTopicSet(
                    [
                        idea(
                            "How does cold weather affect phone batteries",
                            "consumer technology",
                            "random_format",
                        ),
                    ],
                    config,
                ),
            /unknown editorial format/i,
        );
    },
);

test(
    "generated premise cannot assert an unverified conclusion",
    () => {
        assert.throws(
            () =>
                GeneratedTopicIdeaSchema.parse({
                    topic:
                        "How does a phone's camera know when to take a picture?",

                    premise:
                        "Smartphones can detect when a person is nearby and automatically take a photo.",

                    topicArea:
                        "consumer technology",

                    editorialFormat:
                        "unexpected_fact",

                    viewerValue:
                        "It explains a surprising camera behavior.",

                    visualPotential:
                        "Use camera diagrams and motion graphics.",
                }),
            /premise must describe what will be investigated/i,
        );
    },
);

test(
    "research-oriented generated premise is accepted",
    () => {
        assert.doesNotThrow(
            () =>
                GeneratedTopicIdeaSchema.parse({
                    topic:
                        "How does a phone's camera know when to take a picture?",

                    premise:
                        "Investigate what signals or user actions can trigger smartphone camera capture and which behaviors vary by device.",

                    topicArea:
                        "consumer technology",

                    editorialFormat:
                        "unexpected_fact",

                    viewerValue:
                        "It explains a surprising camera behavior.",

                    visualPotential:
                        "Use camera diagrams and motion graphics.",
                }),
        );
    },
);

test(
    "transport schema accepts structurally valid topic before editorial validation",
    () => {
        const transport =
            GeneratedTopicIdeaTransportSchema.parse({
                topic:
                    "How NFC payments work",

                premise:
                    "Explore how NFC payments exchange data between devices.",

                topicArea:
                    "consumer technology",

                editorialFormat:
                    "how_it_actually_works",

                viewerValue:
                    "It explains a common payment technology.",

                visualPotential:
                    "Use diagrams and motion graphics.",
            });

        assert.equal(
            transport.topic,
            "How NFC payments work",
        );

        assert.throws(
            () =>
                GeneratedTopicIdeaSchema.parse(
                    transport,
                ),
            /actual research question/i,
        );
    },
);

test(
    "missing question mark is normalized for an obvious research question",
    () => {
        assert.equal(
            normalizeGeneratedTopicQuestion(
                "How does NFC payment work",
            ),
            "How does NFC payment work?",
        );
    },
);

test(
    "existing question mark is preserved",
    () => {
        assert.equal(
            normalizeGeneratedTopicQuestion(
                "What happens when you delete an email?",
            ),
            "What happens when you delete an email?",
        );
    },
);

test(
    "declarative title is not silently converted into a question",
    () => {
        assert.equal(
            normalizeGeneratedTopicQuestion(
                "The hidden truth about NFC payments",
            ),
            "The hidden truth about NFC payments",
        );
    },
);

test(
    "real interrogative research question is accepted",
    () => {
        assert.equal(
            isGeneratedResearchQuestion(
                "How does NFC payment work?",
            ),
            true,
        );
    },
);

test(
    "declarative title with a question mark is not treated as a research question",
    () => {
        assert.equal(
            isGeneratedResearchQuestion(
                "The hidden truth about NFC payments?",
            ),
            false,
        );
    },
);
const invalidTopics = [
    "Investigate what happens when a smartphone's camera automatically takes a photo in complete darkness.",
    "Explore how NFC payments work?",
    "This video examines how camera sensors work?",
    "Smartphone cameras take photos in darkness?",
    "How NFC payments work?",
    "Why QR codes survive damage?",
    "What your phone sends during an NFC payment",
];

for (const topic of invalidTopics) {
    test(`editorial validation rejects without rewriting: ${topic}`, () => {
        assert.equal(normalizeGeneratedTopicQuestion(topic), topic);
        assert.equal(isGeneratedResearchQuestion(topic), false);
        const candidate = { ...idea(topic), topic };
        assert.doesNotThrow(() => GeneratedTopicIdeaTransportSchema.parse(candidate));
        assert.throws(() => validateGeneratedTopicSet([candidate], config), /Candidate 1.*actual research question/);
    });
}

for (const topic of [
    "How does NFC payment work",
    "What happens when a smartphone camera takes a photo in complete darkness",
    "What actually happens when you delete a file",
    "What makes a touchscreen detect a finger",
    "Can a QR code survive physical damage",
]) {
    test(`safe punctuation normalization: ${topic}`, () => {
        for (const suffix of ["", ".", "!", "?"]) {
            const normalized = normalizeGeneratedTopicQuestion(`  ${topic}${suffix}  `);
            assert.equal(normalized, `${topic}?`);
            assert.equal(isGeneratedResearchQuestion(normalized), true);
        }
    });
}

test("structural prompt placeholders cannot become literal topic candidates", () => {
    assert.throws(() => validateGeneratedTopicSet([{
        topic: "How does <specific technology> perform <specific behavior>?",
        premise: "Investigate the mechanism and conditions.",
        topicArea: config.topicAreas[0]!,
        editorialFormat: config.editorialFormats[0]!,
        viewerValue: "Understand everyday technology.",
        visualPotential: "Use original diagrams.",
    }], config), /editorial validation/);
});
