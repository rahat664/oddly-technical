import {
    topicLexicalSimilarity,
} from "../core/topic-normalization.js";

import {
    compareTopicSemantics,
} from "../core/topic-semantic-history.js";

function getArg(
    name: string,
): string {
    const index =
        process.argv.indexOf(
            name,
        );

    const value =
        process.argv[
        index + 1
            ];

    if (
        index === -1 ||
        !value
    ) {
        throw new Error(
            `Missing argument: ${name}`,
        );
    }

    return value;
}

async function main():
    Promise<void> {
    const current =
        getArg(
            "--current",
        );

    const historical =
        getArg(
            "--historical",
        );

    const lexical =
        topicLexicalSimilarity(
            current,
            historical,
        );

    const semantic =
        await compareTopicSemantics(
            current,
            historical,
        );

    console.log(
        "\nSemantic Topic Check\n",
    );

    console.log(
        `Current: ${current}`,
    );

    console.log(
        `Historical: ${historical}`,
    );

    console.log(
        `Lexical similarity: ${lexical.toFixed(3)}`,
    );

    console.log(
        `Same core topic: ${semantic.sameCoreTopic}`,
    );

    console.log(
        `Confidence: ${semantic.confidence}%`,
    );

    console.log(
        `Reason: ${semantic.reason}`,
    );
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