import { openDatabase } from "../db/database.js";

import {
    decideCurrentApproval,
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
    const jobId =
        getArg("--id");

    const decision =
        getArg("--decision");

    const note =
        getArg("--note");

    if (!jobId) {
        console.error(
            "Missing required argument: --id",
        );

        process.exitCode = 1;
        return;
    }

    if (
        decision !== "approved" &&
        decision !== "rejected"
    ) {
        console.error(
            'Use --decision "approved" or "rejected".',
        );

        process.exitCode = 1;
        return;
    }

    const db = openDatabase();

    try {
        decideCurrentApproval(
            db,
            jobId,
            decision,
            note,
        );

        console.log(
            "\nApproval Recorded\n",
        );

        console.log(
            `Job: ${jobId}`,
        );

        console.log(
            `Decision: ${decision}`,
        );

        if (note) {
            console.log(
                `Note: ${note}`,
            );
        }
    } catch (error) {
        console.error(
            error instanceof Error
                ? error.message
                : String(error),
        );

        process.exitCode = 1;
    } finally {
        db.close();
    }
}

main();