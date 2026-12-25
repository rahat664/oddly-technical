import { spawnSync } from "node:child_process";
import type Database from "better-sqlite3";
import { assertJobTransition } from "../core/job-state.js";
import { assertActiveOperator, type OperatorPrincipal } from "../operator/api/auth.js";

export type AssetPlanningWorkerInspection = { state: "absent" | "present" | "unknown"; processIds: number[] };
export type AssetPlanningRecoveryStatus = {
    eligible: boolean; reasons: string[]; jobId: string; stageRunId: string;
    jobStatus: string | null; currentStage: string | null; stageStatus: string | null;
    attempt: number | null; startedAt: string | null; worker: AssetPlanningWorkerInspection;
    disposition: "interrupted" | null; cause: "unknown" | null; operatorUsername: string | null; recoveredAt: string | null;
};
export type AssetPlanningRecoveryResult = { disposition: "interrupted" | "already_interrupted"; jobId: string; stageRunId: string; recoveryEventId: number | null };

const ERROR_MARKER = "interrupted: cause unknown; observed orphaned_worker_absent";
const MINIMUM_STALE_MINUTES = 10;
const WORKER_INSPECTION_TIMEOUT_MS = 5000;

/** Inspects only local command lines associated with the asset-planning CLI and exact job. */
export function inspectAssetPlanningWorkers(jobId: string): AssetPlanningWorkerInspection {
    if (process.platform !== "win32" || !/^[0-9a-f-]{36}$/iu.test(jobId)) return { state: "unknown", processIds: [] };
    const script = `$ErrorActionPreference='Stop'; $job='${jobId}'; $inspectorPid=$PID; $rows=@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $inspectorPid -and $_.CommandLine -and $_.CommandLine.Contains($job) -and ($_.CommandLine -match 'pipeline-asset-plan|pipeline:asset-plan|run-asset-planning-stage') } | Select-Object -ExpandProperty ProcessId); ConvertTo-Json -InputObject @($rows) -Compress`;
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: WORKER_INSPECTION_TIMEOUT_MS });
    if (result.error || result.status !== 0) return { state: "unknown", processIds: [] };
    try {
        const parsed = JSON.parse(result.stdout.trim() || "[]") as unknown;
        const values = Array.isArray(parsed) ? parsed : [parsed];
        if (!values.every(value => Number.isInteger(Number(value)))) return { state: "unknown", processIds: [] };
        const processIds = values.map(Number);
        return { state: processIds.length ? "present" : "absent", processIds };
    } catch { return { state: "unknown", processIds: [] }; }
}

function hasTable(db: Database.Database, name: string): boolean {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function recoveryEvent(db: Database.Database, jobId: string, stageRunId: string): { id: number; payload: any } | undefined {
    const row = db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='asset_planning_interrupted' ORDER BY id DESC").all(jobId) as Array<{ id: number; payload_json: string }>;
    for (const item of row) {
        try { const payload = JSON.parse(item.payload_json); if (payload.stageRunId === stageRunId) return { id: item.id, payload }; } catch { /* malformed history is not accepted as recovery evidence */ }
    }
    return undefined;
}

export function inspectOrphanedAssetPlanning(db: Database.Database, jobId: string, stageRunId: string, inspectWorkers = inspectAssetPlanningWorkers): AssetPlanningRecoveryStatus {
    const reasons: string[] = [];
    const job = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(jobId) as { status: string; current_stage: string | null } | undefined;
    const run = db.prepare("SELECT id,job_id,stage,status,attempt,started_at,finished_at,error,output_json FROM stage_runs WHERE id=? AND job_id=?").get(stageRunId, jobId) as any;
    const worker = inspectWorkers(jobId);
    const prior = run && run.status === "failed" && run.error === ERROR_MARKER ? recoveryEvent(db, jobId, stageRunId) : undefined;
    if (!job) reasons.push("job_not_found");
    if (!run) reasons.push("stage_run_not_found_for_job");
    if (run && run.stage !== "asset_planning") reasons.push("stage_run_is_not_asset_planning");
    if (prior) {
        return { eligible: false, reasons: ["already_interrupted"], jobId, stageRunId, jobStatus: job?.status ?? null, currentStage: job?.current_stage ?? null,
            stageStatus: run?.status ?? null, attempt: run?.attempt ?? null, startedAt: run?.started_at ?? null, worker,
            disposition: "interrupted", cause: prior.payload.cause === "unknown" ? "unknown" : null,
            operatorUsername: typeof prior.payload.operatorUsername === "string" ? prior.payload.operatorUsername : null,
            recoveredAt: typeof prior.payload.recoveredAt === "string" ? prior.payload.recoveredAt : null };
    }
    if (run && (run.status !== "running" || run.output_json !== null || run.error !== null || run.finished_at !== null)) reasons.push("stage_not_running_without_output");
    if (job && (job.status !== "running" || job.current_stage !== "asset_planning")) reasons.push("job_not_running_at_asset_planning");
    const activeStages = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND status='running'").all(jobId) as Array<{ id: string }>;
    if (activeStages.length !== 1 || activeStages[0]?.id !== stageRunId) reasons.push("conflicting_active_stage");
    if (!run?.started_at) reasons.push("stage_start_time_missing");
    else {
        const age = db.prepare("SELECT (julianday(CURRENT_TIMESTAMP)-julianday(?))*24*60 AS minutes").get(run.started_at) as { minutes: number | null };
        if (age.minutes === null || age.minutes < MINIMUM_STALE_MINUTES) reasons.push("stage_not_stale");
    }
    const artifact = db.prepare("SELECT 1 FROM artifacts WHERE job_id=? AND stage='asset_planning' LIMIT 1").get(jobId);
    if (artifact) reasons.push("stage_artifact_exists");
    if (worker.state === "present") reasons.push("asset_planning_worker_active");
    else if (worker.state === "unknown") reasons.push("asset_planning_worker_state_unknown");
    if (hasTable(db, "operator_executions") && db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND stage_run_id=? AND status IN ('queued','executing') LIMIT 1").get(jobId, stageRunId)) reasons.push("active_operator_execution");
    if (hasTable(db, "operator_orchestrations") && db.prepare("SELECT 1 FROM operator_orchestrations WHERE job_id=? AND status IN ('running','waiting_approval','blocked_prerequisite','paused_failure','paused_operator','interrupted') LIMIT 1").get(jobId)) reasons.push("active_orchestration");
    return { eligible: reasons.length === 0, reasons, jobId, stageRunId, jobStatus: job?.status ?? null, currentStage: job?.current_stage ?? null,
        stageStatus: run?.status ?? null, attempt: run?.attempt ?? null, startedAt: run?.started_at ?? null, worker,
        disposition: null, cause: null, operatorUsername: null, recoveredAt: null };
}

/** Atomically records an unknown-cause interruption, fails the job through normal retryable lifecycle states, and appends operator audit. */
export function recoverOrphanedAssetPlanning(db: Database.Database, input: {
    jobId: string; confirmedJobId: string; stageRunId: string; expectedStartedAt: string; confirmedNoActiveWorker: true;
    operator: OperatorPrincipal; inspectWorkers?: (jobId: string) => AssetPlanningWorkerInspection;
    now?: () => Date;
}): AssetPlanningRecoveryResult {
    if (input.confirmedJobId !== input.jobId || input.confirmedNoActiveWorker !== true || !input.stageRunId || !input.expectedStartedAt) throw new Error("asset_planning_recovery_confirmation_mismatch");
    assertActiveOperator(db, input.operator);
    const workerCheck = input.inspectWorkers ?? inspectAssetPlanningWorkers;
    const tx = db.transaction(() => {
        assertActiveOperator(db, input.operator);
        const current = inspectOrphanedAssetPlanning(db, input.jobId, input.stageRunId, workerCheck);
        if (current.disposition === "interrupted") {
            const event = recoveryEvent(db, input.jobId, input.stageRunId)!;
            return { disposition: "already_interrupted" as const, jobId: input.jobId, stageRunId: input.stageRunId, recoveryEventId: event.id };
        }
        if (!current.eligible) throw new Error(`asset_planning_recovery_rejected:${current.reasons.join(",")}`);
        if (current.startedAt !== input.expectedStartedAt) throw new Error("asset_planning_recovery_stage_changed");
        const job = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(input.jobId) as { status: "running"; current_stage: string };
        assertJobTransition(job.status, "failed");
        const now = (input.now ?? (() => new Date()))().toISOString();
        const updateStage = db.prepare("UPDATE stage_runs SET status='failed',error=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND job_id=? AND stage='asset_planning' AND status='running' AND output_json IS NULL AND error IS NULL AND finished_at IS NULL").run(ERROR_MARKER, input.stageRunId, input.jobId);
        if (updateStage.changes !== 1) throw new Error("asset_planning_recovery_stage_changed");
        const updateJob = db.prepare("UPDATE jobs SET status='failed',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND current_stage='asset_planning'").run(input.jobId);
        if (updateJob.changes !== 1) throw new Error("asset_planning_recovery_job_changed");
        const payload = { action: "asset_planning_interrupted", actor: "operator", tool: "operator", risk_class: "low", result: "interrupted",
            jobId: input.jobId, stageRunId: input.stageRunId, operatorId: input.operator.id, operatorUsername: input.operator.username,
            cause: "unknown", observedCondition: "orphaned_worker_absent", reason: "The asset-planning worker was absent and no stage output or registered artifact existed.",
            recoveredAt: now, retryCreated: false, outputFabricated: false };
        const audit = db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(input.jobId, "asset_planning_interrupted", JSON.stringify(payload));
        db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(input.jobId, "pipeline_stage_failed", JSON.stringify({ stage: "asset_planning", stageRunId: input.stageRunId, error: ERROR_MARKER, operatorId: input.operator.id, operatorUsername: input.operator.username, cause: "unknown", recoveredAt: now }));
        return { disposition: "interrupted" as const, jobId: input.jobId, stageRunId: input.stageRunId, recoveryEventId: Number(audit.lastInsertRowid) };
    });
    return tx.immediate();
}
