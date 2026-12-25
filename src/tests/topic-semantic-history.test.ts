import test from "node:test";
import assert from "node:assert/strict";

import Database from "better-sqlite3";

import {
    initializeSchema,
} from "../db/schema.js";

import {
    registerTopicCandidate,
} from "../core/register-topic-candidate.js";

import {
    applySemanticTopicHistory,
} from "../core/apply-semantic-topic-history.js";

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
    "semantic history detects a rephrased recent topic",
    async () => {
        const db =
            createDatabase();

        try {
            const historical =
                registerTopicCandidate(
                    db,
                    {
                        batchId:
                            "old-batch",

                        topic:
                            "Why Your Email Can Still Be Read Even if You Delete the Message",
                    },
                );

            db.prepare("UPDATE topic_candidates SET status = 'shortlisted' WHERE batch_id = 'old-batch'").run();

            const current =
                registerTopicCandidate(
                    db,
                    {
                        batchId:
                            "new-batch",

                        topic:
                            "What actually happens when you delete an email from your inbox?",
                    },
                );

            assert.equal(
                current
                    .candidate
                    .historyPenalty,
                0,
            );

            const checked =
                await applySemanticTopicHistory(
                    db,
                    current
                        .candidate
                        .id,

                    async () => ({
                        sameCoreTopic:
                            true,

                        confidence:
                            93,

                        reason:
                            "Both require substantially the same explanation of email deletion and retention.",
                    }),
                );

            assert.equal(
                checked.duplicateKind,
                "near",
            );

            assert.equal(
                checked.duplicateMethod,
                "semantic",
            );

            assert.equal(
                checked.historyPenalty,
                -20,
            );

            assert.equal(
                checked
                    .duplicateCandidateId,
                historical
                    .candidate
                    .id,
            );

            assert.equal(
                checked
                    .duplicateSimilarity,
                0.93,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "semantic history leaves different topics unchanged",
    async () => {
        const db =
            createDatabase();

        try {
            registerTopicCandidate(
                db,
                {
                    batchId:
                        "old-batch",

                    topic:
                        "How does phone face unlock work in low light?",
                },
            );

            db.prepare("UPDATE topic_candidates SET status = 'shortlisted' WHERE batch_id = 'old-batch'").run();

            const current =
                registerTopicCandidate(
                    db,
                    {
                        batchId:
                            "new-batch",

                        topic:
                            "Why does a phone battery drain faster in cold weather?",
                    },
                );

            const checked =
                await applySemanticTopicHistory(
                    db,
                    current
                        .candidate
                        .id,

                    async () => ({
                        sameCoreTopic:
                            false,

                        confidence:
                            96,

                        reason:
                            "Different mechanisms.",
                    }),
                );

            assert.equal(
                checked.duplicateKind,
                null,
            );

            assert.equal(
                checked.duplicateMethod,
                null,
            );

            assert.equal(
                checked.historyPenalty,
                0,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "semantic history compares earlier candidates from the same batch",
    async () => {
        const db =
            createDatabase();

        try {
            registerTopicCandidate(
                db,
                {
                    batchId:
                        "same-batch",

                    topic:
                        "Why Your Email Can Still Be Read Even if You Delete the Message",
                },
            );

            db.prepare("UPDATE topic_candidates SET status = 'shortlisted' WHERE batch_id = 'old-batch'").run();

            const current =
                registerTopicCandidate(
                    db,
                    {
                        batchId:
                            "same-batch",

                        topic:
                            "What actually happens when you delete an email from your inbox?",
                    },
                );

            let comparisons =
                0;

            const checked =
                await applySemanticTopicHistory(
                    db,
                    current
                        .candidate
                        .id,

                    async () => {
                        comparisons +=
                            1;

                        return {
                            sameCoreTopic:
                                true,

                            confidence:
                                100,

                            reason:
                                "Same explanation in the current run.",
                        };
                    },
                );

            assert.equal(
                comparisons,
                1,
            );

            assert.equal(
                checked
                    .duplicateMethod,
                "semantic",
            );
        } finally {
            db.close();
        }
    },
);
for (const status of ["pending", "rejected", "evaluated", "shortlisted", "selected"] as const) {
    for (const sameRun of [false, true]) {
        test(`semantic ${status} history, same run = ${sameRun}`, async () => {
            const db = createDatabase();
            try {
                const old = registerTopicCandidate(db, {
                    topic: "Why Your Email Can Still Be Read Even if You Delete the Message", batchId: "old",
                });
                db.prepare("UPDATE topic_candidates SET status = ? WHERE id = ?").run(status, old.candidate.id);
                const current = registerTopicCandidate(db, {
                    topic: "What actually happens when you delete an email from your inbox?",
                    batchId: sameRun ? "old" : "new",
                });
                let calls = 0;
                const checked = await applySemanticTopicHistory(db, current.candidate.id, async () => {
                    calls += 1;
                    return { sameCoreTopic: true, confidence: 99, reason: "Same underlying explanation." };
                });
                const blocks = sameRun || status === "shortlisted" || status === "selected";
                assert.equal(calls, blocks ? 1 : 0);
                assert.equal(checked.historyPenalty, blocks ? -20 : 0);
                assert.equal(checked.duplicateMethod, blocks ? "semantic" : null);
                if (sameRun && status === "pending") {
                    let reverseCalls = 0;
                    await applySemanticTopicHistory(db, old.candidate.id, async () => {
                        reverseCalls += 1;
                        return { sameCoreTopic: true, confidence: 99, reason: "Should not compare future rows." };
                    });
                    assert.equal(reverseCalls, 0);
                }
            } finally { db.close(); }
        });
    }
}
