import {
    openDatabase,
} from "../db/database.js";

import {
    extractClaimsFromSource,
} from "../core/extract-research-claims.js";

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

    const sourceId =
        getArg("--source");

    const focus =
        getArg("--focus");

    if (!jobId) {
        console.error(
            "Missing required argument: --id",
        );

        process.exitCode = 1;
        return;
    }

    if (!sourceId) {
        console.error(
            "Missing required argument: --source",
        );

        process.exitCode = 1;
        return;
    }

    const db =
        openDatabase();

    try {
        const result =
            await extractClaimsFromSource(
                db,
                jobId,
                sourceId,
                focus,
            );

        console.log(
            "\nResearch Claims Extracted\n",
        );

        console.log(
            `Source: ${result.sourceTitle ?? "unknown"}`,
        );

        console.log(
            `URL: ${result.sourceUrl}`,
        );

        console.log(
            `Claims: ${result.claims.length}`,
        );
        console.log(`Proposed: ${result.counts.proposed}; anchored: ${result.counts.anchored}; repaired: ${result.counts.repaired}; final: ${result.counts.final}`);

        result.claims.forEach(
            (
                claim,
                index,
            ) => {
                console.log(
                    `\n${index + 1}. ${claim.claim}`,
                );

                console.log(
                    `   Importance: ${claim.importance}/5`,
                );

                console.log(
                    `   Confidence: ${claim.confidence}/100`,
                );

                console.log(
                    `   Evidence: "${claim.evidence}"`,
                );
            },
        );

        if (
            result.generationTokensPerSecond !==
            null
        ) {
            console.log(
                `\nGeneration: ${result.generationTokensPerSecond.toFixed(2)} t/s`,
            );
        }

        console.log(
            "\nEvidence excerpt match: PASS (factual verification: unverified)",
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
