import { z } from "zod";

export const VoiceGenerationOutputSchema = z.object({
    version: z.literal(1),
    bindings: z.object({
        scriptGenerationStageRunId: z.string().min(1),
        scriptApprovalStageRunId: z.string().min(1),
        approvalId: z.string().min(1).optional(),
        machineDecisionId: z.string().min(1).optional(),
    }).strict(),
    provider: z.object({
        name: z.literal("kokoro"),
        packageVersion: z.string().min(1),
        voice: z.string().min(1),
        languageCode: z.string().min(1),
        speed: z.number().finite().positive(),
    }).strict(),
    narration: z.object({
        textSha256: z.string().regex(/^[a-f0-9]{64}$/),
        wordCount: z.number().int().nonnegative(),
    }).strict(),
    audio: z.object({
        artifactId: z.string().min(1),
        path: z.string().min(1),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        format: z.literal("wav"),
        sizeBytes: z.number().int().positive(),
        durationSeconds: z.number().finite().positive(),
        sampleRateHz: z.number().int().positive(),
        channels: z.number().int().positive(),
    }).strict(),
}).strict().superRefine((value,ctx)=>{if(Boolean(value.bindings.approvalId)===Boolean(value.bindings.machineDecisionId))ctx.addIssue({code:"custom",path:["bindings"],message:"Voice output must bind exactly one human approval or machine editorial decision."});});

export type VoiceGenerationOutput = z.infer<typeof VoiceGenerationOutputSchema>;
