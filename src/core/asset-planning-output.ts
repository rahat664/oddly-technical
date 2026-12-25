import { z } from "zod";
import { SceneMotionPolicySchema, StoredSceneMotionSchema } from "./scene-motion-policy.js";

export const AssetVisualTypeSchema = z.enum(["motion_graphic", "diagram", "typography", "stock_video", "stock_image", "generated_image", "icon_animation"]);
export const AssetAcquisitionStrategySchema = z.enum(["generate", "stock_search", "local_graphic", "none"]);

export const AssetPlanningDraftSceneSchema = z.object({
    sectionIds: z.array(z.string().min(1)).min(1),
    purpose: z.string().min(1).max(400),
    visual: z.object({
        type: AssetVisualTypeSchema,
        description: z.string().min(1).max(1200),
        composition: z.string().min(1).max(1200),
        motion: SceneMotionPolicySchema,
    }).strict(),
    onScreenText: z.array(z.object({
        text: z.string().min(1).max(160),
        role: z.enum(["hook", "label", "number", "keyword"]),
        emphasis: z.enum(["normal", "strong"]),
    }).strict()).max(8),
    acquisition: z.object({
        query: z.string().max(500),
        fallbackStrategy: z.string().min(1).max(500),
    }).strict(),
}).strict();

export const AssetPlanningDraftSchema = z.object({ scenes: z.array(AssetPlanningDraftSceneSchema).min(1).max(12) }).strict();

export type AssetPlanningDraft = z.infer<typeof AssetPlanningDraftSchema>;

// Keep this grammar deliberately small: llama.cpp accepts these primitives reliably.
export const ASSET_PLANNING_DRAFT_TRANSPORT_SCHEMA = {
    type: "object",
    properties: {
        scenes: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    sectionIds: { type: "array", items: { type: "string" } },
                    purpose: { type: "string" },
                    visual: {
                        type: "object",
                        properties: {
                            type: { type: "string", enum: ["motion_graphic", "diagram", "typography", "stock_video", "stock_image", "generated_image", "icon_animation"] },
                            description: { type: "string" },
                            composition: { type: "string" },
                            motion: { type: "string", enum: ["none", "fade_in", "slide_in"] },
                        },
                        required: ["type", "description", "composition", "motion"],
                        additionalProperties: false,
                    },
                    onScreenText: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: { text: { type: "string" }, role: { type: "string", enum: ["hook", "label", "number", "keyword"] }, emphasis: { type: "string", enum: ["normal", "strong"] } },
                            required: ["text", "role", "emphasis"],
                            additionalProperties: false,
                        },
                    },
                    acquisition: {
                        type: "object",
                        properties: { query: { type: "string" }, fallbackStrategy: { type: "string" } },
                        required: ["query", "fallbackStrategy"],
                        additionalProperties: false,
                    },
                },
                required: ["sectionIds", "purpose", "visual", "onScreenText", "acquisition"],
                additionalProperties: false,
            },
        },
    },
    required: ["scenes"],
    additionalProperties: false,
} as const;

export const AssetPlanSectionSchema = z.object({
    id: z.string().min(1),
    narration: z.object({
        sectionIds: z.array(z.string().min(1)).min(1),
        text: z.string().min(1),
        startSeconds: z.number().finite().nonnegative(),
        endSeconds: z.number().finite().positive(),
        durationSeconds: z.number().finite().positive(),
    }).strict(),
    purpose: z.string().min(1).max(400),
    visual: z.object({
        type: AssetVisualTypeSchema,
        description: z.string().min(1).max(1200),
        composition: z.string().min(1).max(1200),
        motion: StoredSceneMotionSchema,
    }).strict(),
    onScreenText: z.array(z.object({
        text: z.string().min(1).max(160),
        role: z.enum(["hook", "label", "number", "keyword"]),
        emphasis: z.enum(["normal", "strong"]),
    }).strict()).max(8),
    acquisition: z.object({
        strategy: AssetAcquisitionStrategySchema,
        query: z.string().max(500).nullable(),
        fallbackStrategy: z.string().min(1).max(500),
    }).strict(),
}).strict();

export const AssetPlanningOutputSchema = z.object({
    version: z.literal(1),
    bindings: z.object({
        voiceQaStageRunId: z.string().min(1),
        voiceGenerationStageRunId: z.string().min(1),
        scriptGenerationStageRunId: z.string().min(1),
        topicCandidateId: z.string().min(1).nullable(),
    }).strict(),
    video: z.object({
        format: z.literal("short"),
        aspectRatio: z.literal("9:16"),
        width: z.literal(1080),
        height: z.literal(1920),
        durationSeconds: z.number().finite().positive(),
        fps: z.literal(30),
    }).strict(),
    creativeContext: z.object({
        topic: z.string().min(1),
        visualPotential: z.string().max(2000).nullable(),
    }).strict(),
    scenes: z.array(AssetPlanSectionSchema).min(1).max(12),
}).strict();

export type AssetPlanningOutput = z.infer<typeof AssetPlanningOutputSchema>;
export type AssetPlanScene = z.infer<typeof AssetPlanSectionSchema>;
