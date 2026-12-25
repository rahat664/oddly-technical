export type PackagingClaimContext = {
  claimId: string;
  text: string;
  evidenceRef?: string | null;
  verified?: boolean;
};

export type PackagingInput = {
  title?: string | null;
  thumbnailText?: string | null;
  validatedClaims?: PackagingClaimContext[] | null;
};

export type PackagingFinding = {
  code: string;
  severity: "info" | "advisory" | "review";
  field: "title" | "thumbnailText" | "pair" | "grounding";
  status: "evaluated" | "not_evaluated" | "review_required";
  message: string;
  text?: string;
  supportingClaimIds?: string[];
  action: string;
};

export type PackagingDiagnostics = {
  status: "evaluated" | "not_evaluated";
  titleStatus: "evaluated" | "not_evaluated";
  thumbnailStatus: "evaluated" | "not_evaluated";
  findings: PackagingFinding[];
};

const ADVISORY_TITLE_LENGTH = 60;
const GENERIC_TITLE_PATTERNS = [
  /\beverything you need to know\b/iu,
  /\bthe truth about\b/iu,
  /\bthis (?:amazing|incredible|crazy) (?:trick|technology|thing)\b/iu,
  /\bhow .{1,60} works\b/iu,
];
const ABSOLUTE_OR_HYPE = /\b(?:always|never|guaranteed?|impossible|perfect|instantly|100\s*%|all|every)\b/iu;
const NUMBER = /(?<![\p{L}\p{N}])\d+(?:[.,]\d+)?\s*(?:%|percent|x|times|seconds?|minutes?)?/iu;
const STOP_WORDS = new Set("a an and are as at be by can do for from how i if in is it of on or the this to was what when where why with your you".split(" "));

// Punctuation/case normalization only: negation, technical terms, and quantities remain intact.
export function normalizePackagingText(text: string): string {
  return text.normalize("NFKC").toLocaleLowerCase("en-US").replace(/[’']/gu, "'")
    .replace(/[^\p{L}\p{N}%]+/gu, " ").trim().replace(/\s+/gu, " ");
}

function words(text: string): string[] { return normalizePackagingText(text).split(" ").filter(Boolean); }
function meaningful(text: string): Set<string> { return new Set(words(text).filter(w => !STOP_WORDS.has(w))); }
function push(findings: PackagingFinding[], finding: PackagingFinding): void { findings.push(finding); }

function groundingFinding(field: "title" | "thumbnailText", text: string, claims: PackagingClaimContext[] | null | undefined, findings: PackagingFinding[]): void {
  if (!claims?.length) {
    push(findings, { code: "factual_support_unavailable", severity: "review", field: "grounding", status: "not_evaluated", text, message: `No validated claim context was supplied; factual support for this ${field === "title" ? "title" : "thumbnail text"} was not evaluated.`, action: "Check the wording against validated research before approval." });
    return;
  }
  const usable = claims.filter(c => c.verified === true && c.claimId.trim() && c.text.trim());
  const exact = usable.find(c => normalizePackagingText(c.text) === normalizePackagingText(text));
  if (exact) {
    push(findings, { code: "exact_validated_claim_match", severity: "info", field: "grounding", status: "evaluated", text, supportingClaimIds: [exact.claimId], message: "The packaging text exactly matches a supplied validated claim after case and punctuation normalization; this diagnostic is not a new verification.", action: "Retain the existing claim/evidence review." });
    return;
  }
  const unsupportedNumber = NUMBER.exec(text);
  const numericSupported = unsupportedNumber && usable.some(c => normalizePackagingText(c.text).includes(normalizePackagingText(unsupportedNumber[0])));
  if (unsupportedNumber && !numericSupported) {
    push(findings, { code: "number_needs_support", severity: "review", field: "grounding", status: "review_required", text: unsupportedNumber[0], message: "A numerical statement has no matching number in the supplied validated claims.", action: "Verify the number and its qualifiers against the underlying evidence." });
    return;
  }
  push(findings, { code: ABSOLUTE_OR_HYPE.test(text) ? "absolute_or_hype_needs_review" : "claim_support_not_established", severity: "review", field: "grounding", status: "review_required", text, message: "A non-exact paraphrase cannot be verified by this diagnostic; lexical overlap is not evidence of entailment.", action: "Have the existing evidence-verification policy or a human reviewer check the wording." });
}

function titleFindings(title: string, claims: PackagingClaimContext[] | null | undefined, findings: PackagingFinding[]): void {
  if (title.length > ADVISORY_TITLE_LENGTH) push(findings, { code: "title_length_advisory", severity: "advisory", field: "title", status: "evaluated", text: title, message: `The title is ${title.length} characters; above the ${ADVISORY_TITLE_LENGTH}-character readability heuristic. This is not a platform limit and does not predict truncation for every surface.`, action: "Preview it on target devices; keep it if the extra context is useful." });
  const tokens = words(title);
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.length < 3 || STOP_WORDS.has(token)) continue;
    if (seen.has(token)) { push(findings, { code: "repeated_word", severity: "advisory", field: "title", status: "evaluated", text: token, message: `The word “${token}” appears more than once in the title.`, action: "Check whether the repetition adds meaning." }); break; }
    seen.add(token);
  }
  if (GENERIC_TITLE_PATTERNS.some(p => p.test(title))) push(findings, { code: "generic_wording", severity: "advisory", field: "title", status: "evaluated", text: title, message: "The title matches a broad or generic wording pattern and may not identify the specific subject.", action: "Consider making the subject or question more specific." });
  const letters = title.match(/[\p{L}]/gu) ?? [];
  const uppercase = title.match(/[A-Z]/gu) ?? [];
  if (letters.length >= 8 && uppercase.length / letters.length >= 0.7) push(findings, { code: "excessive_capitalization", severity: "advisory", field: "title", status: "evaluated", text: title, message: "Most letters are uppercase, which can reduce readability or feel emphatic.", action: "Review sentence case unless capitalization is intentional." });
  if (/(?:!{2,}|\?{2,}|\.{4,})/u.test(title)) push(findings, { code: "excessive_punctuation", severity: "advisory", field: "title", status: "evaluated", text: title, message: "Repeated punctuation adds emphasis without clarifying the title.", action: "Consider standard punctuation." });
  if (/\s{2,}|^[\s\p{P}]|[\s\p{P}]$/u.test(title)) push(findings, { code: "title_formatting", severity: "advisory", field: "title", status: "evaluated", text: title, message: "Leading/trailing punctuation or repeated whitespace may be a formatting artifact.", action: "Check the final display text." });
  if (ABSOLUTE_OR_HYPE.test(title)) push(findings, { code: "absolute_or_hype_needs_review", severity: "review", field: "title", status: "review_required", text: title.match(ABSOLUTE_OR_HYPE)?.[0] ?? title, message: "Absolute or emphatic wording may overstate the validated result.", action: "Check the exact claim strength and qualifiers against validated evidence." });
  groundingFinding("title", title, claims, findings);
}

function negationReduced(text: string): string {
  return normalizePackagingText(text).replace(/\bcannot\b/gu, "can").replace(/\bcan not\b/gu, "can").replace(/\b(?:not|never|no)\b/gu, "").replace(/\s+/gu, " ").trim();
}

export function diagnosePackaging(input: PackagingInput): PackagingDiagnostics {
  const findings: PackagingFinding[] = [];
  const title = input.title?.trim() ?? "";
  const thumbnail = input.thumbnailText?.trim() ?? "";
  if (!title) push(findings, { code: "missing_title", severity: "info", field: "title", status: "not_evaluated", message: "No proposed video title was supplied.", action: "Provide an actual proposed title when one exists." });
  else titleFindings(title, input.validatedClaims, findings);
  if (!thumbnail) push(findings, { code: "missing_thumbnail_text", severity: "info", field: "thumbnailText", status: "not_evaluated", message: "No distinct thumbnail-copy field was supplied; scene overlay text is not treated as thumbnail text.", action: "Evaluate a thumbnail pairing only after actual thumbnail copy is available." });
  else groundingFinding("thumbnailText", thumbnail, input.validatedClaims, findings);
  if (title && thumbnail) {
    const a = normalizePackagingText(title), b = normalizePackagingText(thumbnail);
    if (a === b) push(findings, { code: "duplicate_message", severity: "advisory", field: "pair", status: "evaluated", text: thumbnail, message: "Title and thumbnail text are identical after case and punctuation normalization.", action: "Consider whether one field can add distinct information." });
    else if (negationReduced(a) === negationReduced(b) && a !== b) push(findings, { code: "possible_contradiction", severity: "review", field: "pair", status: "review_required", text: `${title} / ${thumbnail}`, message: "The two texts have the same normalized wording apart from a negation marker; check that they do not contradict.", action: "Resolve the wording before approval." });
    else {
      const left = meaningful(title), right = meaningful(thumbnail), shared = [...left].filter(w => right.has(w));
      const overlap = shared.length / Math.max(1, Math.min(left.size, right.size));
      if (shared.length >= 2 && overlap >= 0.75) push(findings, { code: "high_text_overlap", severity: "advisory", field: "pair", status: "evaluated", text: shared.join(" "), message: "The title and thumbnail share most of their informative words; this may repeat the same message.", action: "Check whether the pair offers distinct context rather than repeating keywords." });
      else if (left.size >= 2 && right.size >= 2) push(findings, { code: "distinct_pair_review", severity: "info", field: "pair", status: "review_required", message: "The wording differs; whether the two pieces complement each other requires human review.", action: "Check that the thumbnail adds a clear angle without changing the factual claim." });
      else push(findings, { code: "insufficient_pair_context", severity: "info", field: "pair", status: "not_evaluated", message: "There is too little distinct wording to assess complementarity reliably.", action: "Review the pair in its visual context." });
    }
  }
  return { status: title || thumbnail ? "evaluated" : "not_evaluated", titleStatus: title ? "evaluated" : "not_evaluated", thumbnailStatus: thumbnail ? "evaluated" : "not_evaluated", findings };
}
