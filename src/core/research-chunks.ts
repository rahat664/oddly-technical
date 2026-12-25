import type { ExtractedClaim } from "./research-claim.js";

export const MAX_EXTRACTION_CHUNKS = 6;
export const MAX_EXTRACTION_CLAIMS = 8;

export interface ResearchChunk { start: number; end: number; text: string }

/** Remove only exact Unicode-equivalent chunks; overlapping evidence is retained. */
export function deduplicateResearchChunks(chunks:ResearchChunk[]):ResearchChunk[]{
    const seen=new Set<string>();const result:ResearchChunk[]=[];
    for(const chunk of chunks){const key=chunk.text.normalize("NFC");if(!key.trim()||seen.has(key))continue;seen.add(key);result.push(chunk);}
    return result;
}

// UTF-8 bytes are a conservative token upper bound for the configured local
// tokenizer. Reserve output, schema, framing and structured-retry instructions.
export function chunkByteBudget(contextTokens: number, prompt: string, schema: unknown): number {
    const budget = Math.min(6000, contextTokens - 900 - 512 -
        Buffer.byteLength(prompt, "utf8") - Buffer.byteLength(JSON.stringify(schema), "utf8"));
    if (budget < 256) throw new Error("context_limit");
    return budget;
}

export function splitResearchText(text: string, maxBytes: number): ResearchChunk[] {
    if (!Number.isInteger(maxBytes) || maxBytes < 16) throw new Error("Invalid chunk budget");
    const chunks: ResearchChunk[] = [];
    let start = 0;
    while (start < text.length) {
        let low = start + 1;
        let high = Math.min(text.length, start + maxBytes);
        while (low <= high) {
            const mid = Math.floor((low + high) / 2);
            if (Buffer.byteLength(text.slice(start, mid), "utf8") <= maxBytes) low = mid + 1;
            else high = mid - 1;
        }
        let end = high;
        let paragraphBoundary = false;
        if (end < text.length) {
            const window = text.slice(start, end);
            const boundaries = [...window.matchAll(/\r?\n\s*\r?\n/g)];
            const boundary = boundaries.at(-1);
            if (boundary && boundary.index >= window.length / 2) {
                end = start + boundary.index + boundary[0].length;
                paragraphBoundary = true;
            } else if (!/\s/.test(text[end] ?? "")) {
                const whitespace = [...window.matchAll(/\s+/g)].at(-1);
                if (whitespace && whitespace.index > 0) end = start + whitespace.index + whitespace[0].length;
                // A single oversized word must be split to preserve the hard bound.
                else if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
            }
        }
        chunks.push({ start, end, text: text.slice(start, end) });
        if (end === text.length) break;
        let next = end;
        // Overlap only when a paragraph was cut; keep original offsets/text.
        if (!paragraphBoundary) {
            const overlapStart = Math.max(start + Math.floor((end - start) / 2), end - 200);
            const boundary = /\s+\S/.exec(text.slice(overlapStart, end));
            if (boundary) next = overlapStart + boundary.index + boundary[0].length - 1;
        }
        start = next;
    }
    return chunks;
}

const STOP_WORDS = new Set("a an the how why what when where which who do does is are was were of to in on for and or with through about explain".split(" "));
function words(text: string): string[] { return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []; }

export function selectResearchChunks(chunks: ResearchChunk[], topic: string): ResearchChunk[] {
    const terms = [...new Set(words(topic).filter((word) => !STOP_WORDS.has(word)))];
    const counts = chunks.map((chunk) => {
        const count = new Map<string, number>();
        for (const word of words(chunk.text)) count.set(word, (count.get(word) ?? 0) + 1);
        return count;
    });
    const ranked = chunks.map((chunk, index) => ({ chunk, score: terms.reduce((score, term) => {
        const frequency = counts[index]?.get(term) ?? 0;
        const documents = counts.filter((count) => count.has(term)).length;
        return score + (frequency ? (1 + Math.log(1 + chunks.length / (1 + documents))) *
            (1 + Math.min(3, Math.log(frequency))) : 0);
    }, 0) })).sort((a, b) => b.score - a.score || a.chunk.start - b.chunk.start);
    if (ranked.some((entry) => entry.score > 0)) return ranked.slice(0, MAX_EXTRACTION_CHUNKS).map((entry) => entry.chunk);
    // No lexical match: sample across the document instead of only its preamble.
    const count = Math.min(MAX_EXTRACTION_CHUNKS, chunks.length);
    return Array.from({ length: count }, (_, i) => chunks[Math.floor(i * chunks.length / count)]!);
}

export function mergeResearchClaims(claims: ExtractedClaim[]): ExtractedClaim[] {
    const key = (text: string) => words(text).join(" ");
    const result: ExtractedClaim[] = [];
    for (const claim of [...claims].sort((a, b) => b.confidence - a.confidence || b.importance - a.importance || a.evidence.length - b.evidence.length)) {
        if (!result.some((existing) => key(existing.claim) === key(claim.claim))) result.push(claim);
    }
    return result.sort((a, b) => b.importance - a.importance || b.confidence - a.confidence).slice(0, MAX_EXTRACTION_CLAIMS);
}

// Inspect provider detail only in memory. Never return any part of it.
export function safeExtractionErrorCategory(error: unknown): string {
    const message = error instanceof Error ? `${error.name} ${error.message}` : "";
    if (/context.{0,40}(limit|size|length|exceed)|exceed.{0,40}context|too many tokens|n_ctx/i.test(message)) return "context_limit";
    if (/timeout|timed out|aborterror|HTTP (408|504)/i.test(message)) return "timeout";
    if (/structured output|validation failed|invalid json/i.test(message)) return "structured_output_failure";
    if (/unavailable|fetch failed|ECONN|HTTP (429|500|502|503)|wrong model|expected model/i.test(message)) return "provider_unavailable";
    return "unknown_request_failure";
}
