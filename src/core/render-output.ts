import { z } from "zod";
const Ref = z
  .object({
    artifactId: z.string().min(1),
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().positive(),
  })
  .strict();
export const RenderOutputV1Schema = z
  .object({
    version: z.literal(1),
    bindings: z
      .object({
        assetAcquisitionStageRunId: z.string().min(1),
        assetPlanningStageRunId: z.string().min(1),
        voiceQaStageRunId: z.string().min(1),
        voiceGenerationStageRunId: z.string().min(1),
        scriptGenerationStageRunId: z.string().min(1),
      })
      .strict(),
    video: Ref.extend({
      width: z.literal(1080),
      height: z.literal(1920),
      fps: z.literal(30),
      durationSeconds: z.number().finite().positive(),
      videoCodec: z.string().min(1),
      audioCodec: z.string().min(1),
      pixelFormat: z.string().nullable(),
    }).strict(),
    captions: Ref.extend({ cueCount: z.number().int().positive() }).strict(),
    manifest: Ref,
    frames: z
      .array(
        Ref.extend({
          sceneId: z.string().min(1),
          width: z.literal(1080),
          height: z.literal(1920),
        }).strict(),
      )
      .min(1),
    encoder: z
      .object({
        preferred: z.string().min(1),
        used: z
          .string()
          .refine((value) => value === "h264_qsv" || value === "libx264"),
        fallbackUsed: z.boolean(),
      })
      .strict(),
  })
  .strict();
const FrameDiagnosticsSchema = z.array(z.object({
  sceneId: z.string().min(1), primitiveFamily: z.string().min(1), semanticIntents: z.array(z.string()), baseVisualSeedSha256: z.string().regex(/^[a-f0-9]{64}$/), appliedPrimitives: z.array(z.string().min(1)), primitiveMetrics: z.object({ matrixInstanceCount: z.number().int().nonnegative(), damagedModuleCount: z.number().int().nonnegative(), recoveryModuleCount: z.number().int().nonnegative(), connectorCount: z.number().int().nonnegative(), percentageEmphasisCount: z.number().int().nonnegative() }).strict().optional(),
}).strict()).min(1);
export const RenderOutputV2Schema = RenderOutputV1Schema.extend({
  version: z.literal(2),
  frameDiagnostics: FrameDiagnosticsSchema,
});
export const AnyRenderOutputSchema = z.discriminatedUnion("version", [
  RenderOutputV1Schema,
  RenderOutputV2Schema,
]);
export const RenderOutputSchema = AnyRenderOutputSchema;
export type RenderOutput = z.infer<typeof AnyRenderOutputSchema>;
