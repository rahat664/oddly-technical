import test from "node:test";
import assert from "node:assert/strict";
import { diagnosePackaging, normalizePackagingText, type PackagingInput } from "../core/packaging-diagnostics.js";

const codes = (input: PackagingInput) => diagnosePackaging(input).findings.map(x => x.code);
const verifiedClaims = [{ claimId: "claim-a", text: "QR codes can recover data when part of the code is damaged.", evidenceRef: "evidence-a", verified: true }];

test("title diagnostics flag length heuristically without claiming a platform limit", () => {
  const result = diagnosePackaging({ title: "A descriptive title about how a QR code can recover data when damaged" });
  const finding = result.findings.find(x => x.code === "title_length_advisory");
  assert.ok(finding);
  assert.match(finding.message, /not a platform limit/);
});
test("empty title is not evaluated and normal descriptive title has no length warning", () => {
  assert.equal(diagnosePackaging({ title: "Why QR codes can recover damaged data", thumbnailText: "A closer look" }).titleStatus, "evaluated");
  assert.equal(diagnosePackaging({ title: "", thumbnailText: "" }).status, "not_evaluated");
  assert.ok(codes({ title: "Why QR codes can recover damaged data", thumbnailText: "A closer look" }).includes("distinct_pair_review"));
});
test("title diagnostics identify repetition and generic wording", () => {
  assert.ok(codes({ title: "QR recovery recovery explained" }).includes("repeated_word"));
  assert.ok(codes({ title: "Everything you need to know about QR codes" }).includes("generic_wording"));
});
test("capitalization and excessive punctuation are advisory formatting findings", () => {
  assert.ok(codes({ title: "QR CODES ALWAYS WORK!!!" }).includes("excessive_capitalization"));
  assert.ok(codes({ title: "QR codes work??!!" }).includes("excessive_punctuation"));
});
test("short technical terms may repeat without a repeated-word warning", () => {
  assert.ok(!codes({ title: "QR codes and QR error correction" }).includes("repeated_word"));
});
test("pairing detects exact duplication regardless of case, punctuation, and whitespace", () => {
  for (const thumbnailText of ["QR CODES!", "qr codes", "QR   codes."]) {
    assert.ok(codes({ title: "QR codes", thumbnailText }).includes("duplicate_message"));
  }
});
test("pairing detects substantial phrase overlap but does not overreact to one shared technical term", () => {
  assert.ok(codes({ title: "QR codes recover damaged data", thumbnailText: "Damaged data recovery with QR codes" }).includes("high_text_overlap"));
  assert.ok(!codes({ title: "QR error correction", thumbnailText: "Reed Solomon math" }).includes("high_text_overlap"));
});
test("distinct title and thumbnail wording is only a human complementarity review", () => {
  const finding = diagnosePackaging({ title: "Why QR codes can recover data", thumbnailText: "Inside the error correction" }).findings.find(x => x.code === "distinct_pair_review");
  assert.equal(finding?.status, "review_required");
  assert.match(finding?.message ?? "", /requires human review/);
});
test("missing title and thumbnail text are reported rather than fabricated", () => {
  const result = diagnosePackaging({});
  assert.deepEqual(result.findings.map(x => x.code), ["missing_title", "missing_thumbnail_text"]);
  assert.equal(result.titleStatus, "not_evaluated");
  assert.equal(result.thumbnailStatus, "not_evaluated");
});
test("negation is preserved during normalization and narrow matching detects a direct contradiction", () => {
  assert.notEqual(normalizePackagingText("QR codes work"), normalizePackagingText("QR codes do not work"));
  assert.ok(codes({ title: "QR codes can recover damaged data", thumbnailText: "QR codes cannot recover damaged data" }).includes("possible_contradiction"));
});
test("absolute claims are review findings, not automatic factual verdicts", () => {
  const result = diagnosePackaging({ title: "QR codes always recover damaged data", validatedClaims: verifiedClaims });
  assert.ok(result.findings.some(x => x.code === "absolute_or_hype_needs_review" && x.status === "review_required"));
});
test("an exact validated claim match is linked to its supplied claim ID only", () => {
  const result = diagnosePackaging({ title: "QR codes can recover data when part of the code is damaged", validatedClaims: verifiedClaims });
  const match = result.findings.find(x => x.code === "exact_validated_claim_match");
  assert.deepEqual(match?.supportingClaimIds, ["claim-a"]);
  assert.ok(!match?.supportingClaimIds?.includes("evidence-a"));
});
test("unsupported new numbers require review and keyword overlap never verifies a paraphrase", () => {
  const numeric = diagnosePackaging({ title: "QR codes recover 90 percent of damaged data", validatedClaims: verifiedClaims });
  assert.ok(numeric.findings.some(x => x.code === "number_needs_support" && x.status === "review_required"));
  const paraphrase = diagnosePackaging({ title: "QR codes recover damaged information", validatedClaims: verifiedClaims });
  assert.ok(paraphrase.findings.some(x => x.code === "claim_support_not_established" && x.status === "review_required"));
  assert.ok(!paraphrase.findings.some(x => x.code === "exact_validated_claim_match"));
});
test("missing and unverified evidence context cannot establish factual support", () => {
  assert.ok(codes({ title: "QR codes restore data" }).includes("factual_support_unavailable"));
  const ambiguous = diagnosePackaging({ title: "QR codes restore data", validatedClaims: [{ claimId: "not-verified", text: "QR codes restore data", verified: false }] });
  assert.ok(ambiguous.findings.some(x => x.code === "claim_support_not_established"));
});
test("identical input produces byte-for-byte stable diagnostics", () => {
  const input = { title: "QR codes always work!!!", thumbnailText: "QR codes work", validatedClaims: verifiedClaims };
  assert.equal(JSON.stringify(diagnosePackaging(input)), JSON.stringify(diagnosePackaging(input)));
});
