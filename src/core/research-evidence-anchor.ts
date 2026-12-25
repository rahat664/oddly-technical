// Canonical equivalence only: no case folding, compatibility normalization,
// punctuation removal, edit distance or semantic matching. Mathematical minus,
// en/em dashes and primes intentionally remain distinct.
function canonical(text: string): string {
    return text.normalize("NFC").replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201c\u201d]/g, '"').replace(/[\u2010\u2011]/g, "-")
        .replace(/\s+/g, " ");
}

const QUANTIFIER = "(?:approx\\.|approximately|about|around|roughly|nearly|almost|up to|at least|at most|more than|less than|over|under|greater than|fewer than)";

function expandQuantitativeQualifier(source: string, start: number, end: number): { start: number; end: number } {
    const matched = source.slice(start, end);
    // Only protect qualifiers attached to a quantitative expression. This
    // keeps ordinary mid-sentence excerpts valid and avoids semantic matching.
    if (!/^\s*\d+(?:[.,]\d+)?\s*(?:%|percent(?:age)?\b)/iu.test(matched)) return { start, end };

    const prefix = source.slice(0, start);
    const preceding = prefix.match(new RegExp(`(^|[\\s([,])(${QUANTIFIER})[ \\t]*$`, "iu"));
    let expandedStart = start;
    if (preceding) {
        expandedStart = prefix.length - preceding[0]!.length + (preceding[1]?.length ?? 0);
    }

    let expandedEnd = end;
    const trailing = source.slice(end).match(new RegExp(`^[ \\t]+((?:or[ \\t]+(?:less|more)|maximum|minimum)\\b)`, "iu"));
    if (trailing) expandedEnd = end + trailing[0].length;
    return { start: expandedStart, end: expandedEnd };
}

// Build once per full source. Grapheme boundaries map normalized offsets back
// to original UTF-16 offsets, including composed/decomposed Unicode sequences.
export function createEvidenceAnchor(source: string): (proposal: string) => string | null {
    const starts = new Map<number, number>();
    const ends = new Map<number, number>();
    const parts: string[] = [];
    let length = 0;
    let previousWhitespace = false;
    for (const { segment, index } of new Intl.Segmenter("und", { granularity: "grapheme" }).segment(source)) {
        const normalized = canonical(segment);
        const whitespace = normalized === " ";
        if (whitespace && previousWhitespace) {
            ends.set(length, index + segment.length);
            continue;
        }
        starts.set(length, index);
        parts.push(normalized);
        length += normalized.length;
        ends.set(length, index + segment.length);
        previousWhitespace = whitespace;
    }
    const normalizedSource = parts.join("");
    return (proposal) => {
        const needle = canonical(proposal).trim();
        if (!needle) return null;
        let found: string | null = null;
        let position = normalizedSource.indexOf(needle);
        while (position !== -1) {
            const start = starts.get(position);
            const end = ends.get(position + needle.length);
            if (start !== undefined && end !== undefined) {
                if (found !== null) return null; // Ambiguous, even if one occurrence is exact.
                const expanded = expandQuantitativeQualifier(source, start, end);
                found = source.slice(expanded.start, expanded.end);
            }
            position = normalizedSource.indexOf(needle, position + 1);
        }
        return found;
    };
}
