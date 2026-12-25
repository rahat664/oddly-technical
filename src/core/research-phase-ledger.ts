import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { ResearchBudgetOperation } from "./research-budget.js";

export const PHASE_4C4H_ID="4C.4H" as const;
export const PHASE_4C4H_LLM_ALLOWANCE=128 as const;
export const PHASE_4C4H_LEDGER_PATH=path.resolve(process.cwd(),"data","phase-ledgers","phase-4c4h.sqlite");

const AUTHORIZED_HISTORICAL_READINESS={
    reconciliationId:"4c4h-model-readiness-get-20261022-140452-140453",
    attemptId:"4a42dbdb-121f-4944-8208-86f58c7ba2df",
    jobId:"2f41f11c-bb62-479e-8d82-6f587ce18c94",
    stageRunId:"fbbc286f-05d6-494d-ac5a-5667613dacfa",
    discoveryRunId:"61e06b6f-75f5-4dad-ab65-b2f8d2e9ba6e",
    operation:"model_readiness",
    provider:"llama.cpp",
    model:"oddly-qwen3-4b",
    method:"GET",
    endpoint:"http://127.0.0.1:8080/v1/models",
    windowStart:"2026-10-22 14:04:52",
    windowEnd:"2026-10-22 14:04:53",
    eventTimeInterpretation:"recorded_naive_event_window_timezone_unspecified_no_exact_instant_asserted",
    quantity:1,
    status:"historical_reconciled",
    reason:"operator_authorized_count_of_one_historically_unmetered_model_readiness_request",
    provenance:[
        {eventId:31,type:"research_claim_extraction_chunk_failed",createdAt:"2026-10-22 14:04:53",extractionId:"c37375b0-914e-4034-bbb0-329e1f1b137a"},
        {eventId:32,type:"research_claim_extraction_failed",createdAt:"2026-10-22 14:04:53",extractionId:"c37375b0-914e-4034-bbb0-329e1f1b137a"},
    ],
} as const;

export interface HistoricalReconciliationResult { reconciliationId:string;created:boolean;effectiveConsumed:number;remaining:number }

export interface PhaseLlmAttemptLedger {
    admit(input:{attemptId:string;operation:ResearchBudgetOperation;sourceId:string|null;provider:string;model:string;invocationId?:string}):string;
    finish(callId:string,outcome:"succeeded"|"failed"|"interrupted",failureCode?:string):void;
}

export class PhaseLlmBudgetExceeded extends Error {
    constructor(){super("phase_4c4h_llm_budget_exhausted");}
}

export class ResearchPhaseLedger implements PhaseLlmAttemptLedger {
    readonly phaseId=PHASE_4C4H_ID;
    readonly allowance=PHASE_4C4H_LLM_ALLOWANCE;
    private readonly db:Database.Database;

    constructor(db:Database.Database,initializeSchema=true,requireInvocationSchema=true){
        this.db=db;
        db.pragma("foreign_keys = ON");
        db.pragma("busy_timeout = 10000");
        const tableNames=(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'research_phase_%'").all() as {name:string}[]).map(row=>row.name);
        const expectedNames=["research_phase_budget","research_phase_attempts","research_phase_llm_calls","research_phase_events"];
        if(tableNames.length && expectedNames.some(name=>!tableNames.includes(name)))throw new Error("phase_llm_ledger_schema_invalid");
        if(initializeSchema) db.exec(`
            CREATE TABLE IF NOT EXISTS research_phase_budget (
                phase_id TEXT PRIMARY KEY,
                allowance INTEGER NOT NULL CHECK (allowance = 128),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS research_phase_attempts (
                attempt_id TEXT PRIMARY KEY,
                phase_id TEXT NOT NULL REFERENCES research_phase_budget(phase_id),
                job_id TEXT NOT NULL,
                database_path TEXT NOT NULL,
                artifact_root TEXT NOT NULL,
                started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS research_phase_llm_calls (
                call_id TEXT PRIMARY KEY,
                phase_id TEXT NOT NULL REFERENCES research_phase_budget(phase_id),
                attempt_id TEXT NOT NULL REFERENCES research_phase_attempts(attempt_id),
                operation TEXT NOT NULL,
                source_id TEXT,
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('admitted','succeeded','failed','interrupted')),
                failure_code TEXT,
                admitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                finished_at TEXT
            );
            CREATE TABLE IF NOT EXISTS research_phase_events (
                event_id TEXT PRIMARY KEY,
                phase_id TEXT NOT NULL REFERENCES research_phase_budget(phase_id),
                attempt_id TEXT NOT NULL REFERENCES research_phase_attempts(attempt_id),
                event_type TEXT NOT NULL,
                reason_code TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS research_phase_reconciliations (
                reconciliation_id TEXT PRIMARY KEY,
                phase_id TEXT NOT NULL REFERENCES research_phase_budget(phase_id),
                attempt_id TEXT NOT NULL REFERENCES research_phase_attempts(attempt_id),
                job_id TEXT NOT NULL,
                stage_run_id TEXT NOT NULL,
                discovery_run_id TEXT NOT NULL,
                operation TEXT NOT NULL CHECK(operation='model_readiness'),
                provider TEXT NOT NULL CHECK(provider='llama.cpp'),
                model TEXT NOT NULL CHECK(model='oddly-qwen3-4b'),
                http_method TEXT NOT NULL CHECK(http_method='GET'),
                endpoint TEXT NOT NULL,
                event_window_start TEXT NOT NULL,
                event_window_end TEXT NOT NULL,
                event_time_interpretation TEXT NOT NULL,
                quantity INTEGER NOT NULL CHECK(quantity=1),
                reason TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status='historical_reconciled'),
                provenance_json TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS research_phase_invocations (
                invocation_id TEXT PRIMARY KEY,
                phase_id TEXT NOT NULL REFERENCES research_phase_budget(phase_id),
                attempt_id TEXT NOT NULL REFERENCES research_phase_attempts(attempt_id),
                job_id TEXT NOT NULL,
                stage_run_id TEXT NOT NULL,
                max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 128),
                status TEXT NOT NULL CHECK(status IN ('running','completed','failed','interrupted')),
                started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                finished_at TEXT,
                CHECK((status='running' AND finished_at IS NULL) OR (status!='running' AND finished_at IS NOT NULL))
            );
            CREATE TABLE IF NOT EXISTS research_phase_invocation_calls (
                call_id TEXT PRIMARY KEY REFERENCES research_phase_llm_calls(call_id),
                invocation_id TEXT NOT NULL REFERENCES research_phase_invocations(invocation_id)
            );
            CREATE TRIGGER IF NOT EXISTS research_phase_invocations_terminal BEFORE UPDATE ON research_phase_invocations
                WHEN OLD.status!='running' OR NEW.status='running' OR NEW.invocation_id!=OLD.invocation_id OR NEW.phase_id!=OLD.phase_id OR
                    NEW.attempt_id!=OLD.attempt_id OR NEW.job_id!=OLD.job_id OR NEW.stage_run_id!=OLD.stage_run_id OR NEW.max_attempts!=OLD.max_attempts OR NEW.started_at!=OLD.started_at
                BEGIN SELECT RAISE(ABORT,'phase_invocation_history_immutable'); END;
            CREATE TRIGGER IF NOT EXISTS research_phase_invocations_delete BEFORE DELETE ON research_phase_invocations
                BEGIN SELECT RAISE(ABORT,'phase_invocation_history_immutable'); END;
            CREATE TRIGGER IF NOT EXISTS research_phase_invocation_calls_update BEFORE UPDATE ON research_phase_invocation_calls
                BEGIN SELECT RAISE(ABORT,'phase_invocation_calls_immutable'); END;
            CREATE TRIGGER IF NOT EXISTS research_phase_invocation_calls_delete BEFORE DELETE ON research_phase_invocation_calls
                BEGIN SELECT RAISE(ABORT,'phase_invocation_calls_immutable'); END;
            CREATE TRIGGER IF NOT EXISTS research_phase_reconciliations_no_update
            BEFORE UPDATE ON research_phase_reconciliations BEGIN SELECT RAISE(ABORT,'phase_reconciliation_append_only'); END;
            CREATE TRIGGER IF NOT EXISTS research_phase_reconciliations_no_delete
            BEFORE DELETE ON research_phase_reconciliations BEGIN SELECT RAISE(ABORT,'phase_reconciliation_append_only'); END;
            CREATE INDEX IF NOT EXISTS idx_research_phase_calls_attempt ON research_phase_llm_calls(phase_id,attempt_id,admitted_at);
        `);
        const existing=db.prepare("SELECT allowance FROM research_phase_budget WHERE phase_id=?").get(this.phaseId) as {allowance:number}|undefined;
        if(existing && existing.allowance!==this.allowance)throw new Error("phase_llm_ledger_allowance_mismatch");
        if(!existing && initializeSchema)db.prepare("INSERT INTO research_phase_budget(phase_id,allowance) VALUES(?,?)").run(this.phaseId,this.allowance);
        if(!existing&&!initializeSchema)throw new Error("phase_llm_ledger_corrupt");
        this.assertSchema(requireInvocationSchema);
    }

    static openDurable():ResearchPhaseLedger {
        const dbPath=PHASE_4C4H_LEDGER_PATH;
        fs.mkdirSync(path.dirname(dbPath),{recursive:true});
        const db=new Database(dbPath);
        db.pragma("journal_mode = WAL");
        db.pragma("synchronous = FULL");
        try{return new ResearchPhaseLedger(db);}catch(error){db.close();throw error;}
    }

    /** Opens the already initialized canonical ledger; unlike openDurable this never creates it. */
    static openExistingDurable(requireInvocationSchema=true):ResearchPhaseLedger {
        const dbPath=PHASE_4C4H_LEDGER_PATH;
        if(!fs.existsSync(dbPath))throw new Error("phase_llm_ledger_missing");
        const db=new Database(dbPath,{fileMustExist:true});
        try {
            const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
            const required=["research_phase_budget","research_phase_attempts","research_phase_llm_calls","research_phase_events","research_phase_reconciliations",
                ...(requireInvocationSchema?["research_phase_invocations","research_phase_invocation_calls"]:[])];
            if(required.some(name=>!tables.has(name)))throw new Error("phase_llm_ledger_schema_invalid");
            const phase=db.prepare("SELECT allowance FROM research_phase_budget WHERE phase_id=?").get(PHASE_4C4H_ID) as {allowance:number}|undefined;
            if(!phase || phase.allowance!==PHASE_4C4H_LLM_ALLOWANCE)throw new Error("phase_llm_ledger_corrupt");
            return new ResearchPhaseLedger(db,false,requireInvocationSchema);
        } catch(error) {
            db.close();
            throw error;
        }
    }

    /** Explicit append-only schema migration for durable invocation caps. */
    static migrateInvocationSchemaDurable():void {
        const dbPath=PHASE_4C4H_LEDGER_PATH;
        if(!fs.existsSync(dbPath))throw new Error("phase_llm_ledger_missing");
        const db=new Database(dbPath,{fileMustExist:true});
        db.pragma("busy_timeout = 10000");
        try {
            const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
            const legacy=["research_phase_budget","research_phase_attempts","research_phase_llm_calls","research_phase_events","research_phase_reconciliations"];
            if(legacy.some(name=>!tables.has(name)))throw new Error("phase_llm_ledger_schema_invalid");
            const migrate=db.transaction(()=>{
                db.exec(`CREATE TABLE IF NOT EXISTS research_phase_invocations (
                    invocation_id TEXT PRIMARY KEY, phase_id TEXT NOT NULL REFERENCES research_phase_budget(phase_id),
                    attempt_id TEXT NOT NULL REFERENCES research_phase_attempts(attempt_id), job_id TEXT NOT NULL, stage_run_id TEXT NOT NULL,
                    max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 128),
                    status TEXT NOT NULL CHECK(status IN ('running','completed','failed','interrupted')),
                    started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, finished_at TEXT,
                    CHECK((status='running' AND finished_at IS NULL) OR (status!='running' AND finished_at IS NOT NULL))
                );
                CREATE TABLE IF NOT EXISTS research_phase_invocation_calls (
                    call_id TEXT PRIMARY KEY REFERENCES research_phase_llm_calls(call_id),
                    invocation_id TEXT NOT NULL REFERENCES research_phase_invocations(invocation_id)
                );
                CREATE TRIGGER IF NOT EXISTS research_phase_invocations_terminal BEFORE UPDATE ON research_phase_invocations
                    WHEN OLD.status!='running' OR NEW.status='running' OR NEW.invocation_id!=OLD.invocation_id OR NEW.phase_id!=OLD.phase_id OR
                        NEW.attempt_id!=OLD.attempt_id OR NEW.job_id!=OLD.job_id OR NEW.stage_run_id!=OLD.stage_run_id OR NEW.max_attempts!=OLD.max_attempts OR NEW.started_at!=OLD.started_at
                    BEGIN SELECT RAISE(ABORT,'phase_invocation_history_immutable'); END;
                CREATE TRIGGER IF NOT EXISTS research_phase_invocations_delete BEFORE DELETE ON research_phase_invocations
                    BEGIN SELECT RAISE(ABORT,'phase_invocation_history_immutable'); END;
                CREATE TRIGGER IF NOT EXISTS research_phase_invocation_calls_update BEFORE UPDATE ON research_phase_invocation_calls
                    BEGIN SELECT RAISE(ABORT,'phase_invocation_calls_immutable'); END;
                CREATE TRIGGER IF NOT EXISTS research_phase_invocation_calls_delete BEFORE DELETE ON research_phase_invocation_calls
                    BEGIN SELECT RAISE(ABORT,'phase_invocation_calls_immutable'); END;`);
            });
            migrate.immediate();
        } finally { db.close(); }
    }

    registerAttempt(input:{attemptId:string;jobId:string;database:Database.Database;databasePath:string;artifactRoot:string}):void {
        if(!input.attemptId || !input.jobId || !input.databasePath || !input.artifactRoot)throw new Error("phase_llm_attempt_metadata_invalid");
        if(this.db.name===":memory:" || !fs.existsSync(this.db.name))throw new Error("phase_llm_ledger_must_be_durable");
        const ledgerPath=canonicalPath(this.db.name);
        const resolved=assertIsolatedPhasePaths({databasePath:input.databasePath,artifactRoot:input.artifactRoot,ledgerPath,
            productionDatabasePath:path.resolve(process.cwd(),"data","harness.db"),sharedArtifactRoot:path.resolve(process.cwd(),"data","artifacts")});
        if(canonicalPath(input.database.name)!==resolved.databasePath)throw new Error("phase_llm_database_binding_mismatch");
        const job=input.database.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(input.jobId) as {status:string;current_stage:string|null}|undefined;
        if(!job)throw new Error("phase_llm_job_missing");
        const jobCount=(input.database.prepare("SELECT COUNT(*) AS n FROM jobs").get() as {n:number}).n;
        const prior=(this.db.prepare("SELECT database_path,artifact_root,job_id FROM research_phase_attempts WHERE phase_id=? AND job_id=? ORDER BY started_at LIMIT 1").get(this.phaseId,input.jobId) as {database_path:string;artifact_root:string;job_id:string}|undefined);
        if(prior && (prior.database_path!==resolved.databasePath || prior.artifact_root!==resolved.artifactRoot))throw new Error("phase_llm_job_is_bound_to_different_isolated_paths");
        if(!prior){
            const approvals=(input.database.prepare("SELECT COUNT(*) AS n FROM approvals").get() as {n:number}).n;
            const stageRuns=(input.database.prepare("SELECT COUNT(*) AS n FROM stage_runs").get() as {n:number}).n;
            if(jobCount!==1 || approvals!==0 || stageRuns!==1 || job.status!=="running" || job.current_stage!=="topic_evaluation")
                throw new Error("phase_llm_initial_job_must_be_fresh_and_unapproved_at_topic_evaluation");
        }
        const insert=this.db.prepare(`INSERT INTO research_phase_attempts(attempt_id,phase_id,job_id,database_path,artifact_root)
            VALUES(?,?,?,?,?)`);
        try{insert.run(input.attemptId,this.phaseId,input.jobId,resolved.databasePath,resolved.artifactRoot);}
        catch{throw new Error("phase_llm_attempt_registration_failed");}
    }

    assertAttemptBindings(input:{attemptId:string;jobId:string;database:Database.Database;artifactRoot:string}):void {
        const row=this.db.prepare("SELECT job_id,database_path,artifact_root FROM research_phase_attempts WHERE phase_id=? AND attempt_id=?").get(this.phaseId,input.attemptId) as {job_id:string;database_path:string;artifact_root:string}|undefined;
        if(!row || row.job_id!==input.jobId || canonicalPath(input.database.name)!==row.database_path || canonicalPath(input.artifactRoot)!==row.artifact_root)
            throw new Error("phase_llm_isolated_binding_invalid");
        assertIsolatedPhasePaths({databasePath:row.database_path,artifactRoot:row.artifact_root,ledgerPath:canonicalPath(this.db.name),
            productionDatabasePath:path.resolve(process.cwd(),"data","harness.db"),sharedArtifactRoot:path.resolve(process.cwd(),"data","artifacts")});
    }

    beginInvocation(input:{invocationId:string;attemptId:string;jobId:string;stageRunId:string;database:Database.Database;maxAttempts:number}):void {
        if(!input.invocationId||!input.stageRunId||!Number.isInteger(input.maxAttempts)||input.maxAttempts<1||input.maxAttempts>128)
            throw new Error("phase_llm_invocation_binding_invalid");
        const stage=input.database.prepare("SELECT status FROM stage_runs WHERE id=? AND job_id=? AND stage='research'").get(input.stageRunId,input.jobId) as {status:string}|undefined;
        const job=input.database.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(input.jobId) as {status:string;current_stage:string|null}|undefined;
        if(!stage||stage.status!=="running"||job?.status!=="running"||job.current_stage!=="research")
            throw new Error("phase_llm_invocation_stage_binding_invalid");
        const begin=this.db.transaction(()=>{
            if(!this.db.prepare("SELECT 1 FROM research_phase_attempts WHERE phase_id=? AND attempt_id=? AND job_id=?").get(this.phaseId,input.attemptId,input.jobId))
                throw new Error("phase_llm_attempt_not_registered");
            this.db.prepare(`INSERT INTO research_phase_invocations(invocation_id,phase_id,attempt_id,job_id,stage_run_id,max_attempts,status)
                VALUES(?,?,?,?,?,?,'running')`).run(input.invocationId,this.phaseId,input.attemptId,input.jobId,input.stageRunId,input.maxAttempts);
        });
        try{begin.immediate();}catch(error){if(error instanceof Error&&error.message==="phase_llm_attempt_not_registered")throw error;throw new Error("phase_llm_invocation_already_claimed_or_invalid");}
    }

    finishInvocation(invocationId:string,outcome:"completed"|"failed"|"interrupted"):void {
        const result=this.db.prepare("UPDATE research_phase_invocations SET status=?,finished_at=CURRENT_TIMESTAMP WHERE phase_id=? AND invocation_id=? AND status='running'")
            .run(outcome,this.phaseId,invocationId);
        if(result.changes!==1)throw new Error("phase_llm_invocation_finalization_failed");
    }

    invocationSnapshot(invocationId:string):{invocationId:string;attemptId:string;jobId:string;stageRunId:string;maxAttempts:number;status:string;admitted:number}|undefined {
        return this.db.prepare(`SELECT i.invocation_id AS invocationId,i.attempt_id AS attemptId,i.job_id AS jobId,i.stage_run_id AS stageRunId,
            i.max_attempts AS maxAttempts,i.status,(SELECT COUNT(*) FROM research_phase_invocation_calls c WHERE c.invocation_id=i.invocation_id) AS admitted
            FROM research_phase_invocations i WHERE i.phase_id=? AND i.invocation_id=?`).get(this.phaseId,invocationId) as any;
    }

    activeInvocationCount():number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM research_phase_invocations WHERE phase_id=? AND status='running'").get(this.phaseId) as {n:number}).n;
    }

    invocationForStageRun(stageRunId:string):{invocationId:string;maxAttempts:number;status:string;admitted:number}|undefined {
        return this.db.prepare(`SELECT i.invocation_id AS invocationId,i.max_attempts AS maxAttempts,i.status,
            (SELECT COUNT(*) FROM research_phase_invocation_calls c WHERE c.invocation_id=i.invocation_id) AS admitted
            FROM research_phase_invocations i WHERE i.phase_id=? AND i.stage_run_id=? ORDER BY i.started_at DESC LIMIT 1`)
            .get(this.phaseId,stageRunId) as {invocationId:string;maxAttempts:number;status:string;admitted:number}|undefined;
    }

    admit(input:{attemptId:string;operation:ResearchBudgetOperation;sourceId:string|null;provider:string;model:string;invocationId?:string}):string {
        const callId=randomUUID();
        const reserve=this.db.transaction(()=>{
            const metadata=this.db.prepare("SELECT allowance FROM research_phase_budget WHERE phase_id=?").get(this.phaseId) as {allowance:number}|undefined;
            if(!metadata || metadata.allowance!==this.allowance)throw new Error("phase_llm_ledger_corrupt");
            if(!this.db.prepare("SELECT 1 FROM research_phase_attempts WHERE phase_id=? AND attempt_id=?").get(this.phaseId,input.attemptId))
                throw new Error("phase_llm_attempt_not_registered");
            if(input.invocationId){
                const invocation=this.db.prepare("SELECT attempt_id,max_attempts,status FROM research_phase_invocations WHERE phase_id=? AND invocation_id=?")
                    .get(this.phaseId,input.invocationId) as {attempt_id:string;max_attempts:number;status:string}|undefined;
                if(!invocation||invocation.attempt_id!==input.attemptId||invocation.status!=="running")throw new Error("phase_llm_invocation_binding_invalid");
                const invocationUsed=(this.db.prepare("SELECT COUNT(*) AS n FROM research_phase_invocation_calls WHERE invocation_id=?").get(input.invocationId) as {n:number}).n;
                if(invocationUsed>=invocation.max_attempts){
                    this.db.prepare("INSERT INTO research_phase_events(event_id,phase_id,attempt_id,event_type,reason_code) VALUES(?,?,?,'budget_denied','invocation_allowance_exhausted')")
                        .run(randomUUID(),this.phaseId,input.attemptId);
                    return false;
                }
            }
            const used=this.effectiveUsage();
            if(used>=metadata.allowance){
                this.db.prepare("INSERT INTO research_phase_events(event_id,phase_id,attempt_id,event_type,reason_code) VALUES(?,?,?,'budget_denied','phase_allowance_exhausted')")
                    .run(randomUUID(),this.phaseId,input.attemptId);
                return false;
            }
            this.db.prepare(`INSERT INTO research_phase_llm_calls(call_id,phase_id,attempt_id,operation,source_id,provider,model,status)
                VALUES(?,?,?,?,?,?,?,'admitted')`).run(callId,this.phaseId,input.attemptId,input.operation,input.sourceId,input.provider,input.model);
            if(input.invocationId)this.db.prepare("INSERT INTO research_phase_invocation_calls(call_id,invocation_id) VALUES(?,?)").run(callId,input.invocationId);
            return true;
        });
        let admitted:boolean;
        try{admitted=reserve.immediate() as boolean;}catch(error){
            if(error instanceof Error&&["phase_llm_ledger_corrupt","phase_llm_attempt_not_registered","phase_llm_invocation_binding_invalid"].includes(error.message))throw error;
            throw new Error("phase_llm_ledger_admission_failed");
        }
        // Commit the denial audit event before reporting the closed gate.
        if(!admitted)throw new PhaseLlmBudgetExceeded();
        return callId;
    }

    /** Reconciles the single operator-authorized historical request; this is not a general quota-adjustment API. */
    reconcileAuthorizedHistoricalReadinessRequest(input:{attemptId:string;jobId:string;stageRunId:string;discoveryRunId:string}):HistoricalReconciliationResult {
        const a=AUTHORIZED_HISTORICAL_READINESS;
        if(input.attemptId!==a.attemptId || input.jobId!==a.jobId || input.stageRunId!==a.stageRunId || input.discoveryRunId!==a.discoveryRunId)
            throw new Error("phase_historical_reconciliation_not_authorized");
        const provenanceJson=JSON.stringify(a.provenance);
        const reconcile=this.db.transaction(()=>{
            const metadata=this.db.prepare("SELECT allowance FROM research_phase_budget WHERE phase_id=?").get(this.phaseId) as {allowance:number}|undefined;
            if(!metadata || metadata.allowance!==this.allowance)throw new Error("phase_llm_ledger_corrupt");
            const attempt=this.db.prepare("SELECT job_id FROM research_phase_attempts WHERE phase_id=? AND attempt_id=?").get(this.phaseId,a.attemptId) as {job_id:string}|undefined;
            if(!attempt || attempt.job_id!==a.jobId)throw new Error("phase_historical_reconciliation_attempt_mismatch");
            const existing=this.db.prepare("SELECT reconciliation_id,phase_id,attempt_id,job_id,stage_run_id,discovery_run_id,operation,provider,model,http_method,endpoint,event_window_start,event_window_end,event_time_interpretation,quantity,reason,status,provenance_json FROM research_phase_reconciliations WHERE reconciliation_id=?").get(a.reconciliationId) as Record<string,unknown>|undefined;
            const expected:Record<string,unknown>={reconciliation_id:a.reconciliationId,phase_id:this.phaseId,attempt_id:a.attemptId,job_id:a.jobId,stage_run_id:a.stageRunId,
                discovery_run_id:a.discoveryRunId,operation:a.operation,provider:a.provider,model:a.model,http_method:a.method,endpoint:a.endpoint,event_window_start:a.windowStart,
                event_window_end:a.windowEnd,event_time_interpretation:a.eventTimeInterpretation,quantity:a.quantity,reason:a.reason,status:a.status,provenance_json:provenanceJson};
            if(existing){
                if(Object.keys(expected).some(key=>existing[key]!==expected[key]))throw new Error("phase_historical_reconciliation_conflict");
                const effectiveConsumed=this.effectiveUsage();
                if(effectiveConsumed>metadata.allowance)throw new Error("phase_llm_ledger_corrupt");
                return {reconciliationId:a.reconciliationId,created:false,effectiveConsumed,remaining:metadata.allowance-effectiveConsumed};
            }
            const used=this.effectiveUsage();
            if(used+a.quantity>metadata.allowance)throw new Error("phase_historical_reconciliation_exceeds_allowance");
            this.db.prepare(`INSERT INTO research_phase_reconciliations(
                reconciliation_id,phase_id,attempt_id,job_id,stage_run_id,discovery_run_id,operation,provider,model,http_method,endpoint,
                event_window_start,event_window_end,event_time_interpretation,quantity,reason,status,provenance_json
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(a.reconciliationId,this.phaseId,a.attemptId,a.jobId,a.stageRunId,a.discoveryRunId,
                a.operation,a.provider,a.model,a.method,a.endpoint,a.windowStart,a.windowEnd,a.eventTimeInterpretation,a.quantity,a.reason,a.status,provenanceJson);
            const effectiveConsumed=used+a.quantity;
            return {reconciliationId:a.reconciliationId,created:true,effectiveConsumed,remaining:metadata.allowance-effectiveConsumed};
        });
        try{return reconcile.immediate() as HistoricalReconciliationResult;}catch(error){
            if(error instanceof Error && error.message.startsWith("phase_historical_reconciliation"))throw error;
            if(error instanceof Error && error.message==="phase_llm_ledger_corrupt")throw error;
            if(error instanceof Error && error.message==="phase_historical_reconciliation_exceeds_allowance")throw error;
            throw new Error("phase_historical_reconciliation_failed");
        }
    }

    finish(callId:string,outcome:"succeeded"|"failed"|"interrupted",failureCode?:string):void {
        const safeCode=failureCode?.toLowerCase().replace(/[^a-z0-9_-]/gu,"").slice(0,64) ?? null;
        const result=this.db.prepare(`UPDATE research_phase_llm_calls SET status=?,failure_code=?,finished_at=CURRENT_TIMESTAMP
            WHERE phase_id=? AND call_id=? AND status='admitted'`).run(outcome,safeCode,this.phaseId,callId);
        if(result.changes!==1)throw new Error("phase_llm_ledger_outcome_update_failed");
    }

    snapshot():{phaseId:string;allowance:number;admitted:number;historicallyReconciled:number;effectiveConsumed:number;remaining:number;failed:number;interrupted:number;unresolved:number;denied:number;budgetExhaustionReason:string|null} {
        const row=this.db.prepare(`SELECT b.allowance,COUNT(c.call_id) AS admitted,
            SUM(CASE WHEN c.status='failed' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN c.status='interrupted' THEN 1 ELSE 0 END) AS interrupted,
            SUM(CASE WHEN c.status='admitted' THEN 1 ELSE 0 END) AS unresolved
            FROM research_phase_budget b LEFT JOIN research_phase_llm_calls c ON c.phase_id=b.phase_id
            WHERE b.phase_id=? GROUP BY b.phase_id,b.allowance`).get(this.phaseId) as {allowance:number;admitted:number;failed:number|null;interrupted:number|null;unresolved:number|null}|undefined;
        if(!row || row.allowance!==this.allowance)throw new Error("phase_llm_ledger_corrupt");
        const historicallyReconciled=(this.db.prepare("SELECT COALESCE(SUM(quantity),0) AS n FROM research_phase_reconciliations WHERE phase_id=?").get(this.phaseId) as {n:number}).n;
        const effectiveConsumed=row.admitted+historicallyReconciled;
        if(effectiveConsumed>row.allowance)throw new Error("phase_llm_ledger_corrupt");
        const denied=(this.db.prepare("SELECT COUNT(*) AS n FROM research_phase_events WHERE phase_id=? AND event_type='budget_denied'").get(this.phaseId) as {n:number}).n;
        const reason=(this.db.prepare("SELECT reason_code FROM research_phase_events WHERE phase_id=? AND event_type='budget_denied' ORDER BY created_at DESC,event_id DESC LIMIT 1").get(this.phaseId) as {reason_code:string}|undefined)?.reason_code??null;
        return {phaseId:this.phaseId,allowance:row.allowance,admitted:row.admitted,historicallyReconciled,effectiveConsumed,remaining:row.allowance-effectiveConsumed,failed:row.failed??0,interrupted:row.interrupted??0,unresolved:row.unresolved??0,denied,budgetExhaustionReason:reason};
    }

    close():void { this.db.close(); }

    private assertSchema(requireInvocationSchema=true):void {
        const expected:Record<string,string[]>={
            research_phase_budget:["phase_id","allowance","created_at"],
            research_phase_attempts:["attempt_id","phase_id","job_id","database_path","artifact_root","started_at"],
            research_phase_llm_calls:["call_id","phase_id","attempt_id","operation","source_id","provider","model","status","failure_code","admitted_at","finished_at"],
            research_phase_events:["event_id","phase_id","attempt_id","event_type","reason_code","created_at"],
            research_phase_reconciliations:["reconciliation_id","phase_id","attempt_id","job_id","stage_run_id","discovery_run_id","operation","provider","model","http_method","endpoint","event_window_start","event_window_end","event_time_interpretation","quantity","reason","status","provenance_json","created_at"],
            research_phase_invocations:["invocation_id","phase_id","attempt_id","job_id","stage_run_id","max_attempts","status","started_at","finished_at"],
            research_phase_invocation_calls:["call_id","invocation_id"],
        };
        for(const [table,columns] of Object.entries(expected)){
            if(!requireInvocationSchema&&(table==="research_phase_invocations"||table==="research_phase_invocation_calls"))continue;
            const actual=new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(row=>row.name));
            if(columns.some(column=>!actual.has(column)))throw new Error("phase_llm_ledger_schema_invalid");
        }
        const triggers=new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(row=>row.name));
        const requiredTriggers=["research_phase_reconciliations_no_update","research_phase_reconciliations_no_delete",
            ...(requireInvocationSchema?["research_phase_invocations_terminal","research_phase_invocations_delete","research_phase_invocation_calls_update","research_phase_invocation_calls_delete"]:[])];
        if(requiredTriggers.some(name=>!triggers.has(name)))
            throw new Error("phase_llm_ledger_schema_invalid");
    }

    private effectiveUsage():number {
        const admitted=(this.db.prepare("SELECT COUNT(*) AS n FROM research_phase_llm_calls WHERE phase_id=?").get(this.phaseId) as {n:number}).n;
        const reconciled=(this.db.prepare("SELECT COALESCE(SUM(quantity),0) AS n FROM research_phase_reconciliations WHERE phase_id=?").get(this.phaseId) as {n:number}).n;
        const total=admitted+reconciled;
        if(!Number.isSafeInteger(total) || total>this.allowance)throw new Error("phase_llm_ledger_corrupt");
        return total;
    }
}

export function isPathInside(parent:string,candidate:string):boolean {
    const rel=path.relative(path.resolve(parent),path.resolve(candidate));
    return rel==="" || (!rel.startsWith(`..${path.sep}`) && rel!==".." && !path.isAbsolute(rel));
}

function canonicalPath(value:string):string {
    const resolved=path.resolve(value);
    if(fs.existsSync(resolved))return fs.realpathSync(resolved);
    const parent=path.dirname(resolved);
    if(!fs.existsSync(parent))throw new Error("isolated_phase_path_parent_must_exist");
    return path.join(fs.realpathSync(parent),path.basename(resolved));
}

/** Validates an explicitly isolated, empty DB/artifact pair before issuing any phase-scoped budget context. */
export function assertIsolatedPhasePaths(input:{databasePath:string;artifactRoot:string;ledgerPath:string;productionDatabasePath:string;sharedArtifactRoot:string}):{databasePath:string;artifactRoot:string;ledgerPath:string} {
    if(!path.isAbsolute(input.databasePath)||!path.isAbsolute(input.artifactRoot)||!path.isAbsolute(input.ledgerPath))throw new Error("isolated_phase_paths_must_be_absolute");
    const resolved={databasePath:canonicalPath(input.databasePath),artifactRoot:canonicalPath(input.artifactRoot),ledgerPath:canonicalPath(input.ledgerPath)};
    const productionDb=canonicalPath(input.productionDatabasePath),sharedArtifacts=canonicalPath(input.sharedArtifactRoot);
    if(resolved.databasePath===productionDb || isPathInside(productionDb,resolved.databasePath) || isPathInside(resolved.databasePath,productionDb))throw new Error("isolated_database_overlaps_production_database");
    if(isPathInside(sharedArtifacts,resolved.artifactRoot)||isPathInside(resolved.artifactRoot,sharedArtifacts))throw new Error("isolated_artifact_root_overlaps_shared_artifacts");
    if(isPathInside(sharedArtifacts,resolved.databasePath)||isPathInside(resolved.databasePath,sharedArtifacts))throw new Error("isolated_database_overlaps_shared_artifacts");
    if(isPathInside(resolved.artifactRoot,resolved.databasePath)||isPathInside(resolved.databasePath,resolved.artifactRoot))throw new Error("isolated_database_overlaps_artifact_root");
    if(isPathInside(resolved.artifactRoot,resolved.ledgerPath)||isPathInside(resolved.ledgerPath,resolved.artifactRoot))throw new Error("phase_ledger_must_be_separate_from_artifact_root");
    if(isPathInside(sharedArtifacts,resolved.ledgerPath)||isPathInside(resolved.ledgerPath,sharedArtifacts)||
        isPathInside(productionDb,resolved.ledgerPath)||isPathInside(resolved.ledgerPath,productionDb))throw new Error("phase_ledger_overlaps_production_storage");
    if(isPathInside(resolved.databasePath,resolved.ledgerPath)||isPathInside(resolved.ledgerPath,resolved.databasePath))throw new Error("phase_ledger_must_be_separate_from_isolated_database");
    return resolved;
}
