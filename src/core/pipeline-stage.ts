import { z } from "zod";

export const PipelineStageSchema = z.enum([
    "topic_evaluation",
    "topic_approval",
    "research",
    "research_validation",
    "script_generation",
    "script_approval",
    "voice_generation",
    "voice_qa",
    "asset_planning",
    "asset_acquisition",
    "render",
    "render_qa",
    "final_approval",
]);

export type PipelineStage = z.infer<
    typeof PipelineStageSchema
>;

export const INITIAL_PIPELINE_STAGE: PipelineStage =
    "topic_evaluation";

export const PIPELINE_STAGE_TRANSITIONS: Record<
    PipelineStage,
    readonly PipelineStage[]
> = {
    topic_evaluation: ["topic_approval"],
    topic_approval: ["research"],

    research: ["research_validation"],
    research_validation: ["script_generation"],

    script_generation: ["script_approval"],
    script_approval: ["voice_generation"],

    voice_generation: ["voice_qa"],
    voice_qa: ["asset_planning"],

    asset_planning: ["asset_acquisition"],
    asset_acquisition: ["render"],

    render: ["render_qa"],
    render_qa: ["final_approval"],

    final_approval: [],
};

const APPROVAL_STAGES =
    new Set<PipelineStage>([
        "topic_approval",
        "script_approval",
        "final_approval",
    ]);

export class PipelineStageTransitionError extends Error {
    constructor(
        public readonly from: PipelineStage,
        public readonly to: PipelineStage,
    ) {
        super(
            `Illegal pipeline stage transition: ${from} -> ${to}`,
        );

        this.name =
            "PipelineStageTransitionError";
    }
}

export function isApprovalStage(
    stage: PipelineStage,
): boolean {
    return APPROVAL_STAGES.has(stage);
}

export function getNextStage(
    stage: PipelineStage,
): PipelineStage | null {
    const next =
        PIPELINE_STAGE_TRANSITIONS[stage];

    if (next.length === 0) {
        return null;
    }

    if (next.length !== 1) {
        throw new Error(
            `Stage ${stage} has ambiguous next stages`,
        );
    }

    return next[0] ?? null;
}

export function assertStageTransition(
    from: PipelineStage,
    to: PipelineStage,
): void {
    if (
        !PIPELINE_STAGE_TRANSITIONS[
            from
            ].includes(to)
    ) {
        throw new PipelineStageTransitionError(
            from,
            to,
        );
    }
}