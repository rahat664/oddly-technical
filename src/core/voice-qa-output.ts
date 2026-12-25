import { z } from "zod";

export const VoiceQaOutputSchema = z.object({
    version: z.literal(1),
    bindings: z.object({ voiceGenerationStageRunId:z.string().min(1), voiceArtifactId:z.string().min(1), scriptGenerationStageRunId:z.string().min(1), scriptApprovalStageRunId:z.string().min(1) }).strict(),
    transcription: z.object({ provider:z.literal("whisper.cpp"), model:z.string().min(1), language:z.literal("en"), transcriptArtifactId:z.string().min(1), transcriptSha256:z.string().regex(/^[a-f0-9]{64}$/), wordCount:z.number().int().nonnegative() }).strict(),
    comparison: z.object({ referenceTextSha256:z.string().regex(/^[a-f0-9]{64}$/), normalizedReferenceSha256:z.string().regex(/^[a-f0-9]{64}$/), normalizedTranscriptSha256:z.string().regex(/^[a-f0-9]{64}$/), substitutions:z.number().int().nonnegative(), deletions:z.number().int().nonnegative(), insertions:z.number().int().nonnegative(), editDistance:z.number().int().nonnegative(), referenceWordCount:z.number().int().nonnegative(), transcriptWordCount:z.number().int().nonnegative(), wer:z.number().finite().min(0), tokenRecall:z.number().finite().min(0).max(1), matchedReferenceTokens:z.array(z.string()), referenceTokenCount:z.number().int().nonnegative(), expectedNumericFacts:z.array(z.string()), matchedNumericFacts:z.array(z.string()), missingNumericFacts:z.array(z.string()), numericFactRecall:z.number().finite().min(0).max(1), expectedAcronyms:z.array(z.string()), matchedAcronyms:z.array(z.string()), missingAcronyms:z.array(z.string()), acronymRecall:z.number().finite().min(0).max(1) }).strict(),
    audio: z.object({ durationSeconds:z.number().finite().positive(), speechRateWpm:z.number().finite().positive(), sampleRateHz:z.number().int().positive(), channels:z.number().int().positive(), sha256:z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    gate: z.object({ passed:z.boolean(), blockers:z.array(z.string()) }).strict(),
}).strict();
export type VoiceQaOutput = z.infer<typeof VoiceQaOutputSchema>;
