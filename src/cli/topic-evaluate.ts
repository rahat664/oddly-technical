import {
    openDatabase,
} from "../db/database.js";

import {
    evaluateCurrentTopic,
} from "../core/evaluate-topic.js";

function getArg(
    name: string,
): string | undefined {
    const index =
        process.argv.indexOf(name);

    if (
        index === -1
    ) {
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

    if (!jobId) {
        console.error(
            "Missing required argument: --id",
        );

        process.exitCode = 1;
        return;
    }

    const db =
        openDatabase();

    try {
        const result =
            await evaluateCurrentTopic(
                db,
                jobId,
            );

        console.log(
            "\nTopic Evaluation Complete\n",
        );

        console.log(
            `Topic: ${result.evaluation.topic}`,
        );

        console.log(
            `Score: ${result.evaluation.score}/100`,
        );

        console.log(
            `Weighted before penalties: ${result.evaluation.weightedScoreBeforePenalties}/100`,
        );

        console.log(
            `Penalty total: ${result.evaluation.penaltyTotal}`,
        );

        console.log(
            `Approval threshold: ${result.evaluation.approvalThreshold}`,
        );

        console.log(
            `Editorial gate: ${result.evaluation.editorialPassed ? "PASS" : "FAIL"}`,
        );

        console.log(
            `Approved: ${result.evaluation.approved}`,
        );

        console.log(
            `Confidence: ${result.evaluation.confidence}%`,
        );

        console.log(
            `Angle: ${result.evaluation.angle}`,
        );

        console.log(
            `Curiosity gap: ${result.evaluation.curiosityGap}`,
        );

        console.log(
            `Why now: ${result.evaluation.whyNow}`,
        );

        console.log(
            `Estimated duration: ${result.evaluation.estimatedDurationSeconds}s`,
        );

        console.log(
            "\nDimensions:",
        );

        for (
            const [
                dimension,
                score,
            ] of Object.entries(
            result.evaluation.dimensions,
        )
            ) {
            console.log(
                `  ${dimension}: ${score}`,
            );
        }

        if (
            result.evaluation.penalties.length >
            0
        ) {
            console.log(
                "\nPenalties:",
            );

            for (
                const penalty of
                result.evaluation.penalties
                ) {
                console.log(
                    `  - ${penalty.code}: ${penalty.reason}`,
                );
            }
        }

        console.log(
            "\nReasons:",
        );

        for (
            const reason of
            result.evaluation.reasons
            ) {
            console.log(
                `  - ${reason}`,
            );
        }

        console.log(
            `Approved by evaluator: ${result.evaluation.approved}`,
        );

        console.log(
            "Reasons:",
        );

        for (
            const reason of
            result.evaluation.reasons
            ) {
            console.log(
                `  - ${reason}`,
            );
        }

        if (
            result.generationTokensPerSecond !==
            null
        ) {
            console.log(
                `Generation: ${result.generationTokensPerSecond.toFixed(2)} t/s`,
            );
        }

        console.log(
            "\nPipeline moved to: topic_approval",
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