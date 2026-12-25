import test from "node:test";
import assert from "node:assert/strict";

import Database from "better-sqlite3";
import {initializeSchema} from "../db/schema.js";
import {createJob, transitionJob} from "../db/jobs.js";
import {advancePipelineStage, beginTargetedEvidenceExpansionFromFailedScript, retryTargetedEvidenceExpansionAfterPreflightFailure, decideCurrentApproval, startPipeline, failCurrentStage, retryCurrentStage, assertScriptApprovalReadyToAdvance} from "../db/stages.js";
import {saveRunningStageOutput} from "../db/stage-output.js";
import { createTestOperator } from "./helpers/operator-auth.js";



function createTestDatabase(): Database.Database {
    const db =
        new Database(":memory:");

    db.pragma("foreign_keys = ON");

    initializeSchema(db);
    createTestOperator(db);

    return db;
}

function createStartedJob(
    db: Database.Database,
) {
    const job = createJob(
        db,
        {
            brandId:
                "oddly-technical",
            contentType:
                "short",
            topic:
                "Why QR codes still work when damaged",
        },
    );

    return startPipeline(
        db,
        job.id,
    );
}

const validEvaluation = {
    topic:
        "Why QR codes still work when damaged",

    angle:
        "Explain how error correction lets a QR code survive missing or damaged pieces.",

    curiosityGap:
        "A visibly damaged code can still contain enough information to scan.",

    targetViewer:
        "Everyday smartphone and technology users.",

    whyNow:
        "Evergreen technology curiosity.",

    estimatedDurationSeconds:
        35,

    dimensions: {
        audience_curiosity:
            90,

        brand_fit:
            90,

        short_form_potential:
            90,

        originality_opportunity:
            80,

        demand_or_trend:
            70,

        historical_channel_fit:
            50,

        target_market_relevance:
            90,

        evergreen_value:
            90,

        subscriber_conversion_potential:
            80,

        share_potential:
            80,
    },

    editorialChecks: {
        weird_or_interesting:
            true,

        normal_person_cares:
            true,

        clearly_explainable:
            true,

        satisfying_payoff:
            true,

        original_perspective_opportunity:
            true,
    },

    penalties: [],

    confidence:
        85,

    strengths: [
        "Strong curiosity gap.",
        "Clear visual explanation opportunity.",
    ],

    concerns: [],

    strategyVersion:
        "1.0",

    weightedScoreBeforePenalties:
        82,

    penaltyTotal:
        0,

    score:
        82,

    editorialPassed:
        true,

    approvalThreshold:
        70,

    approved:
        true,

    reasons: [
        "Strong curiosity gap.",
        "Clear visual explanation opportunity.",
    ],
};

test(
    "created job can start pipeline",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createJob(
                    db,
                    {
                        brandId:
                            "oddly-technical",
                        contentType:
                            "short",
                        topic:
                            "Why CAPTCHA thinks you are a robot",
                    },
                );

            assert.equal(
                job.status,
                "created",
            );

            const started =
                startPipeline(
                    db,
                    job.id,
                );

            assert.equal(
                started.status,
                "running",
            );

            assert.equal(
                started.current_stage,
                "topic_evaluation",
            );
        } finally {
            db.close();
        }
    },
);

test("failed attempt 2 can atomically open targeted research without creating script attempt 3",()=>{
    const db=createTestDatabase();
    try {
        const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Why QR codes can still work when part of the code is damaged"});
        const validationId="validation-pass";
        const scriptId="failed-script-2";
        const claimIds=["68fec69a-c1cb-4e42-b62b-82eee35461c7","1d4b2f90-b1b8-4c75-87fb-c91e6657a417"];
        const claimTexts=["QR Code has error correction capability to restore data if the code is dirty or damaged.","The error correction capability depends on the amount of data to be corrected."];
        const validation={validation:{passed:true,enoughEvidenceForScript:true,blockers:[]},scriptEvidence:{claims:claimIds.map((claimId,index)=>({claimId,sourceId:"422a2a0b-5167-4217-9d4a-acb157c7d204",verificationStatus:"verified",groupId:`group-${index}`,evidence:{text:claimTexts[index]}}))}};
        db.prepare("UPDATE jobs SET status='failed',current_stage='script_generation' WHERE id=?").run(job.id);
        const insert=db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,output_json,error,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)");
        insert.run("prior-research",job.id,"research","completed",2,"{}","{}",null);
        insert.run(validationId,job.id,"research_validation","completed",2,JSON.stringify({parentResearchStageRunId:"prior-research"}),JSON.stringify(validation),null);
        insert.run("failed-script-1",job.id,"script_generation","blocked",1,JSON.stringify({parentResearchValidationStageRunId:validationId}),null,"insufficient_script_evidence_for_duration");
        insert.run(scriptId,job.id,"script_generation","failed",2,JSON.stringify({parentResearchValidationStageRunId:validationId}),null,"insufficient_editorial_quality");
        db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(job.id,"script_generation_failure_diagnostics",JSON.stringify({scriptGenerationStageRunId:scriptId,researchValidationStageRunId:validationId,primaryGenerationClaimIds:claimIds}));
        const result=beginTargetedEvidenceExpansionFromFailedScript(db,job.id,scriptId,validationId);
        assert.equal(result.job.status,"running");assert.equal(result.job.current_stage,"research");
        const created=db.prepare("SELECT id,attempt,status,input_json FROM stage_runs WHERE id=?").get(result.researchStageRunId) as any;
        assert.equal(created.attempt,3);assert.equal(created.status,"running");
        assert.equal(JSON.parse(created.input_json).reworkContext.sourceScriptGenerationStageRunId,scriptId);
        assert.equal(JSON.parse(created.input_json).reworkContext.sourceResearchValidationStageRunId,validationId);
        assert.deepEqual(db.prepare("SELECT id,status,attempt FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(job.id),[
            {id:"failed-script-1",status:"blocked",attempt:1},{id:scriptId,status:"failed",attempt:2},
        ]);
        assert.throws(()=>beginTargetedEvidenceExpansionFromFailedScript(db,job.id,scriptId,validationId),/failed script-generation checkpoint|active stage-run|changed since recovery/);
        assert.equal((db.prepare("SELECT count(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(job.id) as any).n,2);
    } finally {db.close();}
});

test("preflight-only recovery failure can be continued once without replacing history",()=>{
    const db=createTestDatabase();
    try {
        const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Why QR codes can still work when part of the code is damaged"});
        const validationId="validation-pass",scriptId="d737da6e-3775-4944-8a77-b518f61f379a";
        const claimIds=["68fec69a-c1cb-4e42-b62b-82eee35461c7","1d4b2f90-b1b8-4c75-87fb-c91e6657a417"];
        const claimTexts=["QR Code has error correction capability to restore data if the code is dirty or damaged.","The error correction capability depends on the amount of data to be corrected."];
        const validation={validation:{passed:true,enoughEvidenceForScript:true,blockers:[]},scriptEvidence:{claims:claimIds.map((claimId,index)=>({claimId,sourceId:"422a2a0b-5167-4217-9d4a-acb157c7d204",verificationStatus:"verified",groupId:`group-${index}`,evidence:{text:claimTexts[index]}}))}};
        db.prepare("UPDATE jobs SET status='failed',current_stage='script_generation' WHERE id=?").run(job.id);
        const insert=db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,output_json,error,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)");
        insert.run("prior-research",job.id,"research","completed",2,"{}","{}",null);
        insert.run(validationId,job.id,"research_validation","completed",2,JSON.stringify({parentResearchStageRunId:"prior-research"}),JSON.stringify(validation),null);
        insert.run("7fb54fdf-38ae-4ff9-8719-46a48ff69879",job.id,"script_generation","blocked",1,JSON.stringify({parentResearchValidationStageRunId:validationId}),null,"insufficient_script_evidence_for_duration");
        insert.run(scriptId,job.id,"script_generation","failed",2,JSON.stringify({parentResearchValidationStageRunId:validationId}),null,"insufficient_editorial_quality");
        db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(job.id,"script_generation_failure_diagnostics",JSON.stringify({scriptGenerationStageRunId:scriptId,researchValidationStageRunId:validationId,primaryGenerationClaimIds:claimIds}));
        const initial=beginTargetedEvidenceExpansionFromFailedScript(db,job.id,scriptId,validationId);
        db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(job.id,"targeted_script_evidence_expansion_started",JSON.stringify({researchStageRunId:initial.researchStageRunId}));
        failCurrentStage(db,job.id,"Extraction focus must be at most 300 characters");
        const retry=retryTargetedEvidenceExpansionAfterPreflightFailure(db,job.id,initial.researchStageRunId,scriptId,validationId);
        assert.equal(retry.job.status,"running");assert.equal(retry.job.current_stage,"research");
        const created=db.prepare("SELECT attempt,status,input_json FROM stage_runs WHERE id=?").get(retry.researchStageRunId) as any;
        assert.equal(created.attempt,4);assert.equal(created.status,"running");
        assert.equal(JSON.parse(created.input_json).reworkContext.sourceScriptGenerationStageRunId,scriptId);
        assert.equal(JSON.parse(created.input_json).reworkContext.sourceResearchValidationStageRunId,validationId);
        assert.deepEqual(db.prepare("SELECT id,status,attempt FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(job.id),[
            {id:"7fb54fdf-38ae-4ff9-8719-46a48ff69879",status:"blocked",attempt:1},{id:scriptId,status:"failed",attempt:2},
        ]);
        assert.equal((db.prepare("SELECT count(*) n FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").get(job.id) as any).n,1);
        assert.throws(()=>retryTargetedEvidenceExpansionAfterPreflightFailure(db,job.id,initial.researchStageRunId,scriptId,validationId),/failed research preflight checkpoint|active stage-run|already consumed/u);
    } finally {db.close();}
});

test(
    "topic evaluation cannot advance without output",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            assert.throws(
                () =>
                    advancePipelineStage(
                        db,
                        job.id,
                    ),
                /cannot complete without output/i,
            );

            const current =
                db.prepare(`
                    SELECT
                        status,
                        current_stage
                    FROM jobs
                    WHERE id = ?
                `).get(
                    job.id,
                ) as {
                    status: string;
                    current_stage:
                        string | null;
                };

            assert.equal(
                current.status,
                "running",
            );

            assert.equal(
                current.current_stage,
                "topic_evaluation",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "valid topic evaluation advances to approval",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            const advanced =
                advancePipelineStage(
                    db,
                    job.id,
                );

            assert.equal(
                advanced.status,
                "waiting_approval",
            );

            assert.equal(
                advanced.current_stage,
                "topic_approval",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "malformed topic evaluation cannot advance",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                {
                    hello:
                        "world",
                },
            );

            assert.throws(
                () =>
                    advancePipelineStage(
                        db,
                        job.id,
                    ),
            );

            const current =
                db.prepare(`
                    SELECT current_stage
                    FROM jobs
                    WHERE id = ?
                `).get(
                    job.id,
                ) as {
                    current_stage:
                        string | null;
                };

            assert.equal(
                current.current_stage,
                "topic_evaluation",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "topic evaluation output cannot be overwritten",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            assert.throws(
                () =>
                    saveRunningStageOutput(
                        db,
                        job.id,
                        "topic_evaluation",
                        {
                            ...validEvaluation,
                            score:
                                50,
                        },
                    ),
                /already exists/i,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "pending approval blocks advancement",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            advancePipelineStage(
                db,
                job.id,
            );

            assert.throws(
                () =>
                    advancePipelineStage(
                        db,
                        job.id,
                    ),
                /approval required/i,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "approved topic reaches research",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            advancePipelineStage(
                db,
                job.id,
            );

            decideCurrentApproval(
                db,
                job.id,
                "approved",
                undefined, undefined, undefined, createTestOperator(db),
            );

            const research =
                advancePipelineStage(
                    db,
                    job.id,
                );

            assert.equal(
                research.status,
                "running",
            );

            assert.equal(
                research.current_stage,
                "research",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "rejected approval cannot reach research",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            advancePipelineStage(
                db,
                job.id,
            );

            decideCurrentApproval(
                db,
                job.id,
                "rejected",
                undefined, undefined, undefined, createTestOperator(db),
            );

            assert.throws(
                () =>
                    advancePipelineStage(
                        db,
                        job.id,
                    ),
                /approval was rejected/i,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "research stage cannot advance yet",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            advancePipelineStage(
                db,
                job.id,
            );

            decideCurrentApproval(
                db,
                job.id,
                "approved",
                undefined, undefined, undefined, createTestOperator(db),
            );

            advancePipelineStage(
                db,
                job.id,
            );

            assert.throws(
                () =>
                    advancePipelineStage(
                        db,
                        job.id,
                    ),
                /research stage cannot advance without a valid research output/i,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "direct completion transition is blocked",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            assert.throws(
                () =>
                    transitionJob(
                        db,
                        {
                            jobId:
                            job.id,
                            targetStatus:
                                "completed",
                        },
                    ),
                /direct transition/i,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "direct current stage mutation is blocked",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            assert.throws(
                () =>
                    transitionJob(
                        db,
                        {
                            jobId:
                            job.id,
                            targetStatus:
                                "cancelled",
                            currentStage:
                                "totally_fake_stage",
                        },
                    ),
                /currentstage mutation is not allowed/i,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "pipeline cannot be started twice",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createJob(
                    db,
                    {
                        brandId:
                            "oddly-technical",
                        contentType:
                            "short",
                        topic:
                            "Why airplane mode fixes things",
                    },
                );

            startPipeline(
                db,
                job.id,
            );

            assert.throws(
                () =>
                    startPipeline(
                        db,
                        job.id,
                    ),
                /only start from created/i,
            );
        } finally {
            db.close();
        }
    },
);
test(
    "cancelling a running job terminates its active stage",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            const cancelled =
                transitionJob(
                    db,
                    {
                        jobId:
                        job.id,
                        targetStatus:
                            "cancelled",
                    },
                );

            assert.equal(
                cancelled.status,
                "cancelled",
            );

            assert.equal(
                cancelled.current_stage,
                null,
            );

            const stage =
                db.prepare(`
                    SELECT
                        status,
                        error,
                        finished_at
                    FROM stage_runs
                    WHERE job_id = ?
                    ORDER BY rowid DESC
                    LIMIT 1
                `).get(
                    job.id,
                ) as {
                    status: string;
                    error: string | null;
                    finished_at: string | null;
                };

            assert.equal(
                stage.status,
                "blocked",
            );

            assert.equal(
                stage.error,
                "Job cancelled",
            );

            assert.ok(
                stage.finished_at,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "cancelling while waiting for approval terminates the approval stage run",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            const waiting =
                advancePipelineStage(
                    db,
                    job.id,
                );

            assert.equal(
                waiting.current_stage,
                "topic_approval",
            );

            const cancelled =
                transitionJob(
                    db,
                    {
                        jobId:
                        job.id,
                        targetStatus:
                            "cancelled",
                    },
                );

            assert.equal(
                cancelled.status,
                "cancelled",
            );

            assert.equal(
                cancelled.current_stage,
                null,
            );

            const runningCount =
                db.prepare(`
                    SELECT COUNT(*) AS count
                    FROM stage_runs
                    WHERE job_id = ?
                      AND status = 'running'
                `).get(
                    job.id,
                ) as {
                    count: number;
                };

            assert.equal(
                runningCount.count,
                0,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "cancelled job cannot restart pipeline",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            transitionJob(
                db,
                {
                    jobId:
                    job.id,
                    targetStatus:
                        "cancelled",
                },
            );

            assert.throws(
                () =>
                    startPipeline(
                        db,
                        job.id,
                    ),
                /only start from created/i,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "approval is bound to the current approval stage run",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            advancePipelineStage(
                db,
                job.id,
            );

            const stageRun =
                db.prepare(`
                    SELECT id
                    FROM stage_runs
                    WHERE job_id = ?
                      AND stage = 'topic_approval'
                      AND status = 'running'
                    LIMIT 1
                `).get(
                    job.id,
                ) as {
                    id: string;
                };

            const approval =
                db.prepare(`
                    SELECT
                        stage_run_id
                    FROM approvals
                    WHERE job_id = ?
                      AND stage = 'topic_approval'
                    LIMIT 1
                `).get(
                    job.id,
                ) as {
                    stage_run_id:
                        string | null;
                };

            assert.equal(
                approval.stage_run_id,
                stageRun.id,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "approval from another stage run cannot authorize current run",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            advancePipelineStage(
                db,
                job.id,
            );

            const currentRun =
                db.prepare(`
                    SELECT id
                    FROM stage_runs
                    WHERE job_id = ?
                      AND stage = 'topic_approval'
                      AND status = 'running'
                    LIMIT 1
                `).get(
                    job.id,
                ) as {
                    id: string;
                };

            db.prepare(`
                UPDATE approvals
                SET stage_run_id = NULL
                WHERE job_id = ?
                  AND stage_run_id = ?
            `).run(
                job.id,
                currentRun.id,
            );

            assert.throws(
                () =>
                    decideCurrentApproval(
                        db,
                        job.id,
                        "approved",
                        undefined, undefined, undefined, createTestOperator(db),
                    ),
                /approval record missing/i,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "current stage can fail and job remembers the stage",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            const failed =
                failCurrentStage(
                    db,
                    job.id,
                    "Local model unavailable",
                );

            assert.equal(
                failed.status,
                "failed",
            );

            assert.equal(
                failed.current_stage,
                "topic_evaluation",
            );

            const run =
                db.prepare(`
                    SELECT
                        status,
                        attempt,
                        error,
                        finished_at
                    FROM stage_runs
                    WHERE job_id = ?
                      AND stage = 'topic_evaluation'
                    ORDER BY attempt DESC
                    LIMIT 1
                `)
                    .get(
                        job.id,
                    ) as {
                    status: string;
                    attempt: number;
                    error: string | null;
                    finished_at: string | null;
                };

            assert.equal(
                run.status,
                "failed",
            );

            assert.equal(
                run.attempt,
                1,
            );

            assert.equal(
                run.error,
                "Local model unavailable",
            );

            assert.ok(
                run.finished_at,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "failed stage retry creates attempt two",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            failCurrentStage(
                db,
                job.id,
                "Temporary failure",
            );

            const retried =
                retryCurrentStage(
                    db,
                    job.id,
                );

            assert.equal(
                retried.status,
                "running",
            );

            assert.equal(
                retried.current_stage,
                "topic_evaluation",
            );

            const runs =
                db.prepare(`
                    SELECT
                        status,
                        attempt
                    FROM stage_runs
                    WHERE job_id = ?
                      AND stage = 'topic_evaluation'
                    ORDER BY attempt ASC
                `)
                    .all(
                        job.id,
                    ) as Array<{
                    status: string;
                    attempt: number;
                }>;

            assert.equal(
                runs.length,
                2,
            );

            assert.deepEqual(
                runs.map(
                    (run) =>
                        run.attempt,
                ),
                [
                    1,
                    2,
                ],
            );

            assert.equal(
                runs[0]?.status,
                "failed",
            );

            assert.equal(
                runs[1]?.status,
                "running",
            );
        } finally {
            db.close();
        }
    },
);

test(
    "failed script attempt retries atomically with the same passing validation parent",
    () => {
        const db = createTestDatabase();
        try {
            const job = createJob(db, {
                brandId: "oddly-technical",
                contentType: "short",
                topic: "Why QR codes can still work when part of the code is damaged",
            });
            db.prepare("UPDATE jobs SET status='failed',current_stage='script_generation' WHERE id=?").run(job.id);
            db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,started_at,error) VALUES(?,?, 'research_validation','completed',1,'{}',CURRENT_TIMESTAMP,NULL)").run("passing-validation", job.id);
            db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,started_at,error) VALUES(?,?, 'script_generation','blocked',1,?,CURRENT_TIMESTAMP,'prior failure')")
                .run("script-1", job.id, JSON.stringify({ parentResearchValidationStageRunId: "passing-validation" }));
            db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,started_at,error) VALUES(?,?, 'script_generation','failed',2,?,CURRENT_TIMESTAMP,'editorial failure')")
                .run("script-2", job.id, JSON.stringify({ parentResearchValidationStageRunId: "passing-validation" }));

            assert.throws(() => retryCurrentStage(db, job.id, "script_generation", "stale-run"), /changed since the operator loaded/);
            assert.equal((db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id) as any).status, "failed");
            assert.equal((db.prepare("SELECT COUNT(*) AS n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(job.id) as any).n, 2);

            const retried = retryCurrentStage(db, job.id, "script_generation", "script-2");
            assert.equal(retried.status, "running");
            assert.equal(retried.current_stage, "script_generation");
            const next = db.prepare("SELECT id,status,attempt,input_json,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt DESC LIMIT 1").get(job.id) as any;
            assert.equal(next.status, "running");
            assert.equal(next.attempt, 3);
            assert.equal(next.output_json, null);
            assert.equal(JSON.parse(next.input_json).parentResearchValidationStageRunId, "passing-validation");
            assert.deepEqual(db.prepare("SELECT id,status,error FROM stage_runs WHERE id IN ('script-1','script-2') ORDER BY attempt").all(), [
                { id: "script-1", status: "blocked", error: "prior failure" },
                { id: "script-2", status: "failed", error: "editorial failure" },
            ]);
            assert.equal((db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE job_id=? AND stage='script_approval'").get(job.id) as any).n, 0);
            assert.throws(() => retryCurrentStage(db, job.id, "script_generation", "script-2"), /Only failed jobs can retry/);
            assert.equal((db.prepare("SELECT COUNT(*) AS n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(job.id) as any).n, 3);
        } finally {
            db.close();
        }
    },
);

test(
    "asset-planning retry rejects stale Attempt 1 and opens exactly Attempt 3 from Attempt 2",
    () => {
        const db = createTestDatabase();
        try {
            const job = createJob(db, {
                brandId: "oddly-technical",
                contentType: "short",
                topic: "Why QR codes can still work when part of the code is damaged",
            });
            db.prepare("UPDATE jobs SET status='failed',current_stage='asset_planning' WHERE id=?").run(job.id);
            for (const [id, attempt] of [["asset-attempt-1", 1], ["asset-attempt-2", 2]] as const) {
                db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,started_at,finished_at,error) VALUES(?,?, 'asset_planning','failed',?,'{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'overlay rejected')")
                    .run(id, job.id, attempt);
            }

            assert.throws(() => retryCurrentStage(db, job.id, "asset_planning", "asset-attempt-1"), /changed since the operator loaded/);
            assert.equal((db.prepare("SELECT COUNT(*) AS n FROM stage_runs WHERE job_id=? AND stage='asset_planning'").get(job.id) as any).n, 2);

            const retried = retryCurrentStage(db, job.id, "asset_planning", "asset-attempt-2");
            assert.equal(retried.status, "running");
            assert.equal(retried.current_stage, "asset_planning");
            const attempt3 = db.prepare("SELECT id,status,attempt,output_json FROM stage_runs WHERE job_id=? AND stage='asset_planning' ORDER BY attempt DESC,rowid DESC LIMIT 1").get(job.id) as any;
            assert.equal(attempt3.status, "running");
            assert.equal(attempt3.attempt, 3);
            assert.equal(attempt3.output_json, null);
            assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='asset-attempt-1'").get() as any).status, "failed");
            assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='asset-attempt-2'").get() as any).status, "failed");
            assert.throws(() => retryCurrentStage(db, job.id, "asset_planning", "asset-attempt-2"), /Only failed jobs can retry/);
            assert.equal((db.prepare("SELECT COUNT(*) AS n FROM stage_runs WHERE job_id=? AND stage='asset_planning'").get(job.id) as any).n, 3);
        } finally {
            db.close();
        }
    },
);

test(
    "retry preserves output from failed attempt",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            failCurrentStage(
                db,
                job.id,
                "Failure after output",
            );

            retryCurrentStage(
                db,
                job.id,
            );

            const runs =
                db.prepare(`
                    SELECT
                        attempt,
                        output_json
                    FROM stage_runs
                    WHERE job_id = ?
                      AND stage = 'topic_evaluation'
                    ORDER BY attempt ASC
                `)
                    .all(
                        job.id,
                    ) as Array<{
                    attempt: number;
                    output_json:
                        string | null;
                }>;

            assert.equal(
                runs[0]?.attempt,
                1,
            );

            assert.ok(
                runs[0]?.output_json,
            );

            assert.equal(
                runs[1]?.attempt,
                2,
            );

            assert.equal(
                runs[1]?.output_json,
                null,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "retrying an approval stage creates a new approval bound to the new stage run",
    () => {
        const db =
            createTestDatabase();

        try {
            const job =
                createStartedJob(db);

            saveRunningStageOutput(
                db,
                job.id,
                "topic_evaluation",
                validEvaluation,
            );

            advancePipelineStage(
                db,
                job.id,
            );

            const firstApproval =
                db.prepare(`
                    SELECT
                        id,
                        stage_run_id
                    FROM approvals
                    WHERE job_id = ?
                      AND stage = 'topic_approval'
                    ORDER BY rowid ASC
                    LIMIT 1
                `)
                    .get(
                        job.id,
                    ) as {
                    id: string;
                    stage_run_id: string;
                };

            failCurrentStage(
                db,
                job.id,
                "Approval subsystem failure",
            );

            const retried =
                retryCurrentStage(
                    db,
                    job.id,
                );

            assert.equal(
                retried.status,
                "waiting_approval",
            );

            const approvals =
                db.prepare(`
                    SELECT
                        id,
                        stage_run_id,
                        status
                    FROM approvals
                    WHERE job_id = ?
                      AND stage = 'topic_approval'
                    ORDER BY rowid ASC
                `)
                    .all(
                        job.id,
                    ) as Array<{
                    id: string;
                    stage_run_id: string;
                    status: string;
                }>;

            assert.equal(
                approvals.length,
                2,
            );

            assert.notEqual(
                approvals[0]?.stage_run_id,
                approvals[1]?.stage_run_id,
            );

            assert.equal(
                approvals[1]?.status,
                "pending",
            );

            assert.equal(
                approvals[0]?.id,
                firstApproval.id,
            );
        } finally {
            db.close();
        }
    },
);


test("script approval gate requires an approved decision bound to the active run",()=>{
    const makeDb=(status:string,stageRunId="active")=>({prepare:(sql:string)=>({get:()=>sql.includes("FROM approvals")?{id:"approval",status,stage_run_id:stageRunId}:undefined})});
    assert.throws(()=>assertScriptApprovalReadyToAdvance(makeDb("pending") as any,"job",{id:"active"} as any),/has not been decided/);
    assert.throws(()=>assertScriptApprovalReadyToAdvance(makeDb("rejected") as any,"job",{id:"active"} as any),/is rejected/);
    assert.throws(()=>assertScriptApprovalReadyToAdvance(makeDb("approved","older") as any,"job",{id:"active"} as any),/different stage run/);
});
