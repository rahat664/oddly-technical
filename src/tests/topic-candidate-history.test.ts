import test from "node:test";
import assert from "node:assert/strict";

import Database from "better-sqlite3";

import {
    initializeSchema,
} from "../db/schema.js";

import {
    normalizeTopic,
} from "../core/topic-normalization.js";

import {
    registerTopicCandidate,
} from "../core/register-topic-candidate.js";

function createDatabase():
    Database.Database {
    const db =
        new Database(
            ":memory:",
        );

    db.pragma(
        "foreign_keys = ON",
    );

    initializeSchema(
        db,
    );

    return db;
}

test(
    "topic normalization ignores case punctuation and spacing",
    () => {
        assert.equal(
            normalizeTopic(
                "  Why Do QR Codes Work?!  ",
            ),
            "why do qr codes work",
        );
    },
);

test(
    "exact recent duplicate is rejected",
    () => {
        const db =
            createDatabase();

        try {
            const first =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "Why do QR codes still work when damaged?",
                    },
                );

            db.prepare("UPDATE topic_candidates SET status = 'shortlisted'").run();

            const second =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "  WHY DO QR CODES STILL WORK WHEN DAMAGED!!! ",
                    },
                );

            assert.equal(
                first.candidate.status,
                "pending",
            );

            assert.equal(
                second.candidate.status,
                "rejected",
            );

            assert.equal(
                second
                    .candidate
                    .duplicateKind,
                "exact",
            );
            assert.equal(
                second
                    .candidate
                    .duplicateMethod,
                "normalization",
            );

            assert.equal(
                second
                    .candidate
                    .duplicateSimilarity,
                1,
            );

            assert.equal(
                second
                    .candidate
                    .historyPenalty,
                -20,
            );

            assert.equal(
                second
                    .candidate
                    .duplicateCandidateId,
                first.candidate.id,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "lexical near duplicate receives history penalty",
    () => {
        const db =
            createDatabase();

        try {
            registerTopicCandidate(
                db,
                {
                    topic:
                        "Why can QR codes still work when part of the code is damaged?",
                },
            );

            db.prepare("UPDATE topic_candidates SET status = 'shortlisted'").run();

            const second =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "How do QR codes keep working even when damaged?",
                    },
                );

            assert.equal(
                second.candidate.status,
                "pending",
            );

            assert.equal(
                second
                    .candidate
                    .duplicateKind,
                "near",
            );

            assert.equal(
                second
                    .candidate
                    .duplicateMethod,
                "lexical",
            );

            assert.equal(
                second
                    .candidate
                    .historyPenalty,
                -20,
            );

            assert.ok(
                (
                    second
                        .candidate
                        .duplicateSimilarity ??
                    0
                ) >=
                0.82,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "unrelated topic receives no history penalty",
    () => {
        const db =
            createDatabase();

        try {
            registerTopicCandidate(
                db,
                {
                    topic:
                        "Why do QR codes still work when damaged?",
                },
            );

            db.prepare("UPDATE topic_candidates SET status = 'shortlisted'").run();

            const second =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "Why does your phone battery drain faster in cold weather?",
                    },
                );

            assert.equal(
                second
                    .candidate
                    .duplicateKind,
                null,
            );

            assert.equal(
                second
                    .candidate
                    .historyPenalty,
                0,
            );

            assert.equal(
                second.candidate.status,
                "pending",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "existing job history also blocks an exact repeated topic",
    () => {
        const db =
            createDatabase();

        try {
            db.prepare(`
                INSERT INTO jobs (
                    id,
                    brand_id,
                    content_type,
                    topic,
                    status
                )
                VALUES (
                    'old-job',
                    'oddly-technical',
                    'short',
                    'Why does WiFi work through walls?',
                    'created'
                )
            `).run();

            const result =
                registerTopicCandidate(
                    db,
                    {
                        topic:
                            "Why does WiFi work through walls?",
                    },
                );

            assert.equal(
                result.candidate.status,
                "rejected",
            );

            assert.equal(
                result
                    .candidate
                    .duplicateMethod,
                "normalization",
            );

            assert.equal(
                result
                    .candidate
                    .duplicateKind,
                "exact",
            );

            assert.equal(
                result
                    .candidate
                    .historyPenalty,
                -20,
            );

            assert.equal(
                result.historyMatch?.source,
                "job",
            );

            assert.equal(
                result.historyMatch?.id,
                "old-job",
            );
        } finally {
            db.close();
        }
    },
);
for (const status of ["pending", "rejected", "evaluated", "shortlisted", "selected"] as const) {
    for (const sameRun of [false, true]) {
        test(`${status} candidate history is ${sameRun ? "current-run" : "persistent"} scoped`, () => {
            const db = createDatabase();
            try {
                const topic = "Why can QR codes still work when part of the code is damaged?";
                const old = registerTopicCandidate(db, { topic, batchId: "old" });
                db.prepare("UPDATE topic_candidates SET status = ? WHERE id = ?").run(status, old.candidate.id);
                const batchId = sameRun ? "old" : "new";
                const blocks = sameRun || status === "shortlisted" || status === "selected";
                const near = registerTopicCandidate(db, {
                    topic: "How do QR codes keep working even when damaged?", batchId: sameRun ? batchId : "near-check",
                });
                assert.equal(near.candidate.duplicateMethod, blocks ? "lexical" : null);
                assert.equal(near.candidate.historyPenalty, blocks ? -20 : 0);
                const exact = registerTopicCandidate(db, { topic, batchId });
                assert.equal(exact.candidate.status, blocks ? "rejected" : "pending");
                assert.equal(exact.candidate.duplicateMethod, blocks ? "normalization" : null);
                assert.equal((db.prepare("SELECT status FROM topic_candidates WHERE id = ?").get(old.candidate.id) as { status: string }).status, status);
            } finally { db.close(); }
        });
    }
}
