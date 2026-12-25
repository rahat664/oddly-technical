import { z } from "zod";
import { StoredSceneMotionSchema } from "./scene-motion-policy.js";

const TimingSchema = z.object({ startSeconds: z.number().finite().nonnegative(), endSeconds: z.number().finite().positive(), durationSeconds: z.number().finite().positive() }).strict();
const ArtifactRefSchema = z.object({ artifactId: z.string().min(1), path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), sizeBytes: z.number().int().positive() }).strict();
export const LocalGraphicSceneSpecSchema = z.object({
    version: z.literal(1), sceneId: z.string().min(1),
    canvas: z.object({ width: z.literal(1080), height: z.literal(1920), aspectRatio: z.literal("9:16") }).strict(),
    timing: TimingSchema,
    narration: z.object({ sectionIds: z.array(z.string().min(1)).min(1), text: z.string().min(1) }).strict(),
    visual: z.object({ type: z.enum(["motion_graphic", "diagram", "typography", "icon_animation"]), description: z.string().min(1), composition: z.string().min(1), motion: StoredSceneMotionSchema }).strict(),
    onScreenText: z.array(z.object({ text: z.string().min(1), role: z.enum(["hook", "label", "number", "keyword"]), emphasis: z.enum(["normal", "strong"]) }).strict()),
    renderIntent: z.object({ resourceType: z.literal("local_graphic"), templateFamily: z.string().min(1), animationPolicy: z.literal("plan_defined"), safeAreaPx: z.number().int().nonnegative() }).strict(),
}).strict();
export type LocalGraphicSceneSpec = z.infer<typeof LocalGraphicSceneSpecSchema>;

const VideoSchema = z.object({ format: z.literal("short"), aspectRatio: z.literal("9:16"), width: z.literal(1080), height: z.literal(1920), durationSeconds: z.number().finite().positive(), fps: z.literal(30) }).strict();
export const AssetAcquisitionOutputSchema = z.object({
    version: z.literal(1),
    bindings: z.object({ assetPlanningStageRunId: z.string().min(1), assetPlanningOutputSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    video: VideoSchema,
    manifest: ArtifactRefSchema,
    scenes: z.array(z.object({ sceneId: z.string().min(1), strategy: z.literal("local_graphic"), status: z.literal("resolved"), sceneSpec: ArtifactRefSchema }).strict()).min(1).max(12),
}).strict();
export type AssetAcquisitionOutput = z.infer<typeof AssetAcquisitionOutputSchema>;
