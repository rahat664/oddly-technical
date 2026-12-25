import test from "node:test";
import assert from "node:assert/strict";
import { parseTimedCaptions } from "../cli/demo-first-video.js";

test("local video demo parses Whisper phrase timing without losing caption text", () => {
  const cues = parseTimedCaptions("1\n00:00:00,250 --> 00:00:02,500\nA QR code is damaged.\n\n2\n00:00:02,500 --> 00:00:04,750\nError correction can restore data.\n");
  assert.deepEqual(cues, [
    { start: 0.25, end: 2.5, text: "A QR code is damaged." },
    { start: 2.5, end: 4.75, text: "Error correction can restore data." },
  ]);
});

test("local video demo rejects malformed and unordered Whisper timing", () => {
  assert.throws(() => parseTimedCaptions("1\nA caption without timing\n"), /no timing/);
  assert.throws(() => parseTimedCaptions("1\n00:00:02,000 --> 00:00:01,000\nInvalid\n"), /invalid cues/);
  assert.throws(() => parseTimedCaptions("1\n00:00:03,000 --> 00:00:04,000\nLate\n\n2\n00:00:01,000 --> 00:00:02,000\nEarly\n"), /unordered/);
});
