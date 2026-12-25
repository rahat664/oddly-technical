import test from "node:test";
import assert from "node:assert/strict";
import { ASSET_PLANNING_DRAFT_TRANSPORT_SCHEMA, AssetPlanningDraftSchema, AssetPlanningOutputSchema } from "../core/asset-planning-output.js";
import { allocateSceneTiming, assembleAssetPlanningOutput, assertCanonicalFullNarration, buildCanonicalNarration, finalizeAssetPlan, getPlannableScriptSections, validateAssetPlan, acquisitionStrategyForVisualType, ASSET_OVERLAY_MAX_WORDS } from "../core/asset-planning.js";
import { generateAndFinalizeAssetPlan } from "../core/run-asset-planning-stage.js";
import { buildLocalGraphicSceneSpec } from "../core/run-asset-acquisition-stage.js";
import { captionsSrt } from "../core/render-engine.js";

const sections = [{ id: "hook", text: "What if a QR code were damaged?" }, { id: "body", text: "Error correction can restore data." }, { id: "closing", text: "The tradeoff is a larger code." }];
const approvedQrSections = [
    { id: "hook", text: "What happens when part of a QR Code is damaged?" },
    { id: "body-1", text: "QR Code error correction adds Reed-Solomon code to the original data." },
    { id: "body-2", text: "Users can choose among four error-correction levels according to the operating environment." },
    { id: "closing", text: "The source describes a capability to restore data when a code is dirty or damaged. Capability is the key word." },
];
function scene(sectionIds: string[], type: "motion_graphic" | "diagram" | "typography" | "stock_video" | "stock_image" | "generated_image" | "icon_animation" = "motion_graphic", _strategy: "generate" | "stock_search" | "local_graphic" | "none" = "local_graphic") { return { sectionIds, purpose: "explanation", visual: { type, description: "Original abstract technical visual", composition: "Centered vertical composition", motion: "none" }, onScreenText: [] as { text: string; role: "hook" | "label" | "number" | "keyword"; emphasis: "normal" | "strong" }[], acquisition: { query: "", fallbackStrategy: "Use typography" } }; }
function draft(scenes = [scene(["hook"]), scene(["body"]), scene(["closing"])]) { return { scenes }; }

test("llama transport schema uses only conservative grammar constructs", () => {
    const text = JSON.stringify(ASSET_PLANNING_DRAFT_TRANSPORT_SCHEMA);
    for (const forbidden of ["const", "anyOf", "oneOf", "allOf", "exclusiveMinimum", '"type":"null"']) assert.equal(text.includes(forbidden), false, forbidden);
});

test("draft schema contains only model-owned creative decisions", () => {
    assert.doesNotThrow(() => AssetPlanningDraftSchema.parse(draft()));
    assert.equal("bindings" in draft(), false);
    assert.equal("video" in draft(), false);
    assert.equal("creativeContext" in draft(), false);
    assert.equal("narration" in draft().scenes[0]!, false);
    assert.equal("strategy" in draft().scenes[0]!.acquisition, false);
});

test("visual types deterministically derive acquisition strategy", () => {
    assert.equal(acquisitionStrategyForVisualType("motion_graphic"), "local_graphic");
    assert.equal(acquisitionStrategyForVisualType("diagram"), "local_graphic");
    assert.equal(acquisitionStrategyForVisualType("icon_animation"), "local_graphic");
    assert.equal(acquisitionStrategyForVisualType("typography"), "local_graphic");
    assert.equal(acquisitionStrategyForVisualType("stock_video"), "stock_search");
    assert.equal(acquisitionStrategyForVisualType("stock_image"), "stock_search");
    assert.equal(acquisitionStrategyForVisualType("generated_image"), "generate");
});

test("asset timing is proportional, contiguous, and ends exactly at source duration", () => {
    const core = finalizeAssetPlan(draft(), sections, 24.07);
    const timed = allocateSceneTiming(core.scenes, 24.07);
    assert.equal(timed[0]!.narration.startSeconds, 0);
    assert.equal(timed.at(-1)!.narration.endSeconds, 24.07);
    for (let i = 1; i < timed.length; i += 1) assert.equal(timed[i]!.narration.startSeconds, timed[i - 1]!.narration.endSeconds);
});

test("finalizer assigns IDs and reconstructs exact canonical narration", () => {
    const core = finalizeAssetPlan(draft(), sections, 24);
    assert.deepEqual(core.scenes.map((s) => s.id), ["scene-1", "scene-2", "scene-3"]);
    assert.equal(core.scenes[0]!.narration.text, sections[0]!.text);
    const persisted = { version: 1, bindings: { voiceQaStageRunId: "qa", voiceGenerationStageRunId: "voice", scriptGenerationStageRunId: "script", topicCandidateId: null }, ...core, creativeContext: { topic: "QR", visualPotential: null } };
    assert.doesNotThrow(() => AssetPlanningOutputSchema.parse(persisted));
});

test("shared final-output assembler owns version and satisfies the persisted output schema", () => {
    const core = finalizeAssetPlan(draft(), sections, 24);
    const output = assembleAssetPlanningOutput({
        core,
        bindings: { voiceQaStageRunId: "qa", voiceGenerationStageRunId: "voice", scriptGenerationStageRunId: "script", topicCandidateId: null },
        creativeContext: { topic: "QR", visualPotential: null },
    });
    assert.equal(output.version, 1);
    assert.doesNotThrow(() => AssetPlanningOutputSchema.parse(output));
    assert.equal("version" in draft(), false);
});

test("local queries become null, while required queries fail", () => {
    const core = finalizeAssetPlan(draft([scene(["hook"], "typography", "none"), scene(["body"]), scene(["closing"])]), sections, 24);
    assert.equal(core.scenes[0]!.acquisition.query, null);
    assert.throws(() => finalizeAssetPlan(draft([scene(["hook"], "stock_image", "stock_search"), scene(["body"]), scene(["closing"])]), sections, 24), /3-10 words/);
    assert.throws(() => finalizeAssetPlan(draft([scene(["hook"], "generated_image", "generate"), scene(["body"]), scene(["closing"])]), sections, 24), /prompt is missing/);
});

test("bounded creative regeneration retries and does not retry invariants", async () => {
    let calls = 0;
    const invalid = draft([scene(["hook"]), scene(["body"]), { ...scene(["closing"]), onScreenText: [{ text: "30%", role: "number" as const, emphasis: "strong" as const }] }]);
    const result = await generateAndFinalizeAssetPlan({ topic: "QR", visualPotential: null, premise: null, topicArea: null, editorialFormat: null, viewerValue: null, durationSeconds: 24, narration: "", sections }, async () => ++calls === 1 ? invalid : draft());
    assert.equal(result.generationAttempts, 2);
    assert.equal(result.rejectedAttemptReasons.length, 1);
    assert.throws(() => finalizeAssetPlan({ scenes: [scene(["missing"])] }, sections, 24), /Unknown script section/);
});

test("approved QR narration rejects a long overlay, then repairs only visual labels without changing narration or captions", async () => {
    const approvedNarration = approvedQrSections.map((section) => section.text).join(" ");
    const baseInput = { topic: "Why QR Codes Can Still Work When Partially Damaged", visualPotential: null, premise: null, topicArea: null, editorialFormat: null, viewerValue: null, durationSeconds: 21.075, narration: approvedNarration, sections: approvedQrSections };
    const longOverlayDraft = draft(approvedQrSections.map((section) => ({
        ...scene([section.id]),
        onScreenText: section.id === "hook" ? [{ text: section.text, role: "hook" as const, emphasis: "strong" as const }] : [],
    })));

    // This reproduces the persisted validator error's class. The historical raw overlay itself was not persisted.
    assert.throws(() => finalizeAssetPlan(longOverlayDraft, approvedQrSections, 21.075), /Scene scene-1 on-screen text is too long/);

    let calls = 0;
    let repairFeedback = "";
    const correctedLabels: Record<string, string[]> = {
        hook: ["Damaged QR code?"],
        "body-1": ["Reed-Solomon code"],
        "body-2": ["Four error-correction levels"],
        closing: ["Capability is the key word"],
    };
    const result = await generateAndFinalizeAssetPlan(baseInput, async (input) => {
        calls += 1;
        if (calls === 1) return longOverlayDraft;
        repairFeedback = input.correctionFeedback ?? "";
        return draft(approvedQrSections.map((section) => ({
            ...scene([section.id]),
            onScreenText: correctedLabels[section.id]!.map((text, index) => ({ text, role: index === 0 && section.id === "hook" ? "hook" as const : "label" as const, emphasis: "strong" as const })),
        })));
    });

    assert.equal(calls, 2);
    assert.match(repairFeedback, /scene-1/);
    assert.match(repairFeedback, new RegExp(`${ASSET_OVERLAY_MAX_WORDS}-word`));
    assert.match(repairFeedback, /change only that scene's onScreenText/);
    assert.match(repairFeedback, /Do not copy a narration sentence/);
    assert.match(repairFeedback, /Do not .*rewrite narration/);
    assert.equal(ASSET_OVERLAY_MAX_WORDS, 6);
    assert.deepEqual(result.core.scenes.map((planned) => planned.narration.sectionIds), approvedQrSections.map((section) => [section.id]));
    assert.deepEqual(result.core.scenes.map((planned) => planned.narration.text), approvedQrSections.map((section) => section.text));
    assert.equal(result.core.scenes.map((planned) => planned.narration.text).join(" "), approvedNarration);
    assert.ok(result.core.scenes.every((planned) => planned.onScreenText.flatMap((entry) => entry.text.trim().split(/\s+/u)).length <= ASSET_OVERLAY_MAX_WORDS));
    assert.deepEqual(result.core.scenes.map((planned) => planned.onScreenText.map((entry) => entry.text)), Object.values(correctedLabels));

    const persisted = assembleAssetPlanningOutput({ core: result.core, bindings: { voiceQaStageRunId: "qa", voiceGenerationStageRunId: "voice", scriptGenerationStageRunId: "script", topicCandidateId: null }, creativeContext: { topic: baseInput.topic, visualPotential: null } });
    assert.doesNotThrow(() => AssetPlanningOutputSchema.parse(persisted));
    const specs = result.core.scenes.map((planned) => buildLocalGraphicSceneSpec(planned, result.core.video, 72));
    const srt = captionsSrt(specs);
    for (const section of approvedQrSections) assert.ok(srt.includes(section.text));
    assert.equal(specs.map((spec) => spec.narration.text).join(" "), approvedNarration);
});

test("three creative failures exhaust attempts without accepting output", async () => {
    let calls = 0;
    await assert.rejects(() => generateAndFinalizeAssetPlan({ topic: "QR", visualPotential: null, premise: null, topicArea: null, editorialFormat: null, viewerValue: null, durationSeconds: 24, narration: "", sections }, async () => { calls += 1; return draft([scene(["hook"]), scene(["body"]), { ...scene(["closing"]), onScreenText: [{ text: "30%", role: "number" as const, emphasis: "strong" as const }] }]); }), /unsupported numeric overlay/);
    assert.equal(calls, 3);
});

test("numeric overlays are grounded and unsupported values fail", () => {
    const validDraft = draft([scene(["hook"]), { ...scene(["body"]), onScreenText: [{ text: "7%", role: "number", emphasis: "strong" }] }, scene(["closing"]) ]);
    const bodySections = [{ id: "hook", text: "What if a QR code were damaged?" }, { id: "body", text: "About 7% can be recovered." }, ...sections.slice(2)];
    assert.doesNotThrow(() => finalizeAssetPlan(validDraft, bodySections, 24));
    const invalid = { ...validDraft, scenes: validDraft.scenes.map((s, i) => i === 1 ? { ...s, onScreenText: [{ text: "30%", role: "number" as const, emphasis: "strong" as const }] } : s) };
    assert.throws(() => finalizeAssetPlan(invalid, bodySections, 24), /unsupported numeric overlay/);
});

test("canonical ordering, coverage, and acquisition compatibility remain strict", () => {
    assert.throws(() => finalizeAssetPlan(draft([scene(["body"]), scene(["hook"]), scene(["closing"]) ]), sections, 24), /reorder/);
    const core = finalizeAssetPlan(draft(), sections, 24);
    assert.throws(() => validateAssetPlan({ version: 1, bindings: { voiceQaStageRunId: "qa", voiceGenerationStageRunId: "voice", scriptGenerationStageRunId: "script", topicCandidateId: null }, ...core, creativeContext: { topic: "QR", visualPotential: null }, scenes: [{ ...core.scenes[0]!, visual: { ...core.scenes[0]!.visual, type: "stock_image" as const }, acquisition: { strategy: "local_graphic" as const, query: null, fallbackStrategy: "local" } }, ...core.scenes.slice(1)] }, sections, 24), /acquisition strategy/);
    assert.equal(buildCanonicalNarration(["hook", "body"], new Map(sections.map((s) => [s.id, s]))), `${sections[0]!.text} ${sections[1]!.text}`);
});

test("malformed local ideation source context is optional", async () => {
    const { parseVisualContext } = await import("../core/run-asset-planning-stage.js");
    assert.equal(parseVisualContext("local_llm_ideation", "not-json").visualPotential, null);
    assert.equal(parseVisualContext("manual", null).visualPotential, null);
    assert.equal(parseVisualContext("local_llm_ideation", JSON.stringify({ visualPotential: "abstract grid" })).visualPotential, "abstract grid");
});

test("empty canonical closing is filtered and not required for scene coverage", () => {
    const withEmptyClosing = [...sections, { id: "empty-closing", text: "" }];
    assert.deepEqual(getPlannableScriptSections(withEmptyClosing).map((section) => section.id), ["hook", "body", "closing"]);
    const core = finalizeAssetPlan(draft(), withEmptyClosing, 24);
    assert.equal(core.scenes.every((scene) => scene.narration.text.trim().length > 0), true);
    assert.doesNotThrow(() => assertCanonicalFullNarration(`${sections.map((section) => section.text).join(" ")}`, withEmptyClosing));
    assert.throws(() => finalizeAssetPlan({ scenes: [scene(["empty-closing"])] }, withEmptyClosing, 24), /not plannable because narration is empty/);
});

test("empty sections cannot create zero-weight scenes and non-empty sections remain uniquely owned", () => {
    assert.throws(() => allocateSceneTiming([{ id: "scene-1", narration: { sectionIds: ["empty"], text: "", startSeconds: 0, endSeconds: 1, durationSeconds: 1 }, purpose: "empty", visual: { type: "motion_graphic", description: "abstract", composition: "center", motion: "fade_in" }, onScreenText: [], acquisition: { strategy: "local_graphic", query: null, fallbackStrategy: "typography" } }], 24), /positive word weight/);
    const withEmptyClosing = [...sections, { id: "empty-closing", text: "" }];
    const core = finalizeAssetPlan(draft(), withEmptyClosing, 24);
    assert.throws(() => validateAssetPlan({ version: 1, bindings: { voiceQaStageRunId: "qa", voiceGenerationStageRunId: "voice", scriptGenerationStageRunId: "script", topicCandidateId: null }, ...core, creativeContext: { topic: "QR", visualPotential: null }, scenes: [core.scenes[0]!, { ...core.scenes[0]!, id: "scene-duplicate" }, ...core.scenes.slice(1)] }, withEmptyClosing, 24), /bound to multiple scenes/);
});
