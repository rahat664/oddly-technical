import test from "node:test";
import assert from "node:assert/strict";
import { generateTopicIdeas } from "../core/generate-topic-ideas.js";
import { loadTopicGenerationConfig } from "../core/topic-generation-config.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { createGeneratedTopicJsonSchema, createGeneratedTopicSetSchema } from "../core/topic-generation.js";

const config = loadTopicGenerationConfig();
const topics = [
    "What happens when a smartphone camera takes a photo in complete darkness",
    "How does DNS resolve domain names",
    "Why did mechanical hard drives make clicking noises",
    "How do capacitive touchscreens detect fingers",
    "What makes lithium ion batteries degrade",
];
const candidates = Array.from({ length: config.candidatesPerDay }, (_, index) => ({
    topic: topics[index] ?? `How does network protocol number ${index} work`,
    premise: "Investigate the mechanism and which behaviors need verification.",
    topicArea: config.topicAreas[0],
    editorialFormat: config.editorialFormats[0],
    viewerValue: "Understand everyday technology.",
    visualPotential: "Use original diagrams to explain the mechanism.",
}));
const invalidTopic = "Investigate what happens when a smartphone's camera automatically takes a photo in complete darkness.";

for (const recover of [true, false]) {
    test(`outer generation retry ${recover ? "recovers" : "exhausts"} after editorial failure`, async (t) => {
        const prompts: string[] = [];
        t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
            if (String(url).endsWith("/v1/models")) {
                return Response.json({ data: [{ id: loadLlmRuntimeConfig().modelAlias }] });
            }
            assert.ok(String(url).endsWith("/v1/chat/completions"));
            const body = JSON.parse(String(init?.body));
            prompts.push(body.messages[0].content);
            if (prompts.length === 1) {
                assert.doesNotMatch(body.messages[0].content, /NFC|Wi-Fi Direct|satellite|email|face unlock|smart speakers|smartphone camera/i);
                assert.match(body.messages[0].content, /<specific technology>/);
                assert.match(body.messages[0].content, /Never output them literally/);
            }
            const batch = candidates.map((candidate, index) => ({
                ...candidate,
                topic: index === 0 && (!recover || prompts.length === 1) ? invalidTopic : candidate.topic,
            }));
            // Editorial invalidity must not be handled by the client's schema retries.
            assert.doesNotThrow(() => createGeneratedTopicSetSchema(config.candidatesPerDay).parse({ candidates: batch }));
            return Response.json({
                choices: [{ message: { content: JSON.stringify({ candidates: batch }) } }],
                timings: { predicted_per_second: 42 },
            });
        });
        if (recover) {
            const result = await generateTopicIdeas();
            assert.equal(prompts.length, 2);
            assert.equal(result.ideas[0]?.topic, `${topics[0]}?`);
            assert.equal(result.generationTokensPerSecond, 42);
        } else {
            await assert.rejects(generateTopicIdeas(), /Unable to generate.*Candidate 1.*actual research question/);
            assert.equal(prompts.length, config.maxAttempts);
        }
        for (const prompt of prompts.slice(1)) {
            assert.match(prompt, /failed editorial or diversity validation/);
            assert.ok(prompt.includes(invalidTopic));
            assert.match(prompt, /actual research question/);
            assert.doesNotMatch(prompt, /previous response did not satisfy the required structured output/);
        }
    });
}

test("generation JSON schema contains no grammar patterns", () => {
    assert.doesNotMatch(JSON.stringify(createGeneratedTopicJsonSchema(config.candidatesPerDay, config)), /"pattern(?:Properties)?"/);
});

for (const count of [1, 2]) {
    test(`generation requests exactly ${count} refill candidates`, async (t) => {
        let calls = 0;
        t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
            if (String(url).endsWith("/v1/models")) {
                return Response.json({ data: [{ id: loadLlmRuntimeConfig().modelAlias }] });
            }
            calls += 1;
            const body = JSON.parse(String(init?.body));
            assert.ok(body.messages[0].content.includes(`Generate exactly ${count}`));
            assert.ok(body.messages[0].content.includes("Previously generated question?"));
            assert.ok(body.messages[1].content.includes(`today's ${count}`));
            const schema = body.response_format.schema.properties.candidates;
            assert.equal(schema.minItems, count);
            assert.equal(schema.maxItems, count);
            return Response.json({
                choices: [{ message: { content: JSON.stringify({ candidates: candidates.slice(0, count) }) } }],
            });
        });
        const result = await generateTopicIdeas(["Previously generated question?"], count);
        assert.equal(result.ideas.length, count);
        assert.equal(calls, 1);
    });
}

