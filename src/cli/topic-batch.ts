import {
    openDatabase,
} from "../db/database.js";

import {
    runTopicCandidateBatch,
} from "../core/topic-candidate-batch.js";

function getArgs(
    name: string,
): string[] {
    const values:
        string[] = [];

    for (
        let index = 0;
        index <
        process.argv.length;
        index += 1
    ) {
        if (
            process.argv[index] !==
            name
        ) {
            continue;
        }

        const value =
            process.argv[
            index + 1
                ];

        if (
            value &&
            !value.startsWith(
                "--",
            )
        ) {
            values.push(
                value,
            );
        }
    }

    return values;
}

async function main():
    Promise<void> {
    const topics =
        getArgs(
            "--topic",
        );

    if (
        topics.length ===
        0
    ) {
        throw new Error(
            'Usage: pnpm run topic:batch -- --topic "Topic 1" --topic "Topic 2"',
        );
    }

    const db =
        openDatabase();

    try {
        console.log(
            `\nEvaluating ${topics.length} candidate(s)...`,
        );

        const result =
            await runTopicCandidateBatch(
                db,
                {
                    topics,

                    sourceKind:
                        "manual_batch",

                    comparativeRanking:
                        true,
                },
            );

        console.log(
            `\nBatch: ${result.batchId}`,
        );

        console.log(
            `Evaluated: ${result.evaluatedCount}`,
        );

        console.log(
            `Rejected: ${result.rejectedCount}`,
        );

        console.log(
            `Exact duplicates skipped: ${result.exactDuplicatesRejected}`,
        );

        console.log(
            "\nCandidates:\n",
        );

        const ordered =
            [...result.candidates]
                .sort(
                    (
                        first,
                        second,
                    ) =>
                        (second.score ??
                            -1) -
                        (first.score ??
                            -1),
                );

        for (
            const candidate of
            ordered
            ) {
            console.log(
                [
                    candidate.status
                        .toUpperCase(),

                    candidate.score ===
                    null
                        ? "score=n/a"
                        : `score=${candidate.score}`,

                    `confidence=${candidate.confidence ?? "n/a"}`,

                    candidate.historyPenalty !==
                    0
                        ? `history=${candidate.historyPenalty}`
                        : null,

                    candidate.duplicateKind
                        ? `duplicate=${candidate.duplicateKind}`
                        : null,

                    candidate.duplicateMethod
                        ? `method=${candidate.duplicateMethod}`
                        : null,

                    candidate.topic,
                ]
                    .filter(
                        (
                            value,
                        ) =>
                            value !==
                            null,
                    )
                    .join(
                        " | ",
                    ),
            );
        }

        console.log(
            `Comparative ranking: ${
                result.comparativeRankingUsed
                    ? "USED"
                    : "NOT USED"
            }`,
        );

        if (
            result
                .comparativeRankingConfidence !==
            null
        ) {
            console.log(
                `Comparative confidence: ${result.comparativeRankingConfidence}%`,
            );
        }

        if (
            result
                .comparativeRankingError
        ) {
            console.log(
                `Comparative fallback: ${result.comparativeRankingError}`,
            );
        }

        console.log(
            "\nShortlist:\n",
        );

        if (
            result.shortlisted.length ===
            0
        ) {
            console.log(
                "No candidate passed the shortlist gate.",
            );
        } else {
            for (
                const item of
                result.shortlisted
                ) {
                console.log(
                    `#${item.rank} ${item.candidate.score}/100 | ${item.candidate.topic}`,
                );
            }
        }
    } finally {
        db.close();
    }
}

main().catch(
    (
        error: unknown,
    ) => {
        console.error(
            error instanceof Error
                ? error.message
                : String(error),
        );

        process.exitCode =
            1;
    },
);