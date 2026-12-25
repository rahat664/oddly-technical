import type Database from "better-sqlite3";
import { initializePublishingQueueSchema } from "./publishing-queue-schema.js";

/** Explicit additive schema. Deliberately excluded from initializeSchema/openDatabase. */
export function initializePublishingSchema(db: Database.Database): void {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name));
  for (const required of ["jobs","artifacts","operator_users","events"]) if (!tables.has(required)) throw new Error(`Initialize ${required} before publishing schema`);
  const tx=db.transaction(()=>db.exec(`
    CREATE TABLE IF NOT EXISTS publishing_accounts (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL CHECK(platform IN ('youtube','facebook')),
      remote_account_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      tasks_json TEXT NOT NULL DEFAULT '[]',
      scopes_json TEXT NOT NULL,
      token_ciphertext TEXT NOT NULL,
      token_key_id TEXT NOT NULL,
      token_expires_at TEXT,
      status TEXT NOT NULL CHECK(status IN ('connected','reauth_required','revoked')),
      connected_by_operator_id TEXT NOT NULL REFERENCES operator_users(id) ON DELETE RESTRICT,
      connected_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(platform,remote_account_id)
    );
    CREATE INDEX IF NOT EXISTS idx_publishing_accounts_status ON publishing_accounts(platform,status);
    CREATE TABLE IF NOT EXISTS publishing_oauth_states (
      state_hash TEXT PRIMARY KEY,
      platform TEXT NOT NULL CHECK(platform IN ('youtube','facebook')),
      operator_id TEXT NOT NULL REFERENCES operator_users(id) ON DELETE CASCADE,
      verifier_ciphertext TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS publishing_metadata_revisions (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
      source_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
      platform TEXT NOT NULL CHECK(platform IN ('youtube','facebook')),
      revision INTEGER NOT NULL CHECK(revision>0),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      language TEXT NOT NULL,
      category_id TEXT,
      audience_json TEXT NOT NULL,
      synthetic_media_decision TEXT NOT NULL CHECK(synthetic_media_decision IN ('not_applicable','disclose','review_required')),
      source_attribution TEXT NOT NULL,
      claim_ids_json TEXT NOT NULL,
      thumbnail_artifact_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
      created_by_operator_id TEXT NOT NULL REFERENCES operator_users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL,
      reviewed_by_operator_id TEXT REFERENCES operator_users(id) ON DELETE RESTRICT,
      reviewed_at TEXT,
      status TEXT NOT NULL CHECK(status IN ('draft','reviewed','superseded')),
      UNIQUE(job_id,source_artifact_id,platform,revision)
    );
    CREATE TABLE IF NOT EXISTS publishing_deliveries (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
      source_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
      source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64),
      platform TEXT NOT NULL CHECK(platform IN ('youtube','facebook')),
      account_id TEXT NOT NULL REFERENCES publishing_accounts(id) ON DELETE RESTRICT,
      metadata_revision_id TEXT NOT NULL REFERENCES publishing_metadata_revisions(id) ON DELETE RESTRICT,
      operation_id TEXT NOT NULL UNIQUE,
      remote_video_id TEXT,
      upload_session_ciphertext TEXT,
      status TEXT NOT NULL CHECK(status IN ('prepared','uploading','uploaded','processing','staged','scheduled','published','failed','ambiguous','cancelled')),
      visibility TEXT NOT NULL CHECK(visibility IN ('private','draft','scheduled','public')),
      scheduled_at TEXT,
      schedule_timezone TEXT,
      verified_remote_json TEXT,
      verified_at TEXT,
      error_code TEXT,
      error_message TEXT,
      created_by_operator_id TEXT NOT NULL REFERENCES operator_users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(job_id,source_artifact_id,platform,account_id),
      UNIQUE(platform,account_id,remote_video_id)
    );
    CREATE INDEX IF NOT EXISTS idx_publishing_deliveries_status ON publishing_deliveries(platform,status,updated_at);
    CREATE TABLE IF NOT EXISTS publishing_policies (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL CHECK(platform IN ('youtube','facebook')),
      account_id TEXT NOT NULL REFERENCES publishing_accounts(id) ON DELETE RESTRICT,
      automatic_publication_enabled INTEGER NOT NULL DEFAULT 0 CHECK(automatic_publication_enabled IN (0,1)),
      schedule_timezone TEXT NOT NULL,
      schedule_json TEXT NOT NULL DEFAULT '{}',
      authorized_by_operator_id TEXT REFERENCES operator_users(id) ON DELETE RESTRICT,
      authorized_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(platform,account_id)
    );
    CREATE TABLE IF NOT EXISTS publishing_audit_events (
      id TEXT PRIMARY KEY,
      job_id TEXT REFERENCES jobs(id) ON DELETE RESTRICT,
      delivery_id TEXT REFERENCES publishing_deliveries(id) ON DELETE RESTRICT,
      account_id TEXT REFERENCES publishing_accounts(id) ON DELETE RESTRICT,
      actor_operator_id TEXT REFERENCES operator_users(id) ON DELETE RESTRICT,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_publishing_audit_job ON publishing_audit_events(job_id,created_at);
    CREATE TRIGGER IF NOT EXISTS publishing_audit_no_update BEFORE UPDATE ON publishing_audit_events BEGIN SELECT RAISE(ABORT,'publishing_audit_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS publishing_audit_no_delete BEFORE DELETE ON publishing_audit_events BEGIN SELECT RAISE(ABORT,'publishing_audit_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS publishing_metadata_no_update BEFORE UPDATE ON publishing_metadata_revisions
      WHEN OLD.status='reviewed' BEGIN SELECT RAISE(ABORT,'reviewed_metadata_is_immutable'); END;
  `));
  tx();
  if (!hasPublishingSchema(db)) throw new Error("Publishing schema verification failed");
  initializePublishingQueueSchema(db);
  if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("Publishing schema foreign-key check failed");
}

export function hasPublishingSchema(db: Database.Database): boolean {
  const required:Record<string,string[]>={
    publishing_accounts:["id","platform","remote_account_id","token_ciphertext","status","connected_by_operator_id"],
    publishing_oauth_states:["state_hash","platform","operator_id","expires_at","consumed_at"],
    publishing_metadata_revisions:["id","job_id","source_artifact_id","platform","revision","title","description","claim_ids_json","reviewed_by_operator_id","status"],
    publishing_deliveries:["id","idempotency_key","job_id","source_artifact_id","source_sha256","platform","account_id","metadata_revision_id","operation_id","remote_video_id","upload_session_ciphertext","status","visibility","scheduled_at","verified_at"],
    publishing_policies:["platform","account_id","automatic_publication_enabled","schedule_timezone","schedule_json"],
    publishing_audit_events:["id","delivery_id","account_id","actor_operator_id","event_type","payload_json","created_at"],
  };
  for(const [table,columns] of Object.entries(required)){
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))return false;
    const found=new Set((db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(x=>x.name));
    if(columns.some(c=>!found.has(c)))return false;
  }
  const triggers=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(x=>x.name));
  return triggers.has("publishing_audit_no_update")&&triggers.has("publishing_audit_no_delete")&&triggers.has("publishing_metadata_no_update");
}
