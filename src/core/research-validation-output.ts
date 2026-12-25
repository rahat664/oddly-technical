import { z } from "zod";

const EvidenceSchema = z.object({
    text: z.string().min(1).max(12000),
    start: z.number().int().nonnegative().nullable(),
    end: z.number().int().nonnegative().nullable(),
}).strict();

const ScriptClaimSchema = z.object({
    claimId: z.string().min(1),
    groupId: z.string().min(1),
    sourceId: z.string().min(1),
    claimType: z.string().min(1),
    importance: z.number().int().min(1).max(5),
    verificationStatus: z.literal("verified"),
    evidence: EvidenceSchema,
}).strict();

export const ResearchValidationOutputSchema = z.object({
    version: z.literal(1),
    researchStageRunId: z.string().min(1),
    researchRunId: z.string().min(1),
    verificationRunId: z.string().min(1),
    validation: z.object({
        passed: z.literal(true),
        enoughEvidenceForScript: z.literal(true),
        blockers: z.array(z.string()).max(0),
    }).strict(),
    scriptEvidence: z.object({
        verifiedGroupIds: z.array(z.string().min(1)),
        excludedGroupIds: z.array(z.string().min(1)),
        claims: z.array(ScriptClaimSchema).min(1),
    }).strict(),
    provenance: z.object({
        researchPolicyVersion: z.string().min(1).nullable(),
        verificationRulesVersion: z.string().min(1).nullable(),
    }).strict(),
    validatedAt: z.string().datetime({offset: true}),
}).strict();

export type ResearchValidationOutput = z.infer<typeof ResearchValidationOutputSchema>;
