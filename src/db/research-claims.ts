import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { ResearchClaimExtractionSchema, matchesSourceEvidence, type ExtractedClaim } from "../core/research-claim.js";
import { appendResearchEvent } from "./research-audit.js";

export interface ResearchSourceRecord {
    id: string;
    job_id: string;
    url: string;
    title: string | null;
    content_text: string;
    content_sha256: string;
}

export function getFetchedResearchSource(db: Database.Database, jobId: string, sourceId: string): ResearchSourceRecord | undefined {
    return db.prepare(`SELECT id, job_id, COALESCE(canonical_url, url) AS url, title, content_text, content_sha256
        FROM research_sources WHERE id = ? AND job_id = ? AND status = 'fetched'`)
        .get(sourceId, jobId) as ResearchSourceRecord | undefined;
}

export interface ResearchClaimExtractionRecord {
    id: string;
    job_id: string;
    source_id: string;
    source_sha256: string;
    status: "running" | "completed" | "failed";
    model: string | null;
    prompt_version: string;
    error: string | null;
    started_at: string;
    finished_at: string | null;
    created_at: string;
}

export function listResearchClaimExtractions(db: Database.Database, jobId: string, sourceId: string): ResearchClaimExtractionRecord[] {
    return db.prepare("SELECT * FROM research_claim_extractions WHERE job_id = ? AND source_id = ? ORDER BY rowid")
        .all(jobId, sourceId) as ResearchClaimExtractionRecord[];
}

export function startResearchClaimExtraction(db: Database.Database, source: ResearchSourceRecord, promptVersion: string): string {
    const id = randomUUID();
    db.transaction(() => {
        db.prepare(`INSERT INTO research_claim_extractions
            (id, job_id, source_id, source_sha256, status, prompt_version)
            VALUES (?, ?, ?, ?, 'running', ?)`)
            .run(id, source.job_id, source.id, source.content_sha256, promptVersion);
        appendResearchEvent(db, source.job_id, "research_claim_extraction_started", { extractionId: id, sourceId: source.id });
    })();
    return id;
}

export function failResearchClaimExtraction(db: Database.Database, extractionId: string, errorCode: string): void {
    db.transaction(() => {
        const extraction = db.prepare("SELECT * FROM research_claim_extractions WHERE id = ? AND status = 'running'")
            .get(extractionId) as ResearchClaimExtractionRecord | undefined;
        if (!extraction) throw new Error("Extraction must be running to fail");
        db.prepare("UPDATE research_claim_extractions SET status = 'failed', error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?")
            .run(errorCode, extractionId);
        appendResearchEvent(db, extraction.job_id, "research_claim_extraction_failed", {
            extractionId, sourceId: extraction.source_id, error: errorCode,
        });
    })();
}

// Completion is atomic. Never replace or delete an earlier extraction's claims.
export function saveResearchClaims(
    db: Database.Database, jobId: string, sourceId: string, extractionId: string, claims: ExtractedClaim[],
): string[] {
    const insertedIds:string[]=[];
    db.transaction(() => {
        const extraction = db.prepare(`SELECT * FROM research_claim_extractions
            WHERE id = ? AND job_id = ? AND source_id = ? AND status = 'running'`)
            .get(extractionId, jobId, sourceId) as ResearchClaimExtractionRecord | undefined;
        const source = getFetchedResearchSource(db, jobId, sourceId);
        if (!extraction || !source) throw new Error("Running extraction and fetched source required");
        if (source.content_sha256 !== extraction.source_sha256 ||
            createHash("sha256").update(source.content_text, "utf8").digest("hex") !== extraction.source_sha256) {
            throw new Error("Extraction source snapshot changed");
        }
        const validated = ResearchClaimExtractionSchema.parse({ claims });
        const insert = db.prepare(`INSERT INTO research_claims
            (id, job_id, source_id, extraction_id, claim_text, evidence_text, importance, confidence, evidence_verified)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`);
        for (const claim of validated.claims) {
            if (!matchesSourceEvidence(source.content_text, claim.evidence)) throw new Error("Evidence excerpt does not match source");
            const id=randomUUID();insert.run(id, jobId, sourceId, extractionId, claim.claim, claim.evidence, claim.importance, claim.confidence);insertedIds.push(id);
        }
        db.prepare("UPDATE research_claim_extractions SET status = 'completed', finished_at = CURRENT_TIMESTAMP WHERE id = ?")
            .run(extractionId);
        appendResearchEvent(db, jobId, "research_claim_extraction_completed", { extractionId, sourceId, claimCount: claims.length });
    })();
    return insertedIds;
}
