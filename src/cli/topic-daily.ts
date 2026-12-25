import {
    openDatabase,
} from "../db/database.js";

import {
    runDailyTopicIntelligence,
} from "../core/daily-topic-intelligence.js";

async function main():
    Promise<void> {
    const db =
        openDatabase();

    try {
        console.log(
            "\nGenerating Oddly Technical daily topics...\n",
        );

        const result =
            await runDailyTopicIntelligence(
                db,
            );

        console.log(
            `Batch: ${result.batchId}`,
        );

        console.log(`Generation rounds: ${result.generationRounds}`);
        console.log(`Total attempted: ${result.totalAttempted}`);
        console.log(`History/duplicate rejects: ${result.historyDuplicatesRejected}`);
        console.log(`Viable candidates: ${result.viableCount}`);
        console.log(`Target ${result.targetCount} reached: ${result.targetReached ? "YES" : "NO"}`);

        if (
            result
                .generationTokensPerSecond !==
            null
        ) {
            console.log(
                `Ideation generation: ${result.generationTokensPerSecond.toFixed(2)} t/s`,
            );
        }

        console.log(
            "\nGenerated ideas:\n",
        );

        for (
            const [
                index,
                idea,
            ] of
            result
                .generatedIdeas
                .entries()
            ) {
            console.log(
                `${index + 1}. ${idea.topic}`,
            );

            console.log(
                `   Area: ${idea.topicArea}`,
            );

            console.log(
                `   Format: ${idea.editorialFormat}`,
            );

            console.log(
                `   Premise: ${idea.premise}`,
            );
        }

        console.log(
            "\nEvaluated candidates:\n",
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
                        (value) =>
                            value !==
                            null,
                    )
                    .join(
                        " | ",
                    ),
            );
        }

        console.log(
            `\nComparative ranking: ${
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
                "No topic passed today's shortlist gate.",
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