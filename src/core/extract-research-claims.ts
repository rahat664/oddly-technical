import type Database from "better-sqlite3";

import {
    RESEARCH_CLAIM_JSON_SCHEMA,
    ResearchClaimExtractionSchema,
    type ExtractedClaim,
} from "./research-claim.js";

import {
    requestStructuredJson,
} from "../providers/llm/client.js";

import {
    getJobById,
} from "../db/jobs.js";

import {
    getFetchedResearchSource,
    saveResearchClaims,
} from "../db/research-claims.js";

function normalizeEvidence(
    value: string,
): string {
    return value
        .replace(/\s+/g, " ")
        .trim();
}

function verifyEvidence(
    sourceText: string,
    evidence: string,
): boolean {
    const normalizedSource =
        normalizeEvidence(
            sourceText,
        );

    const normalizedEvidence =
        normalizeEvidence(
            evidence,
        );

    return normalizedSource.includes(
        normalizedEvidence,
    );
}

export interface ClaimExtractionResult {
    sourceTitle: string | null;
    sourceUrl: string;
    claims: ExtractedClaim[];
    generationTokensPerSecond:
        number | null;
}

export async function extractClaimsFromSource(
    db: Database.Database,
    jobId: string,
    sourceId: string,
): Promise<ClaimExtractionResult> {
    const job =
        getJobById(
            db,
            jobId,
        );

    if (!job) {
        throw new Error(
            `Job not found: ${jobId}`,
        );
    }

    if (
        job.status !== "running" ||
        job.current_stage !== "research"
    ) {
        throw new Error(
            `Job must be running at research. Current: ${job.status}/${job.current_stage ?? "none"}`,
        );
    }

    const source =
        getFetchedResearchSource(
            db,
            jobId,
            sourceId,
        );

    if (!source) {
        throw new Error(
            `Fetched research source not found: ${sourceId}`,
        );
    }

    const response =
        await requestStructuredJson(
            {
                system: `
You extract factual claims from a supplied research source.

Rules:
- Use ONLY facts explicitly supported by the supplied source text.
- Do not use outside knowledge.
- Do not infer facts that are not clearly stated.
- Each evidence field must be an exact verbatim excerpt copied from the supplied source text.
- Keep each evidence excerpt as short as possible while still proving the claim.
- importance is 1 to 5, where 5 means highly useful for explaining the topic.
- confidence is 0 to 100 and reflects how directly the evidence supports the claim.
- Return at most 8 claims.
- Do not add any fields.
- Output must conform exactly to the supplied JSON schema.
        `.trim(),

                user: `
TOPIC:
${job.topic}

SOURCE TITLE:
${source.title ?? "Unknown"}

SOURCE URL:
${source.url}

SOURCE TEXT:
<<<SOURCE_START>>>
${source.content_text}
<<<SOURCE_END>>>
        `.trim(),

                schema:
                RESEARCH_CLAIM_JSON_SCHEMA,

                maxTokens: 900,
            },

            ResearchClaimExtractionSchema,
        );

    for (
        const claim of
        response.data.claims
        ) {
        if (
            !verifyEvidence(
                source.content_text,
                claim.evidence,
            )
        ) {
            throw new Error(
                `Evidence verification failed for claim: ${claim.claim}`,
            );
        }
    }

    saveResearchClaims(
        db,
        jobId,
        sourceId,
        response.data.claims,
    );

    return {
        sourceTitle:
        source.title,

        sourceUrl:
        source.url,

        claims:
        response.data.claims,

        generationTokensPerSecond:
            response.timings
                ?.generationTokensPerSecond ??
            null,
    };
}