import { openDatabase } from "../db/database.js";

import {
    advancePipelineStage,
} from "../db/stages.js";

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
    const jobId = getArg("--id");

    if (!jobId) {
        console.error(
            "Missing required argument: --id",
        );

        process.exitCode = 1;
        return;
    }

    const db = openDatabase();

    try {
        const job =
            advancePipelineStage(
                db,
                jobId,
            );

        console.log(
            "\nPipeline Advanced\n",
        );

        console.log(
            `Job: ${job.id}`,
        );

        console.log(
            `Status: ${job.status}`,
        );

        console.log(
            `Stage: ${job.current_stage ?? "complete"}`,
        );
    } catch (error) {
        console.error(
            `Blocked: ${
                error instanceof Error
                    ? error.message
                    : String(error)
            }`,
        );

        process.exitCode = 1;
    } finally {
        db.close();
    }
}

main();