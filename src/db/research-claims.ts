import { randomUUID } from "node:crypto";

import type Database from "better-sqlite3";

import type {
    ExtractedClaim,
} from "../core/research-claim.js";

export interface ResearchSourceRecord {
    id: string;
    job_id: string;
    url: string;
    title: string | null;
    content_text: string;
    content_sha256: string;
}

export function getFetchedResearchSource(
    db: Database.Database,
    jobId: string,
    sourceId: string,
): ResearchSourceRecord | undefined {
    return db
        .prepare(`
      SELECT
        id,
        job_id,
        url,
        title,
        content_text,
        content_sha256
      FROM research_sources
      WHERE id = ?
        AND job_id = ?
        AND status = 'fetched'
    `)
        .get(
            sourceId,
            jobId,
        ) as ResearchSourceRecord | undefined;
}

export function saveResearchClaims(
    db: Database.Database,
    jobId: string,
    sourceId: string,
    claims: ExtractedClaim[],
): void {
    const insert = db.prepare(`
    INSERT INTO research_claims (
      id,
      job_id,
      source_id,
      claim_text,
      evidence_text,
      importance,
      confidence,
      evidence_verified
    )
    VALUES (
      @id,
      @jobId,
      @sourceId,
      @claim,
      @evidence,
      @importance,
      @confidence,
      1
    )
  `);

    const transaction = db.transaction(
        (): void => {
            db.prepare(`
        DELETE FROM research_claims
        WHERE job_id = ?
          AND source_id = ?
      `).run(
                jobId,
                sourceId,
            );

            for (const claim of claims) {
                insert.run({
                    id: randomUUID(),
                    jobId,
                    sourceId,
                    claim:
                    claim.claim,
                    evidence:
                    claim.evidence,
                    importance:
                    claim.importance,
                    confidence:
                    claim.confidence,
                });
            }

            db.prepare(`
        INSERT INTO events (
          job_id,
          type,
          payload_json
        )
        VALUES (
          ?,
          'research_claims_extracted',
          ?
        )
      `).run(
                jobId,
                JSON.stringify({
                    sourceId,
                    claimCount:
                    claims.length,
                }),
            );
        },
    );

    transaction();
}