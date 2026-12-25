import test from "node:test";
import assert from "node:assert/strict";
import { calculateWer, compareVoiceText, normalizeVoiceText, voiceQaBlockers } from "../core/voice-qa-metrics.js";
import { loadVoiceQaConfig } from "../core/voice-qa-config.js";

test("voice normalization handles case, punctuation, apostrophes, and hyphen joins", () => {
    assert.equal(normalizeVoiceText("Reed-Solomon, QR!"), "reed solomon qr");
    assert.equal(normalizeVoiceText("Reed Solomon QR"), "reed solomon qr");
});

test("WER reports substitutions, deletions, and insertions", () => {
    assert.deepEqual(calculateWer("one two three", "one three"), { substitutions:0, deletions:1, insertions:0, editDistance:1, referenceWordCount:3, transcriptWordCount:2, wer:1/3 });
    assert.equal(calculateWer("one two", "one red two").insertions, 1);
    assert.equal(calculateWer("one two", "one red").substitutions, 1);
});

test("numeric facts canonicalize percent spellings and reject wrong values", () => {
    const matching = compareVoiceText("QR can restore approximately 7% of codewords.", "qr can restore approximately seven percent of codewords");
    assert.deepEqual(matching.expectedNumericFacts, ["7 percent"]);
    assert.equal(matching.numericFactRecall, 1);
    const wrong = compareVoiceText("QR can restore approximately 7% of codewords.", "qr can restore approximately eight percent of codewords");
    assert.equal(wrong.numericFactRecall, 0);
});

test("acronyms match case-insensitively and speech thresholds are deterministic", () => {
    const metrics = compareVoiceText("QR uses Reed-Solomon.", "qr uses reed solomon");
    assert.deepEqual(metrics.expectedAcronyms, ["qr"]);
    assert.equal(metrics.acronymRecall, 1);
    const config = loadVoiceQaConfig();
    assert.ok(voiceQaBlockers(metrics, 172, config).length === 0);
    assert.ok(voiceQaBlockers(metrics, 50, config).includes("speech_rate_out_of_range"));
    assert.ok(voiceQaBlockers(metrics, 300, config).includes("speech_rate_out_of_range"));
});
