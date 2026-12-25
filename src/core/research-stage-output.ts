import { z } from "zod";

export const ResearchStageOutputSchema=z.object({
    version:z.literal(1),
    researchRunId:z.string().min(1), verificationRunId:z.string().min(1),
    evidenceReuse:z.object({sourceResearchStageRunId:z.string().min(1),sourceDiscoveryRunId:z.string().min(1),reason:z.literal("fresh_verification_over_persisted_evidence")}).strict().optional(),
    gate:z.object({passed:z.literal(true),enoughEvidenceForScript:z.literal(true),blockers:z.array(z.string()).max(0)}).strict(),
    research:z.object({sourceCount:z.number().int().nonnegative(),claimCount:z.number().int().nonnegative(),verifiedGroupIds:z.array(z.string().min(1)),removableGroupIds:z.array(z.string().min(1)),
        carriedForwardVerifiedGroupIds:z.array(z.string().min(1)).optional(),newVerifiedGroupIds:z.array(z.string().min(1)).optional(),
        carriedForwardFromResearchValidationStageRunId:z.string().min(1).optional()}).strict(),
    provenance:z.object({policyVersion:z.string().min(1).nullable(),rulesVersion:z.string().min(1).nullable()}).strict(),
    completedAt:z.string().datetime({offset:true}),
}).strict();
export type ResearchStageOutput=z.infer<typeof ResearchStageOutputSchema>;
