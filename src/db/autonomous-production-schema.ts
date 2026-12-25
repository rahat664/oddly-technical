import type Database from "better-sqlite3";

const TABLES = ["autonomous_production_config", "autonomous_production_runs", "autonomous_editorial_policies", "autonomous_editorial_policy_events", "autonomous_editorial_decisions", "autonomous_production_audit", "autonomous_production_migrations", "autonomous_editorial_runtime", "autonomous_stage_decisions"] as const;

/** Additive schema only. Call from the separately audited migration, never on API startup. */
export function initializeAutonomousProductionSchema(db: Database.Database): void {
  const required = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('jobs','topic_candidates','events')").all() as {name:string}[]).map(row=>row.name));
  if (required.size !== 3) throw new Error("Initialize the core Harness schema before autonomous production migration");
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS autonomous_production_config (
        id TEXT PRIMARY KEY CHECK(id='local'), enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)), emergency_paused INTEGER NOT NULL DEFAULT 0 CHECK(emergency_paused IN(0,1)),
        timezone TEXT NOT NULL DEFAULT 'Asia/Dhaka', schedule_local_time TEXT NOT NULL DEFAULT '09:00', daily_limit INTEGER NOT NULL DEFAULT 1 CHECK(daily_limit BETWEEN 1 AND 3),
        missed_run_policy TEXT NOT NULL DEFAULT 'hold_for_review' CHECK(missed_run_policy='hold_for_review'), content_mode TEXT NOT NULL DEFAULT 'standalone_short' CHECK(content_mode='standalone_short'),
        minimum_topic_score INTEGER NOT NULL DEFAULT 70 CHECK(minimum_topic_score BETWEEN 0 AND 100), auto_editorial_approval_enabled INTEGER NOT NULL DEFAULT 0 CHECK(auto_editorial_approval_enabled=0),
        updated_by_operator_id TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, worker_id TEXT, worker_pid INTEGER, lease_expires_at TEXT, last_heartbeat_at TEXT, last_poll_at TEXT,
        FOREIGN KEY(updated_by_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT
      );
      INSERT OR IGNORE INTO autonomous_production_config(id) VALUES('local');
      CREATE TABLE IF NOT EXISTS autonomous_editorial_policies (
        id TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version>0), definition_json TEXT NOT NULL, definition_sha256 TEXT NOT NULL CHECK(length(definition_sha256)=64),
        created_by_operator_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(id,version),
        FOREIGN KEY(created_by_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT
      );
      CREATE TABLE IF NOT EXISTS autonomous_editorial_policy_events (
        id TEXT PRIMARY KEY, policy_id TEXT NOT NULL, policy_version INTEGER NOT NULL, event_type TEXT NOT NULL CHECK(event_type IN('approved','revoked')),
        operator_id TEXT NOT NULL, rationale TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(policy_id,policy_version) REFERENCES autonomous_editorial_policies(id,version) ON DELETE RESTRICT,
        FOREIGN KEY(operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT
      );
      CREATE INDEX IF NOT EXISTS idx_autonomous_policy_events_latest ON autonomous_editorial_policy_events(policy_id,policy_version,created_at);
      CREATE TABLE IF NOT EXISTS autonomous_production_runs (
        id TEXT PRIMARY KEY, local_date TEXT NOT NULL UNIQUE, scheduled_at_utc TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN('reserved','discovering','job_created','held_for_review','failed','cancelled')),
        lease_owner TEXT, lease_expires_at TEXT, batch_id TEXT, candidate_id TEXT, job_id TEXT UNIQUE REFERENCES jobs(id) ON DELETE RESTRICT,
        policy_id TEXT, policy_version INTEGER, reason_code TEXT, details_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(candidate_id) REFERENCES topic_candidates(id) ON DELETE RESTRICT,
        FOREIGN KEY(policy_id,policy_version) REFERENCES autonomous_editorial_policies(id,version) ON DELETE RESTRICT
      );
      CREATE INDEX IF NOT EXISTS idx_autonomous_runs_status ON autonomous_production_runs(status,scheduled_at_utc);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_autonomous_runs_active_lease ON autonomous_production_runs(lease_owner) WHERE status IN('reserved','discovering') AND lease_owner IS NOT NULL;
      CREATE TABLE IF NOT EXISTS autonomous_editorial_decisions (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES autonomous_production_runs(id) ON DELETE RESTRICT,
        candidate_id TEXT REFERENCES topic_candidates(id) ON DELETE RESTRICT, job_id TEXT REFERENCES jobs(id) ON DELETE RESTRICT,
        policy_id TEXT, policy_version INTEGER, decision_kind TEXT NOT NULL CHECK(decision_kind IN('topic_selected','topic_held','script_held','final_qa_held')),
        decision TEXT NOT NULL CHECK(decision IN('selected','held')), machine_identity TEXT NOT NULL CHECK(machine_identity='oddly-technical-autonomous-editorial'),
        evidence_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(policy_id,policy_version) REFERENCES autonomous_editorial_policies(id,version) ON DELETE RESTRICT
      );
      CREATE TABLE IF NOT EXISTS autonomous_editorial_runtime (
        id TEXT PRIMARY KEY CHECK(id='local'), enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
        policy_id TEXT, policy_version INTEGER, activated_by_operator_id TEXT, activated_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(policy_id,policy_version) REFERENCES autonomous_editorial_policies(id,version) ON DELETE RESTRICT,
        FOREIGN KEY(activated_by_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT,
        CHECK((enabled=0) OR (policy_id IS NOT NULL AND policy_version IS NOT NULL AND activated_by_operator_id IS NOT NULL AND activated_at IS NOT NULL))
      );
      INSERT OR IGNORE INTO autonomous_editorial_runtime(id) VALUES('local');
      CREATE TABLE IF NOT EXISTS autonomous_stage_decisions (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
        stage TEXT NOT NULL CHECK(stage IN('topic_approval','script_approval')), stage_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE RESTRICT,
        policy_id TEXT NOT NULL, policy_version INTEGER NOT NULL, decision TEXT NOT NULL CHECK(decision IN('approved','held')),
        machine_identity TEXT NOT NULL CHECK(machine_identity='oddly-technical-autonomous-editorial'),
        policy_sha256 TEXT NOT NULL CHECK(length(policy_sha256)=64), evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(job_id,stage,stage_run_id),
        FOREIGN KEY(policy_id,policy_version) REFERENCES autonomous_editorial_policies(id,version) ON DELETE RESTRICT
      );
      CREATE INDEX IF NOT EXISTS idx_autonomous_stage_decisions_job ON autonomous_stage_decisions(job_id,created_at);
      CREATE TRIGGER IF NOT EXISTS autonomous_stage_decisions_no_update BEFORE UPDATE ON autonomous_stage_decisions BEGIN SELECT RAISE(ABORT,'autonomous_stage_decision_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_stage_decisions_no_delete BEFORE DELETE ON autonomous_stage_decisions BEGIN SELECT RAISE(ABORT,'autonomous_stage_decision_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_editorial_runtime_no_delete BEFORE DELETE ON autonomous_editorial_runtime BEGIN SELECT RAISE(ABORT,'autonomous_editorial_runtime_required'); END;
      CREATE INDEX IF NOT EXISTS idx_autonomous_decisions_run ON autonomous_editorial_decisions(run_id,created_at);
      CREATE TABLE IF NOT EXISTS autonomous_production_audit (
        id TEXT PRIMARY KEY, event_type TEXT NOT NULL, actor_kind TEXT NOT NULL CHECK(actor_kind IN('operator','machine')),
        actor_id TEXT NOT NULL, run_id TEXT REFERENCES autonomous_production_runs(id) ON DELETE RESTRICT, policy_id TEXT, policy_version INTEGER,
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_autonomous_audit_run ON autonomous_production_audit(run_id,created_at);
      CREATE TABLE IF NOT EXISTS autonomous_production_migrations (
        id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK(status='SUCCEEDED'), actor_operator_id TEXT NOT NULL, database_path TEXT NOT NULL,
        backup_path TEXT NOT NULL, backup_sha256 TEXT NOT NULL CHECK(length(backup_sha256)=64), schema_sha256 TEXT NOT NULL CHECK(length(schema_sha256)=64),
        integrity TEXT NOT NULL CHECK(integrity='ok'), foreign_key_violations INTEGER NOT NULL CHECK(foreign_key_violations=0), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(actor_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT
      );
      CREATE TRIGGER IF NOT EXISTS autonomous_editorial_policies_no_update BEFORE UPDATE ON autonomous_editorial_policies BEGIN SELECT RAISE(ABORT,'autonomous_policy_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_editorial_policies_no_delete BEFORE DELETE ON autonomous_editorial_policies BEGIN SELECT RAISE(ABORT,'autonomous_policy_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_policy_events_no_update BEFORE UPDATE ON autonomous_editorial_policy_events BEGIN SELECT RAISE(ABORT,'autonomous_policy_event_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_policy_events_no_delete BEFORE DELETE ON autonomous_editorial_policy_events BEGIN SELECT RAISE(ABORT,'autonomous_policy_event_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_decisions_no_update BEFORE UPDATE ON autonomous_editorial_decisions BEGIN SELECT RAISE(ABORT,'autonomous_decision_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_decisions_no_delete BEFORE DELETE ON autonomous_editorial_decisions BEGIN SELECT RAISE(ABORT,'autonomous_decision_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_audit_no_update BEFORE UPDATE ON autonomous_production_audit BEGIN SELECT RAISE(ABORT,'autonomous_audit_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_audit_no_delete BEFORE DELETE ON autonomous_production_audit BEGIN SELECT RAISE(ABORT,'autonomous_audit_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_migrations_no_update BEFORE UPDATE ON autonomous_production_migrations BEGIN SELECT RAISE(ABORT,'autonomous_migration_audit_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS autonomous_migrations_no_delete BEFORE DELETE ON autonomous_production_migrations BEGIN SELECT RAISE(ABORT,'autonomous_migration_audit_immutable'); END;
    `);
    if (!hasAutonomousProductionSchema(db)) throw new Error("autonomous_production_schema_incomplete");
    if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("autonomous_production_foreign_key_check_failed");
  }).immediate();
}

export function hasAutonomousProductionSchema(db: Database.Database): boolean {
  const found = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${TABLES.map(()=>"?").join(",")})`).all(...TABLES) as {name:string}[]).map(row=>row.name));
  if (found.size !== TABLES.length) return false;
  const indexes = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as {name:string}[]).map(row=>row.name));
  const triggers = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(row=>row.name));
  return ["idx_autonomous_policy_events_latest","idx_autonomous_runs_status","idx_autonomous_runs_active_lease","idx_autonomous_decisions_run","idx_autonomous_audit_run","idx_autonomous_stage_decisions_job"].every(x=>indexes.has(x)) &&
    ["autonomous_editorial_policies_no_update","autonomous_editorial_policies_no_delete","autonomous_policy_events_no_update","autonomous_policy_events_no_delete","autonomous_decisions_no_update","autonomous_decisions_no_delete","autonomous_audit_no_update","autonomous_audit_no_delete","autonomous_migrations_no_update","autonomous_migrations_no_delete","autonomous_stage_decisions_no_update","autonomous_stage_decisions_no_delete","autonomous_editorial_runtime_no_delete"].every(x=>triggers.has(x));
}
