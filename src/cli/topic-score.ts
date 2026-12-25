import {
    evaluateTopicConcept,
} from "../core/evaluate-topic-concept.js";

function getArg(
    name: string,
): string | undefined {
    const index =
        process.argv.indexOf(
            name,
        );

    if (
        index === -1
    ) {
        return undefined;
    }

    const value =
        process.argv[
        index + 1
            ];

    if (
        !value ||
        value.startsWith(
            "--",
        )
    ) {
        return undefined;
    }

    return value;
}

async function main():
    Promise<void> {
    const topic =
        getArg(
            "--topic",
        );

    if (!topic) {
        throw new Error(
            'Usage: pnpm topic:score --topic "Your topic"',
        );
    }

    const result =
        await evaluateTopicConcept(
            topic,
        );

    const e =
        result.evaluation;

    console.log(
        "\nOddly Technical Topic Score\n",
    );

    console.log(
        `Topic: ${e.topic}`,
    );

    console.log(
        `Score: ${e.score}/100`,
    );

    console.log(
        `Before penalties: ${e.weightedScoreBeforePenalties}`,
    );

    console.log(
        `Penalties: ${e.penaltyTotal}`,
    );

    console.log(
        `Editorial gate: ${e.editorialPassed ? "PASS" : "FAIL"}`,
    );

    console.log(
        `Approved: ${e.approved}`,
    );

    console.log(
        `Confidence: ${e.confidence}%`,
    );

    console.log(
        `Angle: ${e.angle}`,
    );

    console.log(
        `Curiosity gap: ${e.curiosityGap}`,
    );

    console.log(
        `Why now: ${e.whyNow}`,
    );

    console.log(
        `Estimated duration: ${e.estimatedDurationSeconds}s`,
    );

    console.log(
        "\nDimensions:",
    );

    for (
        const [
            name,
            score,
        ] of Object.entries(
        e.dimensions,
    )
        ) {
        console.log(
            `  ${name}: ${score}`,
        );
    }

    if (
        e.penalties.length >
        0
    ) {
        console.log(
            "\nApplied penalties:",
        );

        for (
            const penalty of
            e.penalties
            ) {
            console.log(
                `  ${penalty.code}: ${penalty.reason}`,
            );
        }
    }

    console.log(
        "\nReasons:",
    );

    for (
        const reason of
        e.reasons
        ) {
        console.log(
            `  - ${reason}`,
        );
    }

    if (
        result
            .generationTokensPerSecond !==
        null
    ) {
        console.log(
            `\nGeneration: ${result.generationTokensPerSecond.toFixed(2)} t/s`,
        );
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