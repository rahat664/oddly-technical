import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { sanitizeScriptProviderAttribution, SCRIPT_PROVIDER_SUBSTAGES, type ScriptProviderAttribution } from "./script-generation-attribution.js";

export const SCRIPT_GENERATION_LEDGER_ID = "oddly-technical:4C.4H:script:v2" as const;
export const SCRIPT_GENERATION_ATTEMPT_2_LEDGER_ID = "oddly-technical:4C.4H:script:v2:attempt-2:d737da6e-3775-4944-8a77-b518f61f379a" as const;
export const SCRIPT_GENERATION_LEDGER_LIMIT = 128 as const;
export const SCRIPT_GENERATION_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SCRIPT_GENERATION_LEDGER_PATH = path.resolve(SCRIPT_GENERATION_REPO_ROOT, "data", "phase-ledgers", "phase-4c4h-script.sqlite");
export const SCRIPT_GENERATION_ATTEMPT_2_STAGE_RUN_ID = "d737da6e-3775-4944-8a77-b518f61f379a" as const;
export const SCRIPT_GENERATION_ATTEMPT_3_STAGE_RUN_ID = "9d0b5822-cb12-489e-b278-ef5ccd69a9c5" as const;
export const SCRIPT_GENERATION_ATTEMPT_2_LEDGER_PATH = path.resolve(SCRIPT_GENERATION_REPO_ROOT, "data", "phase-ledgers", `phase-4c4h-script-${SCRIPT_GENERATION_ATTEMPT_2_STAGE_RUN_ID}.sqlite`);
export const SCRIPT_GENERATION_INVOCATION_LIMIT = 80 as const;
export const SCRIPT_GENERATION_ATTEMPT_1_STAGE_RUN_ID = "7fb54fdf-38ae-4ff9-8719-46a48ff69879" as const;

export interface ScriptLedgerBinding {
    phaseId: string;
    attemptId: string;
    jobId: string;
    stageRunId: string;
    ledgerPath: string;
}

export function scriptGenerationLedgerIdForBinding(binding: Pick<ScriptLedgerBinding, "stageRunId">): string {
    if (binding.stageRunId === SCRIPT_GENERATION_ATTEMPT_1_STAGE_RUN_ID) return SCRIPT_GENERATION_LEDGER_ID;
    if (binding.stageRunId === SCRIPT_GENERATION_ATTEMPT_2_STAGE_RUN_ID) return SCRIPT_GENERATION_ATTEMPT_2_LEDGER_ID;
    if (binding.stageRunId === SCRIPT_GENERATION_ATTEMPT_3_STAGE_RUN_ID) return `oddly-technical:4C.4H:script:v2:attempt-3:${binding.stageRunId}`;
    return `oddly-technical:4C.4H:script:v2:stage-run:${binding.stageRunId}`;
}

export function scriptInvocationLimitForBinding(binding: Pick<ScriptLedgerBinding, "stageRunId">): number {
    return binding.stageRunId === SCRIPT_GENERATION_ATTEMPT_1_STAGE_RUN_ID || binding.stageRunId === SCRIPT_GENERATION_ATTEMPT_2_STAGE_RUN_ID
        ? SCRIPT_GENERATION_LEDGER_LIMIT
        : SCRIPT_GENERATION_INVOCATION_LIMIT;
}

export type ScriptRequestOperation = "llm_inference" | "model_readiness" | "provider_health" | "other";
export type ScriptRequestOutcome = "succeeded" | "failed" | "interrupted";
export type ScriptInvocationState = "ready" | "claimed" | "completed" | "failed" | "recovery_required";

const TABLES = ["script_generation_ledger", "script_generation_invocations", "script_generation_attempts"] as const;

const SCHEMA = `
CREATE TABLE script_generation_ledger (
    ledger_id TEXT PRIMARY KEY,
    phase_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    stage_run_id TEXT NOT NULL,
    allowance INTEGER NOT NULL CHECK (allowance = 128),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE script_generation_invocations (
    invocation_id TEXT PRIMARY KEY,
    ledger_id TEXT NOT NULL REFERENCES script_generation_ledger(ledger_id),
    state TEXT NOT NULL CHECK (state IN ('ready','claimed','completed','failed','recovery_required')),
    owner_id TEXT,
    claimed_at TEXT,
    finished_at TEXT,
    failure_code TEXT,
    attempt_limit INTEGER NOT NULL CHECK (attempt_limit > 0 AND attempt_limit <= 128)
);
CREATE TABLE script_generation_attempts (
    admission_id TEXT PRIMARY KEY,
    invocation_id TEXT NOT NULL REFERENCES script_generation_invocations(invocation_id),
    attempt_sequence INTEGER NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('llm_inference','model_readiness','provider_health','other')),
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('admitted','succeeded','failed','interrupted')),
    failure_code TEXT,
    admitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at TEXT,
    attribution_version INTEGER NOT NULL DEFAULT 1 CHECK (attribution_version = 1),
    pipeline_stage TEXT NOT NULL DEFAULT 'script_generation' CHECK (pipeline_stage = 'script_generation'),
    substage TEXT NOT NULL DEFAULT 'unattributed' CHECK (substage IN (${SCRIPT_PROVIDER_SUBSTAGES.map(value => `'${value}'`).join(",")})),
    attribution_json TEXT NOT NULL DEFAULT '{}',
    UNIQUE(invocation_id, attempt_sequence)
);
CREATE INDEX script_generation_attempts_by_invocation ON script_generation_attempts(invocation_id, attempt_sequence);
`;

export function canonicalScriptLedgerBinding(binding: ScriptLedgerBinding): Omit<ScriptLedgerBinding, "ledgerPath"> & { ledgerPath: string } {
    return { ...binding, ledgerPath: path.resolve(binding.ledgerPath) };
}

/** Explicit one-time initializer. Runtime script execution never calls this. */
export function initializeScriptGenerationLedger(file: string, binding: Omit<ScriptLedgerBinding, "ledgerPath">, attemptLimit = scriptInvocationLimitForBinding(binding)): void {
    if (!Number.isInteger(attemptLimit) || attemptLimit < 1 || attemptLimit > SCRIPT_GENERATION_LEDGER_LIMIT || attemptLimit !== scriptInvocationLimitForBinding(binding))
        throw new Error("script_ledger_invocation_limit_mismatch");
    const target = path.resolve(file);
    if (fs.existsSync(target)) throw new Error("script_ledger_already_exists_refusing_overwrite");
    if (!fs.statSync(path.dirname(target)).isDirectory()) throw new Error("script_ledger_parent_invalid");
    let reservation: number;
    try { reservation = fs.openSync(target, "wx", 0o600); }
    catch { throw new Error("script_ledger_create_exclusive_failed"); }
    fs.closeSync(reservation);
    const db = new Database(target, { fileMustExist: true });
    try {
        db.pragma("journal_mode = DELETE");
        db.pragma("foreign_keys = ON");
        const tx = db.transaction(() => {
            db.exec(SCHEMA);
            db.prepare(`INSERT INTO script_generation_ledger(ledger_id,phase_id,attempt_id,job_id,stage_run_id,allowance)
                VALUES(?,?,?,?,?,?)`).run(scriptGenerationLedgerIdForBinding(binding), binding.phaseId, binding.attemptId, binding.jobId, binding.stageRunId, SCRIPT_GENERATION_LEDGER_LIMIT);
            db.prepare("INSERT INTO script_generation_invocations(invocation_id,ledger_id,state,attempt_limit) VALUES(?,?, 'ready',?)")
                .run(invocationIdentity(binding), scriptGenerationLedgerIdForBinding(binding), attemptLimit);
        });
        tx.immediate();
    } catch {
        // Preserve the incomplete file as evidence; execution will reject its schema.
        throw new Error("script_ledger_initialization_failed");
    } finally { db.close(); }
}

export function invocationIdentity(binding: Pick<ScriptLedgerBinding, "phaseId" | "attemptId" | "jobId" | "stageRunId">): string {
    return `${scriptGenerationLedgerIdForBinding(binding)}:${binding.phaseId}:${binding.attemptId}:${binding.jobId}:${binding.stageRunId}`;
}

export class ScriptGenerationLedger {
    private readonly db: Database.Database;
    private readonly identity: string;
    private readonly ledgerId: string;
    private readonly ownerId: string | undefined;
    private readonly hasDurableInvocationLimit: boolean;
    private readonly hasAttributionColumns: boolean;
    readonly binding: ScriptLedgerBinding;

    constructor(db: Database.Database, binding: ScriptLedgerBinding, ownerId?: string) {
        this.db = db;
        this.binding = canonicalScriptLedgerBinding(binding);
        this.identity = invocationIdentity(binding);
        this.ledgerId = scriptGenerationLedgerIdForBinding(binding);
        this.ownerId = ownerId;
        const attemptColumns = new Set((db.pragma("table_info(script_generation_attempts)") as {name:string}[]).map(column=>column.name));
        const attributionColumnCount = ["attribution_version", "pipeline_stage", "substage", "attribution_json"].filter(column=>attemptColumns.has(column)).length;
        if (attributionColumnCount !== 0 && attributionColumnCount !== 4) throw new Error("script_ledger_attribution_schema_invalid");
        this.hasAttributionColumns = attributionColumnCount === 4;
        db.pragma("foreign_keys = ON");
        db.pragma("busy_timeout = 5000");
        this.hasDurableInvocationLimit = (db.pragma("table_info(script_generation_invocations)") as {name:string}[]).some(column=>column.name==="attempt_limit");
        this.assertIntegrityAndBinding();
    }

    static openExisting(file: string, binding: ScriptLedgerBinding): ScriptGenerationLedger {
        const db = new Database(file, { fileMustExist: true });
        try { return new ScriptGenerationLedger(db, binding); }
        catch (error) { db.close(); throw error; }
    }

    /** Atomically claims the single authorized invocation. Claims are never auto-stolen. */
    claim(): { ledger: ScriptGenerationLedger; ownerId: string } {
        const ownerId = randomUUID();
        const claim = this.db.transaction(() => {
            const row = this.db.prepare("SELECT state FROM script_generation_invocations WHERE invocation_id=?").get(this.identity) as { state: ScriptInvocationState } | undefined;
            if (!row || row.state !== "ready") throw new Error(row?.state === "claimed" ? "script_invocation_recovery_required" : "script_invocation_not_available");
            const changed = this.db.prepare(`UPDATE script_generation_invocations SET state='claimed',owner_id=?,claimed_at=CURRENT_TIMESTAMP,
                finished_at=NULL,failure_code=NULL WHERE invocation_id=? AND state='ready'`).run(ownerId, this.identity).changes;
            if (changed !== 1) throw new Error("script_invocation_claim_conflict");
        });
        claim.immediate();
        return { ledger: new ScriptGenerationLedger(this.db, this.binding, ownerId), ownerId };
    }

    admit(input: { operation: ScriptRequestOperation; provider: string; model: string; attribution?: ScriptProviderAttribution }): string {
        if (!this.ownerId) throw new Error("script_ledger_invocation_context_missing");
        if (!input.provider.trim() || !input.model.trim()) throw new Error("script_ledger_provider_identity_invalid");
        const attribution = sanitizeScriptProviderAttribution(input.attribution ?? { substage: "unattributed" });
        if (!this.hasAttributionColumns && attribution.substage !== "unattributed")
            throw new Error("script_ledger_attribution_schema_required");
        const admissionId = randomUUID();
        const admit = this.db.transaction(() => {
            const invocation = this.db.prepare(`SELECT state,owner_id${this.hasDurableInvocationLimit ? ",attempt_limit" : ""} FROM script_generation_invocations WHERE invocation_id=?`).get(this.identity) as {state:string;owner_id:string|null;attempt_limit?:number}|undefined;
            if (!invocation || invocation.state !== "claimed" || invocation.owner_id !== this.ownerId) throw new Error("script_ledger_invocation_owner_mismatch");
            const used = (this.db.prepare("SELECT COUNT(*) AS n FROM script_generation_attempts WHERE invocation_id=?").get(this.identity) as {n:number}).n;
            const allowance = this.db.prepare("SELECT allowance FROM script_generation_ledger WHERE ledger_id=?").get(this.ledgerId) as {allowance:number}|undefined;
            const invocationLimit=invocation.attempt_limit ?? SCRIPT_GENERATION_LEDGER_LIMIT;
            if (!allowance || used >= Math.min(allowance.allowance, invocationLimit)) throw new Error("script_generation_http_attempt_budget_exhausted");
            if (this.hasAttributionColumns) {
                this.db.prepare(`INSERT INTO script_generation_attempts(admission_id,invocation_id,attempt_sequence,operation,provider,model,status,
                    attribution_version,pipeline_stage,substage,attribution_json)
                    VALUES(?,?,?,?,?,?,'admitted',1,'script_generation',?,?)`)
                    .run(admissionId, this.identity, used + 1, input.operation, input.provider, input.model,
                        attribution.substage, JSON.stringify(attribution));
            } else {
                this.db.prepare(`INSERT INTO script_generation_attempts(admission_id,invocation_id,attempt_sequence,operation,provider,model,status)
                    VALUES(?,?,?,?,?,?,'admitted')`).run(admissionId, this.identity, used + 1, input.operation, input.provider, input.model);
            }
        });
        admit.immediate();
        return admissionId;
    }

    finish(admissionId: string, outcome: ScriptRequestOutcome, failureCode?: string): void {
        if (!this.ownerId) throw new Error("script_ledger_invocation_context_missing");
        const code = failureCode?.toLowerCase().replace(/[^a-z0-9_-]/gu, "").slice(0, 64) ?? null;
        const result = this.db.prepare(`UPDATE script_generation_attempts SET status=?,failure_code=?,finished_at=CURRENT_TIMESTAMP
            WHERE admission_id=? AND invocation_id=? AND status='admitted' AND EXISTS(
                SELECT 1 FROM script_generation_invocations WHERE invocation_id=? AND state='claimed' AND owner_id=?
            )`).run(outcome, code, admissionId, this.identity, this.identity, this.ownerId);
        if (result.changes !== 1) throw new Error("script_ledger_outcome_update_failed");
    }

    finishInvocation(state: Exclude<ScriptInvocationState, "ready" | "claimed">, failureCode?: string): void {
        if (!this.ownerId) throw new Error("script_ledger_invocation_context_missing");
        const code = failureCode?.toLowerCase().replace(/[^a-z0-9_-]/gu, "").slice(0, 64) ?? null;
        const result = this.db.prepare(`UPDATE script_generation_invocations SET state=?,finished_at=CURRENT_TIMESTAMP,failure_code=?
            WHERE invocation_id=? AND state='claimed' AND owner_id=?`).run(state, code, this.identity, this.ownerId);
        if (result.changes !== 1) throw new Error("script_ledger_invocation_finish_failed");
    }

    snapshot(): { allowance: number; consumed: number; remaining: number; failed: number; unresolvedAttempts: number; invocationState: ScriptInvocationState } {
        const meta = this.db.prepare("SELECT allowance FROM script_generation_ledger WHERE ledger_id=?").get(this.ledgerId) as { allowance: number };
        const inv = this.db.prepare("SELECT state FROM script_generation_invocations WHERE invocation_id=?").get(this.identity) as { state: ScriptInvocationState };
        const rows = this.db.prepare(`SELECT COUNT(*) AS consumed,
            SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN status='admitted' THEN 1 ELSE 0 END) AS unresolved
            FROM script_generation_attempts WHERE invocation_id=?`).get(this.identity) as { consumed: number; failed: number | null; unresolved: number | null };
        return { allowance: meta.allowance, consumed: rows.consumed, remaining: meta.allowance - rows.consumed, failed: rows.failed ?? 0, unresolvedAttempts: rows.unresolved ?? 0, invocationState: inv.state };
    }

    accountingSnapshot(): {
        invocationId: string; stageRunId: string; attemptLimit: number; ledgerAllowance: number; invocationState: ScriptInvocationState;
        admitted: number; byOperation: Array<{operation:string;status:string;count:number}>;
        bySubstage: Array<{operation:string;substage:string;status:string;count:number}>;
        inferenceAdmissions: number; attributedInferenceAdmissions: number; unattributedInferenceAdmissions: number;
        successfulTransports: number; failedTransports: number; unresolvedAdmissions: number;
        remainingInvocationAllowance: number; remainingLedgerAllowance: number; attributionConsistent: boolean;
        attributionSchemaAvailable: boolean; firstAdmissionSequence: number|null; lastAdmissionSequence: number|null;
    } {
        const snapshot = this.snapshot();
        const byOperation = this.db.prepare(`SELECT operation,status,COUNT(*) AS count FROM script_generation_attempts WHERE invocation_id=? GROUP BY operation,status ORDER BY operation,status`).all(this.identity) as Array<{operation:string;status:string;count:number}>;
        const substageExpr = this.hasAttributionColumns ? "COALESCE(substage,'unattributed')" : "'unattributed'";
        const bySubstage = this.db.prepare(`SELECT operation,${substageExpr} AS substage,status,COUNT(*) AS count FROM script_generation_attempts WHERE invocation_id=? GROUP BY operation,substage,status ORDER BY operation,substage,status`).all(this.identity) as Array<{operation:string;substage:string;status:string;count:number}>;
        const inferenceAdmissions = byOperation.filter(row=>row.operation==="llm_inference").reduce((sum,row)=>sum+row.count,0);
        const attributedInferenceAdmissions = bySubstage.filter(row=>row.operation==="llm_inference"&&row.substage!=="unattributed").reduce((sum,row)=>sum+row.count,0);
        const unattributedInferenceAdmissions = bySubstage.filter(row=>row.operation==="llm_inference"&&row.substage==="unattributed").reduce((sum,row)=>sum+row.count,0);
        const transportCount = (status:string) => byOperation.filter(row=>row.status===status).reduce((sum,row)=>sum+row.count,0);
        const attributionPartition = attributedInferenceAdmissions + unattributedInferenceAdmissions;
        const range = this.db.prepare(`SELECT MIN(attempt_sequence) AS first,MAX(attempt_sequence) AS last FROM script_generation_attempts WHERE invocation_id=?`).get(this.identity) as {first:number|null;last:number|null};
        return {
            invocationId:this.identity, stageRunId:this.binding.stageRunId, attemptLimit:this.invocationLimit,
            ledgerAllowance:snapshot.allowance, invocationState:snapshot.invocationState, admitted:snapshot.consumed, byOperation, bySubstage,
            inferenceAdmissions, attributedInferenceAdmissions, unattributedInferenceAdmissions,
            successfulTransports:transportCount("succeeded"), failedTransports:transportCount("failed"), unresolvedAdmissions:transportCount("admitted"),
            remainingInvocationAllowance:Math.max(0,this.invocationLimit-snapshot.consumed),
            remainingLedgerAllowance:Math.max(0,snapshot.allowance-snapshot.consumed),
            attributionConsistent:attributionPartition===inferenceAdmissions,
            attributionSchemaAvailable:this.hasAttributionColumns,
            firstAdmissionSequence:range.first, lastAdmissionSequence:range.last,
        };
    }

    get invocationLimit(): number {
        const row=this.db.prepare(`SELECT ${this.hasDurableInvocationLimit ? "attempt_limit" : "128 AS attempt_limit"} FROM script_generation_invocations WHERE invocation_id=?`).get(this.identity) as {attempt_limit:number}|undefined;
        if(!row)throw new Error("script_ledger_invocation_missing");
        return row.attempt_limit;
    }

    close(): void { this.db.close(); }

    private assertIntegrityAndBinding(): void {
        const tables = new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row => row.name));
        if (TABLES.some(table => !tables.has(table))) throw new Error("script_ledger_schema_invalid");
        const expected: Record<string, string[]> = {
            script_generation_ledger: ["ledger_id","phase_id","attempt_id","job_id","stage_run_id","allowance","created_at"],
            script_generation_invocations: ["invocation_id","ledger_id","state","owner_id","claimed_at","finished_at","failure_code"],
            script_generation_attempts: ["admission_id","invocation_id","attempt_sequence","operation","provider","model","status","failure_code","admitted_at","finished_at"],
        };
        for (const [table, columns] of Object.entries(expected)) {
            const actual = new Set((this.db.pragma(`table_info(${table})`) as {name:string}[]).map(row => row.name));
            if (columns.some(column => !actual.has(column))) throw new Error("script_ledger_schema_invalid");
        }
        const integrity = this.db.pragma("integrity_check") as Array<{integrity_check:string}>;
        if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") throw new Error("script_ledger_integrity_failed");
        const meta = this.db.prepare("SELECT * FROM script_generation_ledger WHERE ledger_id=?").get(this.ledgerId) as Record<string,unknown>|undefined;
        if (!meta || meta.phase_id !== this.binding.phaseId || meta.attempt_id !== this.binding.attemptId || meta.job_id !== this.binding.jobId || meta.stage_run_id !== this.binding.stageRunId || meta.allowance !== SCRIPT_GENERATION_LEDGER_LIMIT) throw new Error("script_ledger_binding_mismatch");
        const invocation = this.db.prepare(`SELECT invocation_id${this.hasDurableInvocationLimit ? ",attempt_limit" : ""} FROM script_generation_invocations WHERE invocation_id=? AND ledger_id=?`).get(this.identity, this.ledgerId) as {invocation_id:string;attempt_limit?:number}|undefined;
        if (!invocation) throw new Error("script_ledger_invocation_missing");
        const invocationLimit=invocation.attempt_limit ?? SCRIPT_GENERATION_LEDGER_LIMIT;
        if (!this.hasDurableInvocationLimit && invocationLimit !== scriptInvocationLimitForBinding(this.binding)) throw new Error("script_ledger_invocation_limit_missing");
        if (invocationLimit !== scriptInvocationLimitForBinding(this.binding) || invocationLimit > meta.allowance) throw new Error("script_ledger_invocation_limit_mismatch");
        if (this.hasDurableInvocationLimit && invocationLimit !== SCRIPT_GENERATION_LEDGER_LIMIT && invocationLimit !== SCRIPT_GENERATION_INVOCATION_LIMIT) throw new Error("script_ledger_invocation_limit_invalid");
        const attempts = this.db.prepare("SELECT COUNT(*) AS n,COUNT(DISTINCT attempt_sequence) AS sequences,MIN(attempt_sequence) AS first,MAX(attempt_sequence) AS last FROM script_generation_attempts WHERE invocation_id=?").get(this.identity) as {n:number;sequences:number;first:number|null;last:number|null};
        if (attempts.n > Math.min(meta.allowance, invocationLimit) || attempts.n !== attempts.sequences || (attempts.n > 0 && (attempts.first !== 1 || attempts.last !== attempts.n))) throw new Error("script_ledger_attempt_history_invalid");
        if (this.hasAttributionColumns) {
            const rows = this.db.prepare("SELECT attribution_version,pipeline_stage,substage,attribution_json FROM script_generation_attempts WHERE invocation_id=?").all(this.identity) as Array<{attribution_version:number;pipeline_stage:string;substage:string;attribution_json:string}>;
            for (const row of rows) {
                let parsed: unknown;
                try { parsed = JSON.parse(row.attribution_json); } catch { throw new Error("script_ledger_attribution_json_invalid"); }
                if (row.attribution_version !== 1 || row.pipeline_stage !== "script_generation" || !SCRIPT_PROVIDER_SUBSTAGES.includes(row.substage as any) ||
                    !parsed || typeof parsed !== "object" || (parsed as any).substage !== row.substage)
                    throw new Error("script_ledger_attribution_record_invalid");
                try { sanitizeScriptProviderAttribution(parsed as ScriptProviderAttribution); }
                catch { throw new Error("script_ledger_attribution_record_invalid"); }
            }
        }
    }
}
