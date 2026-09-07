import {
    JobStatusSchema,
} from "../core/job.js";

import {
    JobTransitionError,
} from "../core/job-state.js";

import {
    openDatabase,
} from "../db/database.js";

import {
    transitionJob,
} from "../db/jobs.js";

function getArg(
    name: string,
): string | undefined {
    const index =
        process.argv.indexOf(name);

    if (index === -1) {
        return undefined;
    }

    const value =
        process.argv[index + 1];

    if (
        value === undefined ||
        value.startsWith("--")
    ) {
        return undefined;
    }

    return value;
}

function main(): void {
    const jobId =
        getArg("--id");

    const statusArg =
        getArg("--status");

    const stageArg =
        getArg("--stage");

    if (!jobId) {
        console.error(
            "Missing required argument: --id",
        );

        process.exitCode = 1;
        return;
    }

    if (!statusArg) {
        console.error(
            "Missing required argument: --status",
        );

        process.exitCode = 1;
        return;
    }

    const parsedStatus =
        JobStatusSchema.safeParse(
            statusArg,
        );

    if (!parsedStatus.success) {
        console.error(
            "Invalid status.",
        );

        console.error(
            "Allowed values: created, running, waiting_approval, completed, failed, cancelled",
        );

        process.exitCode = 1;
        return;
    }

    const db = openDatabase();

    try {
        const job = transitionJob(
            db,
            {
                jobId,

                targetStatus:
                parsedStatus.data,

                ...(stageArg !== undefined
                    ? { currentStage: stageArg }
                    : {}),
            },
        );

        console.log(
            "\nJob Transition Successful\n",
        );

        console.log(
            `ID: ${job.id}`,
        );

        console.log(
            `Status: ${job.status}`,
        );

        console.log(
            `Stage: ${job.current_stage ?? "none"}`,
        );

        console.log(
            `Updated: ${job.updated_at}`,
        );
    } catch (error) {
        if (
            error instanceof
            JobTransitionError
        ) {
            console.error(
                `Blocked: ${error.message}`,
            );

            process.exitCode = 1;
            return;
        }

        const message =
            error instanceof Error
                ? error.message
                : String(error);

        console.error(message);

        process.exitCode = 1;
    } finally {
        db.close();
    }
}

main();