const STOP_WORDS =
    new Set([
        "a",
        "an",
        "and",
        "any",
        "are",
        "at",
        "be",
        "been",
        "being",
        "but",
        "by",
        "can",
        "could",
        "did",
        "do",
        "does",
        "even",
        "for",
        "from",
        "how",
        "if",
        "in",
        "into",
        "is",
        "it",
        "its",
        "of",
        "on",
        "or",
        "our",
        "part",
        "some",
        "still",
        "that",
        "the",
        "their",
        "them",
        "these",
        "they",
        "this",
        "those",
        "through",
        "to",
        "under",
        "was",
        "we",
        "were",
        "what",
        "when",
        "where",
        "which",
        "who",
        "why",
        "with",
        "without",
        "would",
        "you",
        "your",
    ]);

export function normalizeTopic(
    topic: string,
): string {
    return topic
        .normalize(
            "NFKC",
        )
        .toLowerCase()
        .replaceAll(
            "&",
            " and ",
        )
        .replace(
            /['’]/gu,
            "",
        )
        .replace(
            /[^\p{L}\p{N}]+/gu,
            " ",
        )
        .replace(
            /\s+/gu,
            " ",
        )
        .trim();
}

export const SEMANTIC_PREFILTER_THRESHOLD =
    0.35;

function canonicalizeToken(
    token: string,
): string {
    let result =
        token;

    if (
        result.length > 4 &&
        result.endsWith(
            "ies",
        )
    ) {
        result =
            `${result.slice(
                0,
                -3,
            )}y`;
    } else if (
        result.length > 3 &&
        result.endsWith(
            "s",
        ) &&
        !result.endsWith(
            "ss",
        )
    ) {
        result =
            result.slice(
                0,
                -1,
            );
    }

    if (
        result.length > 5 &&
        result.endsWith(
            "ing",
        )
    ) {
        result =
            result.slice(
                0,
                -3,
            );
    } else if (
        result.length > 4 &&
        result.endsWith(
            "ed",
        )
    ) {
        result =
            result.slice(
                0,
                -2,
            );
    }

    return result;
}

function getSignificantTokens(
    topic: string,
): Set<string> {
    const normalized =
        normalizeTopic(
            topic,
        );

    const tokens =
        normalized
            .split(
                " ",
            )
            .filter(
                (token) =>
                    token.length >
                    1 &&
                    !STOP_WORDS.has(
                        token,
                    ),
            )
            .map(
                canonicalizeToken,
            )
            .filter(
                (token) =>
                    token.length >
                    1,
            );

    return new Set(
        tokens,
    );
}

export function topicLexicalSimilarity(
    first: string,
    second: string,
): number {
    const normalizedFirst =
        normalizeTopic(
            first,
        );

    const normalizedSecond =
        normalizeTopic(
            second,
        );

    if (
        normalizedFirst ===
        normalizedSecond
    ) {
        return 1;
    }

    const firstTokens =
        getSignificantTokens(
            first,
        );

    const secondTokens =
        getSignificantTokens(
            second,
        );

    if (
        firstTokens.size === 0 ||
        secondTokens.size === 0
    ) {
        return 0;
    }

    let intersection =
        0;

    for (
        const token of
        firstTokens
        ) {
        if (
            secondTokens.has(
                token,
            )
        ) {
            intersection +=
                1;
        }
    }

    /*
     * Sørensen-Dice coefficient.
     *
     * More forgiving than Jaccard for
     * small topic strings while remaining
     * deterministic.
     */
    return (
        2 *
        intersection /
        (
            firstTokens.size +
            secondTokens.size
        )
    );
}