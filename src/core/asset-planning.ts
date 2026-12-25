import { AssetPlanningDraftSchema, AssetPlanningOutputSchema, type AssetPlanScene, type AssetPlanningDraft, type AssetPlanningOutput } from "./asset-planning-output.js";
import { loadAssetPlanningConfig } from "./asset-planning-config.js";

export type AssetPlanningErrorKind = "creative" | "invariant";
export class AssetPlanningError extends Error {
    constructor(message: string, readonly kind: AssetPlanningErrorKind, options?: { cause?: unknown }) { super(message, options); }
    get retryable(): boolean { return this.kind === "creative"; }
}
const creative = (message: string): never => { throw new AssetPlanningError(message, "creative"); };

export interface CanonicalScriptSection { id: string; text: string; }

export function getPlannableScriptSections(input: CanonicalScriptSection[] | { hook: CanonicalScriptSection; body: CanonicalScriptSection[]; closing: CanonicalScriptSection[] | CanonicalScriptSection }): CanonicalScriptSection[] {
    const all = Array.isArray(input) ? input : [input.hook, ...input.body, ...(Array.isArray(input.closing) ? input.closing : [input.closing])];
    const plannable = all.filter((section) => section.text.trim().length > 0);
    if (!plannable.length) throw new Error("Script contains no plannable non-empty sections");
    return plannable;
}

export function assertCanonicalFullNarration(fullNarration: string, sections: CanonicalScriptSection[]): void {
    const expected = getPlannableScriptSections(sections).map((section) => section.text).join(" ").replace(/\s+/gu, " ").trim();
    const actual = fullNarration.replace(/\s+/gu, " ").trim();
    if (expected !== actual) throw new Error("Approved fullNarration does not match its plannable script sections");
}

const forbidden = /\b(admin|dashboard|credential|password|private tool|proprietary|unreleased|internal interface)\b/i;
const numberToken = /(?:~|\u2248)?\d+(?:\.\d+)?\s*%?/gu;
export const ASSET_OVERLAY_MAX_WORDS = 6;

export function buildCanonicalNarration(sectionIds: string[], sections: Map<string, CanonicalScriptSection>): string {
    if (!sectionIds.length) throw new Error("Scene must bind at least one script section");
    return sectionIds.map((id) => {
        const section = sections.get(id);
        if (!section) throw new Error(`Unknown script section ID: ${id}`);
        return section.text;
    }).join(" ");
}

export function allocateSceneTiming(scenes: AssetPlanScene[], totalDurationSeconds: number): AssetPlanScene[] {
    if (!Number.isFinite(totalDurationSeconds) || totalDurationSeconds <= 0) throw new AssetPlanningError("Asset plan duration must be positive", "invariant");
    const weights = scenes.map((scene) => scene.narration.text.trim().split(/\s+/u).filter(Boolean).length);
    if (weights.some((weight) => weight <= 0)) creative("Asset plan scene narration must be non-empty with positive word weight");
    const totalWeight = weights.reduce((sum, value) => sum + value, 0);
    if (!totalWeight) creative("Asset plan narration has no words");
    let cursor = 0;
    return scenes.map((scene, index) => {
        const start = cursor;
        const duration = index === scenes.length - 1
            ? totalDurationSeconds - start
            : Math.round((totalDurationSeconds * (weights[index]! / totalWeight)) * 1000) / 1000;
        if (duration <= 0) creative("Asset plan scene duration must be positive");
        cursor = index === scenes.length - 1 ? totalDurationSeconds : Math.round((start + duration) * 1000) / 1000;
        return { ...scene, narration: { ...scene.narration, startSeconds: start, endSeconds: cursor, durationSeconds: cursor - start } };
    });
}

function overlayNumbers(text: string): string[] { return text.match(numberToken) ?? []; }
function normalizedNumber(value: string): string { return value.replace(/[≈~\s]/gu, "").toLowerCase(); }

export function validateAssetPlan(planInput: unknown, scriptSections: CanonicalScriptSection[], expectedDuration: number): AssetPlanningOutput {
    const plan = AssetPlanningOutputSchema.parse(planInput);
    const plannableSections = getPlannableScriptSections(scriptSections);
    const config = loadAssetPlanningConfig();
    if (plan.scenes.length > config.maxScenes) creative("Asset plan has too many scenes");
    const sections = new Map(plannableSections.map((section) => [section.id, section]));
    const seenSceneIds = new Set<string>();
    const covered = new Set<string>();
    for (const scene of plan.scenes) {
        if (seenSceneIds.has(scene.id)) creative(`Duplicate scene ID: ${scene.id}`);
        seenSceneIds.add(scene.id);
        for (const id of scene.narration.sectionIds) {
            if (!sections.has(id)) {
                const known = scriptSections.find((section) => section.id === id);
                if (known && known.text.trim().length === 0) creative(`Script section is not plannable because narration is empty: ${id}`);
                creative(`Unknown script section ID: ${id}`);
            }
            covered.add(id);
        }
        const canonicalText = buildCanonicalNarration(scene.narration.sectionIds, sections);
        if (scene.narration.text !== canonicalText) creative(`Scene ${scene.id} narration does not match bound script sections`);
        if (forbidden.test(`${scene.visual.description} ${scene.visual.composition} ${scene.visual.motion} ${scene.acquisition.query ?? ""}`)) creative(`Scene ${scene.id} contains a prohibited private-interface visual reference`);
        const overlayWords = scene.onScreenText.flatMap((entry) => entry.text.trim().split(/\s+/u).filter(Boolean));
        if (overlayWords.length > ASSET_OVERLAY_MAX_WORDS) creative(`Scene ${scene.id} on-screen text is too long`);
        const boundNumbers = new Set(overlayNumbers(canonicalText).map(normalizedNumber));
        for (const entry of scene.onScreenText) for (const value of overlayNumbers(entry.text)) if (!boundNumbers.has(normalizedNumber(value))) creative(`Scene ${scene.id} contains an unsupported numeric overlay`);
        const expectedStrategy = acquisitionStrategyForVisualType(scene.visual.type);
        if (scene.acquisition.strategy !== expectedStrategy) creative(`Scene ${scene.id} acquisition strategy is incompatible with its visual type`);
        if (scene.acquisition.strategy === "stock_search") {
            if (!scene.acquisition.query || scene.acquisition.query.trim().split(/\s+/u).length < 3 || scene.acquisition.query.trim().split(/\s+/u).length > 10) creative(`Scene ${scene.id} stock query must contain 3-10 words`);
        } else if (scene.acquisition.strategy === "generate" && !scene.acquisition.query?.trim()) creative(`Scene ${scene.id} generated-image prompt is missing`);
        else if ((scene.acquisition.strategy === "local_graphic" || scene.acquisition.strategy === "none") && scene.acquisition.query !== null) creative(`Scene ${scene.id} must not carry an acquisition query`);
    }
    const ownership = new Map<string, number>();
    for (const scene of plan.scenes) for (const id of scene.narration.sectionIds) ownership.set(id, (ownership.get(id) ?? 0) + 1);
    for (const section of plannableSections) {
        if (!covered.has(section.id)) creative(`Script section is not covered by asset plan: ${section.id}`);
        if (ownership.get(section.id) !== 1) creative(`Script section is bound to multiple scenes: ${section.id}`);
    }
    if (Math.abs(plan.video.durationSeconds - expectedDuration) > 0.01) throw new Error("Asset plan duration does not match voice duration");
    const ordered = [...plan.scenes].sort((a, b) => a.narration.startSeconds - b.narration.startSeconds);
    if (ordered[0]!.narration.startSeconds !== 0) throw new Error("Asset plan must start at zero");
    for (let index = 0; index < ordered.length; index += 1) {
        const scene = ordered[index]!;
        if (scene.narration.durationSeconds <= 0 || Math.abs(scene.narration.durationSeconds - (scene.narration.endSeconds - scene.narration.startSeconds)) > 0.01) throw new Error("Asset plan scene duration is invalid");
        if (index && Math.abs(scene.narration.startSeconds - ordered[index - 1]!.narration.endSeconds) > 0.01) throw new Error("Asset plan timing contains a gap or overlap");
    }
    if (Math.abs(ordered.at(-1)!.narration.endSeconds - expectedDuration) > 0.01) throw new Error("Asset plan final scene does not end at voice duration");
    return plan;
}

export type FinalizedAssetPlanCore = Pick<AssetPlanningOutput, "video" | "scenes">;

export interface AssetPlanningOutputAssemblyInput {
    core: FinalizedAssetPlanCore;
    bindings: AssetPlanningOutput["bindings"];
    creativeContext: AssetPlanningOutput["creativeContext"];
}

export function assembleAssetPlanningOutput(input: AssetPlanningOutputAssemblyInput): AssetPlanningOutput {
    return AssetPlanningOutputSchema.parse({ version: 1, ...input.core, bindings: input.bindings, creativeContext: input.creativeContext });
}

export function acquisitionStrategyForVisualType(type: AssetPlanScene["visual"]["type"]): Exclude<AssetPlanScene["acquisition"]["strategy"], "none"> {
    if (type === "stock_video" || type === "stock_image") return "stock_search";
    if (type === "generated_image") return "generate";
    return "local_graphic";
}

function normalizeAcquisition(scene: AssetPlanningDraft["scenes"][number]): AssetPlanScene["acquisition"] {
    const strategy = acquisitionStrategyForVisualType(scene.visual.type);
    const query = scene.acquisition.query.trim();
    return { strategy, query: strategy === "local_graphic" ? null : query, fallbackStrategy: scene.acquisition.fallbackStrategy.trim() };
}

export function finalizeAssetPlan(draftInput: unknown, scriptSections: CanonicalScriptSection[], expectedDuration: number): FinalizedAssetPlanCore {
    let parsed: AssetPlanningDraft;
    try { parsed = AssetPlanningDraftSchema.parse(draftInput); }
    catch (error) { throw new AssetPlanningError("Asset planning draft schema is invalid", "creative", { cause: error }); }
    const allSections = scriptSections;
    const plannableSections = getPlannableScriptSections(scriptSections);
    const sections = new Map(plannableSections.map((section) => [section.id, section]));
    const sectionOrder = new Map(plannableSections.map((section, index) => [section.id, index]));
    let previousIndex = -1;
    const canonicalScenes = parsed.scenes.map((scene, index) => {
        const indexes = scene.sectionIds.map((id) => {
            const value = sectionOrder.get(id);
            if (value === undefined) {
                const known = allSections.find((section) => section.id === id);
                if (known && known.text.trim().length === 0) throw new AssetPlanningError(`Script section is not plannable because narration is empty: ${id}`, "creative");
                throw new AssetPlanningError(`Unknown script section ID: ${id}`, "creative");
            }
            return value;
        });
        if (indexes.some((value, position) => position > 0 && value < indexes[position - 1]!)) creative(`Scene ${index + 1} binds script sections out of canonical order`);
        if (indexes[0]! < previousIndex) creative("Asset plan scenes reorder canonical narration sections");
        previousIndex = indexes.at(-1)!;
        return { id: `scene-${index + 1}`, narration: { sectionIds: scene.sectionIds, text: buildCanonicalNarration(scene.sectionIds, sections), startSeconds: 0, endSeconds: 0, durationSeconds: 0 }, purpose: scene.purpose, visual: scene.visual, onScreenText: scene.onScreenText, acquisition: normalizeAcquisition(scene) };
    });
    const timed = allocateSceneTiming(canonicalScenes, expectedDuration);
    const core: FinalizedAssetPlanCore = { video: { format: "short", aspectRatio: "9:16", width: 1080, height: 1920, durationSeconds: expectedDuration, fps: 30 }, scenes: timed };
    validateAssetPlan({ version: 1, bindings: { voiceQaStageRunId: "asset-planning-pending", voiceGenerationStageRunId: "asset-planning-pending", scriptGenerationStageRunId: "asset-planning-pending", topicCandidateId: null }, ...core, creativeContext: { topic: "asset-planning-pending", visualPotential: null } }, plannableSections, expectedDuration);
    return core;
}
