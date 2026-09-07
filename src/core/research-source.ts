import { createHash, randomUUID } from "node:crypto";

import * as cheerio from "cheerio";

import type Database from "better-sqlite3";

import { getJobById } from "../db/jobs.js";

export interface ResearchSourceResult {
    id: string;
    url: string;
    title: string | null;
    httpStatus: number;
    contentLength: number;
    sha256: string;
}

function normalizeWhitespace(
    value: string,
): string {
    return value
        .replace(/\s+/g, " ")
        .trim();
}

function extractReadableText(
    html: string,
): {
    title: string | null;
    text: string;
} {
    const $ = cheerio.load(html);

    $(
        [
            "script",
            "style",
            "noscript",
            "svg",
            "nav",
            "footer",
            "header",
            "form",
        ].join(","),
    ).remove();

    const title =
        normalizeWhitespace(
            $("title").first().text(),
        ) || null;

    const root =
        $("main").first().length > 0
            ? $("main").first()
            : $("article").first().length > 0
                ? $("article").first()
                : $("body");

    const text =
        normalizeWhitespace(
            root.text(),
        );

    return {
        title,
        text,
    };
}

export async function fetchResearchSource(
    db: Database.Database,
    jobId: string,
    rawUrl: string,
): Promise<ResearchSourceResult> {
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

    let url: URL;

    try {
        url = new URL(rawUrl);
    } catch {
        throw new Error(
            `Invalid URL: ${rawUrl}`,
        );
    }

    if (
        url.protocol !== "https:" &&
        url.protocol !== "http:"
    ) {
        throw new Error(
            "Only HTTP and HTTPS research sources are allowed",
        );
    }

    const existing = db
        .prepare(`
      SELECT id
      FROM research_sources
      WHERE job_id = ?
        AND url = ?
    `)
        .get(
            jobId,
            url.href,
        ) as
        | { id: string }
        | undefined;

    if (existing) {
        throw new Error(
            `Source already exists for this job: ${url.href}`,
        );
    }

    const id =
        randomUUID();

    db.prepare(`
    INSERT INTO research_sources (
      id,
      job_id,
      url,
      status
    )
    VALUES (?, ?, ?, 'pending')
  `).run(
        id,
        jobId,
        url.href,
    );

    try {
        const response =
            await fetch(
                url,
                {
                    redirect: "follow",

                    headers: {
                        "User-Agent":
                            "OddlyTechnicalResearch/0.1",
                        Accept:
                            "text/html,application/xhtml+xml",
                    },

                    signal:
                        AbortSignal.timeout(
                            15000,
                        ),
                },
            );

        if (!response.ok) {
            throw new Error(
                `HTTP ${response.status}`,
            );
        }

        const contentType =
            response.headers.get(
                "content-type",
            ) ?? "";

        if (
            !contentType.includes(
                "text/html",
            )
        ) {
            throw new Error(
                `Unsupported content type: ${contentType}`,
            );
        }

        const html =
            await response.text();

        const extracted =
            extractReadableText(
                html,
            );

        if (
            extracted.text.length <
            200
        ) {
            throw new Error(
                "Source contains too little readable text",
            );
        }

        const sha256 =
            createHash("sha256")
                .update(
                    extracted.text,
                    "utf8",
                )
                .digest("hex");

        const canonicalUrl =
            response.url ||
            url.href;

        db.prepare(`
      UPDATE research_sources
      SET
        canonical_url = @canonicalUrl,
        title = @title,
        fetched_at = CURRENT_TIMESTAMP,
        http_status = @httpStatus,
        content_text = @contentText,
        content_sha256 = @sha256,
        status = 'fetched'
      WHERE id = @id
    `).run({
            id,
            canonicalUrl,
            title:
            extracted.title,
            httpStatus:
            response.status,
            contentText:
            extracted.text,
            sha256,
        });

        db.prepare(`
      INSERT INTO events (
        job_id,
        type,
        payload_json
      )
      VALUES (
        ?,
        'research_source_fetched',
        ?
      )
    `).run(
            jobId,
            JSON.stringify({
                sourceId: id,
                url: url.href,
                canonicalUrl,
                title:
                extracted.title,
                contentLength:
                extracted.text.length,
                sha256,
            }),
        );

        return {
            id,
            url:
            canonicalUrl,
            title:
            extracted.title,
            httpStatus:
            response.status,
            contentLength:
            extracted.text.length,
            sha256,
        };
    } catch (error) {
        const message =
            error instanceof Error
                ? error.message
                : String(error);

        db.prepare(`
      UPDATE research_sources
      SET
        status = 'failed',
        metadata_json = ?
      WHERE id = ?
    `).run(
            JSON.stringify({
                error: message,
            }),
            id,
        );

        throw new Error(
            `Research source fetch failed: ${message}`,
        );
    }
}