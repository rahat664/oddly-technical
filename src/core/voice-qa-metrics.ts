import crypto from "node:crypto";
import type { VoiceQaConfig } from "./voice-qa-config.js";

export interface WerMetrics { substitutions: number; deletions: number; insertions: number; editDistance: number; referenceWordCount: number; transcriptWordCount: number; wer: number; }
export interface VoiceQaComparison extends WerMetrics {
    referenceTextSha256: string; normalizedReferenceSha256: string; normalizedTranscriptSha256: string;
    tokenRecall: number; matchedReferenceTokens: string[]; referenceTokenCount: number;
    expectedNumericFacts: string[]; matchedNumericFacts: string[]; missingNumericFacts: string[]; numericFactRecall: number;
    expectedAcronyms: string[]; matchedAcronyms: string[]; missingAcronyms: string[]; acronymRecall: number;
}

export function normalizeVoiceText(text: string): string {
    return text.normalize("NFKC").replace(/[’‘`]/gu, "'").replace(/[‐‑‒–—―]/gu, "-").toLowerCase().replace(/-/gu, " ").replace(/[^\p{L}\p{N}%\s']/gu, " ").replace(/'/gu, "").replace(/\s+/gu, " ").trim();
}
export const voiceTokens = (text: string): string[] => normalizeVoiceText(text).split(/\s+/u).filter(Boolean);
const hash = (value: string) => crypto.createHash("sha256").update(Buffer.from(value, "utf8")).digest("hex");

const SMALL: Record<string, number> = { zero:0,one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,eighteen:18,nineteen:19 };
const TENS: Record<string, number> = { twenty:20,thirty:30,forty:40,fifty:50,sixty:60,seventy:70,eighty:80,ninety:90 };
function numberWordValue(tokens: string[], start: number): { value: number; end: number } | undefined {
    let total = 0, current = 0, index = start, consumed = false;
    while (index < tokens.length) {
        const token = tokens[index]!;
        if (token === "and") { index++; continue; }
        if (SMALL[token] !== undefined) { current += SMALL[token]!; consumed = true; index++; continue; }
        if (TENS[token] !== undefined) { current += TENS[token]!; consumed = true; index++; continue; }
        if (token === "hundred" && consumed) { current *= 100; index++; continue; }
        break;
    }
    total += current;
    return consumed ? { value: total, end: index } : undefined;
}
export function extractNumericFacts(text: string): string[] {
    const tokens = voiceTokens(text);
    const facts: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!;
        let value: string | undefined;
        let end = i + 1;
        if (/^\d+(?:\.\d+)?%$/u.test(token)) { value = token.slice(0, -1); end = i + 1; }
        else if (/^\d+(?:\.\d+)?$/u.test(token)) { value = token; }
        else {
            const parsed = numberWordValue(tokens, i);
            if (parsed) { value = String(parsed.value); end = parsed.end; }
        }
        if (value) {
            const unit = token.endsWith("%") || tokens[end] === "percent" || tokens[end] === "%" ? " percent" : "";
            facts.push(`${value}${unit}`);
            i = unit ? end : end - 1;
        }
    }
    return [...new Set(facts)];
}
export function extractAcronyms(text: string): string[] {
    return [...new Set((text.match(/\b[A-Z][A-Z0-9]{1,}\b/gu) ?? []).map(value => value.toLowerCase()))];
}

export function calculateWer(reference: string, transcript: string): WerMetrics {
    const ref = voiceTokens(reference), hyp = voiceTokens(transcript), rows = ref.length + 1, cols = hyp.length + 1;
    const table: Array<Array<{ cost: number; s: number; d: number; i: number }>> = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ({ cost: 0, s: 0, d: 0, i: 0 })));
    for (let r = 1; r < rows; r++) table[r]![0] = { cost: r, s: 0, d: r, i: 0 };
    for (let c = 1; c < cols; c++) table[0]![c] = { cost: c, s: 0, d: 0, i: c };
    for (let r = 1; r < rows; r++) for (let c = 1; c < cols; c++) {
        if (ref[r - 1] === hyp[c - 1]) table[r]![c] = table[r - 1]![c - 1]!;
        else {
            const sub = table[r - 1]![c - 1]!, del = table[r - 1]![c]!, ins = table[r]![c - 1]!;
            const candidates = [{ cost: sub.cost + 1, s: sub.s + 1, d: sub.d, i: sub.i }, { cost: del.cost + 1, s: del.s, d: del.d + 1, i: del.i }, { cost: ins.cost + 1, s: ins.s, d: ins.d, i: ins.i + 1 }];
            table[r]![c] = candidates.sort((a, b) => a.cost - b.cost || a.s - b.s || a.d - b.d)[0]!;
        }
    }
    const result = table[ref.length]![hyp.length]!;
    return { substitutions: result.s, deletions: result.d, insertions: result.i, editDistance: result.cost, referenceWordCount: ref.length, transcriptWordCount: hyp.length, wer: ref.length ? result.cost / ref.length : (hyp.length ? 1 : 0) };
}
function multisetRecall(reference: string[], transcript: string[]): { matched: string[]; recall: number } {
    const counts = new Map<string, number>(); for (const token of transcript) counts.set(token, (counts.get(token) ?? 0) + 1);
    const matched: string[] = []; for (const token of reference) { const count = counts.get(token) ?? 0; if (count > 0) { matched.push(token); counts.set(token, count - 1); } }
    return { matched, recall: reference.length ? matched.length / reference.length : 1 };
}
export function compareVoiceText(reference: string, transcript: string): VoiceQaComparison {
    const normalizedReference = normalizeVoiceText(reference), normalizedTranscript = normalizeVoiceText(transcript), wer = calculateWer(normalizedReference, normalizedTranscript);
    const token = multisetRecall(voiceTokens(normalizedReference), voiceTokens(normalizedTranscript));
    const expectedNumericFacts = extractNumericFacts(normalizedReference), transcriptNumeric = new Set(extractNumericFacts(normalizedTranscript));
    const matchedNumericFacts = expectedNumericFacts.filter(value => transcriptNumeric.has(value)), missingNumericFacts = expectedNumericFacts.filter(value => !transcriptNumeric.has(value));
    const expectedAcronyms = extractAcronyms(reference), transcriptTokens = new Set(voiceTokens(transcript)), matchedAcronyms = expectedAcronyms.filter(value => transcriptTokens.has(value)), missingAcronyms = expectedAcronyms.filter(value => !transcriptTokens.has(value));
    return { ...wer, referenceTextSha256: hash(reference), normalizedReferenceSha256: hash(normalizedReference), normalizedTranscriptSha256: hash(normalizedTranscript), tokenRecall: token.recall, matchedReferenceTokens: token.matched, referenceTokenCount: voiceTokens(normalizedReference).length, expectedNumericFacts, matchedNumericFacts, missingNumericFacts, numericFactRecall: expectedNumericFacts.length ? matchedNumericFacts.length / expectedNumericFacts.length : 1, expectedAcronyms, matchedAcronyms, missingAcronyms, acronymRecall: expectedAcronyms.length ? matchedAcronyms.length / expectedAcronyms.length : 1 };
}
export function voiceQaBlockers(metrics: VoiceQaComparison, speechRateWpm: number, config: VoiceQaConfig): string[] {
    const blockers: string[] = [];
    if (metrics.wer > config.maxWer) blockers.push("wer_above_threshold");
    if (metrics.tokenRecall < config.minTokenRecall) blockers.push("token_recall_below_threshold");
    if (metrics.numericFactRecall < config.requiredNumericFactRecall) blockers.push("numeric_fact_missing");
    if (metrics.acronymRecall < config.requiredAcronymRecall) blockers.push("acronym_missing");
    if (speechRateWpm < config.minSpeechRateWpm || speechRateWpm > config.maxSpeechRateWpm) blockers.push("speech_rate_out_of_range");
    return blockers;
}
