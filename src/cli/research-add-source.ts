import { openDatabase } from "../db/database.js";

import {
    fetchResearchSource,
} from "../core/research-source.js";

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

async function main(): Promise<void> {
    const jobId =
        getArg("--id");

    const url =
        getArg("--url");

    if (!jobId) {
        console.error(
            "Missing required argument: --id",
        );

        process.exitCode = 1;
        return;
    }

    if (!url) {
        console.error(
            "Missing required argument: --url",
        );

        process.exitCode = 1;
        return;
    }

    const db =
        openDatabase();

    try {
        const result =
            await fetchResearchSource(
                db,
                jobId,
                url,
            );

        console.log(
            "\nResearch Source Added\n",
        );

        console.log(
            `ID: ${result.id}`,
        );

        console.log(
            `Title: ${result.title ?? "unknown"}`,
        );

        console.log(
            `URL: ${result.url}`,
        );

        console.log(
            `HTTP: ${result.httpStatus}`,
        );

        console.log(
            `Readable text: ${result.contentLength} chars`,
        );

        console.log(
            `SHA-256: ${result.sha256}`,
        );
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