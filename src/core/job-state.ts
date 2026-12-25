import type { JobStatus } from "./job.js";

export const JOB_TRANSITIONS: Record<
    JobStatus,
    readonly JobStatus[]
> = {
    created: [
        "running",
        "cancelled",
    ],

    running: [
        "waiting_approval",
        "completed",
        "failed",
        "cancelled",
    ],

    waiting_approval: [
        "running",
        "completed",
        "failed",
        "cancelled",
    ],

    failed: [
        "running",
        "waiting_approval",
        "cancelled",
    ],

    completed: [],

    cancelled: [],
};

export class JobTransitionError extends Error {
    constructor(
        public readonly from: JobStatus,
        public readonly to: JobStatus,
    ) {
        super(
            `Illegal job transition: ${from} -> ${to}`,
        );

        this.name = "JobTransitionError";
    }
}

export function canTransitionJob(
    from: JobStatus,
    to: JobStatus,
): boolean {
    return JOB_TRANSITIONS[from].includes(to);
}

export function assertJobTransition(
    from: JobStatus,
    to: JobStatus,
): void {
    if (!canTransitionJob(from, to)) {
        throw new JobTransitionError(
            from,
            to,
        );
    }
}