import { z } from "zod";

export const ExtractedClaimSchema = z
    .object({
        claim: z
            .string()
            .trim()
            .min(10)
            .max(500),

        evidence: z
            .string()
            .trim()
            .min(5)
            .max(700),

        importance: z
            .number()
            .int()
            .min(1)
            .max(5),

        confidence: z
            .number()
            .int()
            .min(0)
            .max(100),
    })
    .strict();

export const ResearchClaimExtractionSchema = z
    .object({
        claims: z
            .array(
                ExtractedClaimSchema,
            )
            .min(1)
            .max(8),
    })
    .strict();

export type ExtractedClaim = z.infer<
    typeof ExtractedClaimSchema
>;

export type ResearchClaimExtraction = z.infer<
    typeof ResearchClaimExtractionSchema
>;

export const RESEARCH_CLAIM_JSON_SCHEMA = {
    type: "object",

    additionalProperties: false,

    required: [
        "claims",
    ],

    properties: {
        claims: {
            type: "array",

            minItems: 1,
            maxItems: 8,

            items: {
                type: "object",

                additionalProperties: false,

                required: [
                    "claim",
                    "evidence",
                    "importance",
                    "confidence",
                ],

                properties: {
                    claim: {
                        type: "string",
                    },

                    evidence: {
                        type: "string",
                    },

                    importance: {
                        type: "integer",
                        minimum: 1,
                        maximum: 5,
                    },

                    confidence: {
                        type: "integer",
                        minimum: 0,
                        maximum: 100,
                    },
                },
            },
        },
    },
} as const;
// This checks only excerpt presence (with whitespace normalization), not factual
// truth, publisher reliability or corroboration by another source.
export function matchesSourceEvidence(sourceText: string, evidence: string): boolean {
    const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
    const excerpt = normalize(evidence);
    return excerpt.length > 0 && normalize(sourceText).includes(excerpt);
}

export interface EvidenceFootnoteNormalization {
    text: string;
    removedMarkers: Array<{ marker: "*"; offset: number; reference: string; definitionOffset: number }>;
}

/**
 * Resolve an inline asterisk only when the same source contains a matching
 * textual footnote definition. The caller must first establish raw excerpt
 * membership and source-hash integrity. The returned offsets refer to the
 * unmodified source/excerpt; persisted evidence is never rewritten.
 */
export function normalizeSourceAttestedFootnoteMarkers(sourceText: string, evidence: string): EvidenceFootnoteNormalization {
    const removedMarkers: EvidenceFootnoteNormalization["removedMarkers"] = [];
    const inline = /((?:\b[A-Z][\p{L}\p{N}-]*)(?:\s+[A-Z][\p{L}\p{N}-]*){0,5})\*(?=[a-z])/gu;
    const definitions = [...sourceText.matchAll(/\*([A-Z][\p{L}\p{N}-]*(?:\s+[A-Z][\p{L}\p{N}-]*){0,5})\s+(?:is|means|refers\s+to)\b/gu)];
    let text = "";
    let cursor = 0;
    for (const match of evidence.matchAll(inline)) {
        const index = match.index!;
        const reference = match[1]!.trim();
        const referenceTokens=reference.split(/\s+/u);
        if(referenceTokens.length<2&&!reference.includes("-"))continue;
        const definition = definitions.find((candidate) => candidate[1]!.trim() === reference);
        if (!definition) continue;
        const markerOffset = index + match[1]!.length;
        text += evidence.slice(cursor, markerOffset) + " ";
        cursor = markerOffset + 1;
        removedMarkers.push({ marker: "*", offset: markerOffset, reference, definitionOffset: definition.index! });
    }
    if (!removedMarkers.length) return { text: evidence, removedMarkers };
    return { text: text + evidence.slice(cursor), removedMarkers };
}
