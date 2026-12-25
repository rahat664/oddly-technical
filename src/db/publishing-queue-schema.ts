import type Database from "better-sqlite3";

/** Additive Phase 1 queue schema. Kept separate from the original publishing tables. */
export function initializePublishingQueueSchema(db: Database.Database): void {
  const tx = db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS publishing_queue_items (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
      delivery_id TEXT NOT NULL REFERENCES publishing_deliveries(id) ON DELETE RESTRICT,
      platform TEXT NOT NULL CHECK(platform IN ('youtube','facebook')),
      account_id TEXT REFERENCES publishing_accounts(id) ON DELETE RESTRICT,
      destination_id TEXT,
      content_mode TEXT NOT NULL CHECK(content_mode IN ('standalone_short','long_form_documentary','repurposed_short')),
      source_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
      source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64),
      metadata_revision_id TEXT NOT NULL REFERENCES publishing_metadata_revisions(id) ON DELETE RESTRICT,
      parent_delivery_id TEXT REFERENCES publishing_deliveries(id) ON DELETE RESTRICT,
      parent_remote_video_id TEXT,
      scheduled_at TEXT NOT NULL,
      schedule_timezone TEXT NOT NULL,
      sequence_number INTEGER NOT NULL CHECK(sequence_number>0),
      state TEXT NOT NULL CHECK(state IN ('ready_for_publishing','metadata_review','awaiting_authorization','scheduled','preflight_verification','uploading','processing','private_draft_staged','public_release_pending','provider_verification','published_verified','blocked','ambiguous','cancelled')),
      idempotency_key TEXT NOT NULL UNIQUE,
      lease_owner TEXT,
      lease_expires_at TEXT,
      safe_attempts INTEGER NOT NULL DEFAULT 0 CHECK(safe_attempts>=0),
      retry_after TEXT,
      remote_video_id TEXT,
      publication_url TEXT,
      last_error_code TEXT,
      created_by_operator_id TEXT NOT NULL REFERENCES operator_users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(delivery_id),
      CHECK((state='preflight_verification' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL) OR state<>'preflight_verification'),
      CHECK(content_mode='repurposed_short' OR parent_delivery_id IS NULL),
      CHECK(content_mode<>'repurposed_short' OR parent_delivery_id IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS idx_publishing_queue_due ON publishing_queue_items(state,scheduled_at,retry_after);
    CREATE INDEX IF NOT EXISTS idx_publishing_queue_job ON publishing_queue_items(job_id,scheduled_at,sequence_number);
    CREATE TABLE IF NOT EXISTS publishing_queue_events (
      id TEXT PRIMARY KEY,
      queue_item_id TEXT NOT NULL REFERENCES publishing_queue_items(id) ON DELETE RESTRICT,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
      delivery_id TEXT NOT NULL REFERENCES publishing_deliveries(id) ON DELETE RESTRICT,
      actor_operator_id TEXT REFERENCES operator_users(id) ON DELETE RESTRICT,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_publishing_queue_events_item ON publishing_queue_events(queue_item_id,created_at);
    CREATE TRIGGER IF NOT EXISTS publishing_queue_events_no_update BEFORE UPDATE ON publishing_queue_events BEGIN SELECT RAISE(ABORT,'publishing_queue_event_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS publishing_queue_events_no_delete BEFORE DELETE ON publishing_queue_events BEGIN SELECT RAISE(ABORT,'publishing_queue_event_immutable'); END;
    CREATE TABLE IF NOT EXISTS publishing_scheduler_config (
      id TEXT PRIMARY KEY CHECK(id='local'),
      mode TEXT NOT NULL CHECK(mode IN ('DRY_RUN','REVIEW_REQUIRED','PREAPPROVED_AUTOMATION')) DEFAULT 'DRY_RUN',
      scheduler_enabled INTEGER NOT NULL DEFAULT 0 CHECK(scheduler_enabled IN (0,1)),
      public_execution_enabled INTEGER NOT NULL DEFAULT 0 CHECK(public_execution_enabled IN (0,1)),
      timezone TEXT NOT NULL DEFAULT 'Asia/Dhaka',
      minimum_spacing_minutes INTEGER NOT NULL DEFAULT 90 CHECK(minimum_spacing_minutes>=0),
      series_delay_minutes INTEGER NOT NULL DEFAULT 90 CHECK(series_delay_minutes>=0),
      daily_limit INTEGER NOT NULL DEFAULT 2 CHECK(daily_limit>0),
      updated_by_operator_id TEXT REFERENCES operator_users(id) ON DELETE RESTRICT,
      updated_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO publishing_scheduler_config(id,mode,scheduler_enabled,public_execution_enabled,timezone,minimum_spacing_minutes,series_delay_minutes,daily_limit,updated_at)
      VALUES('local','DRY_RUN',0,0,'Asia/Dhaka',90,90,2,CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS publishing_scheduler_worker_state (
      id TEXT PRIMARY KEY CHECK(id='local'),
      worker_id TEXT,
      process_id INTEGER,
      generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0),
      lease_expires_at TEXT,
      heartbeat_at TEXT,
      last_poll_at TEXT,
      last_cycle_at TEXT,
      last_cycle_result TEXT,
      last_error_code TEXT,
      poll_interval_seconds INTEGER NOT NULL DEFAULT 30 CHECK(poll_interval_seconds BETWEEN 5 AND 300),
      max_concurrent_claims INTEGER NOT NULL DEFAULT 1 CHECK(max_concurrent_claims BETWEEN 1 AND 8),
      lease_duration_seconds INTEGER NOT NULL DEFAULT 90 CHECK(lease_duration_seconds BETWEEN 30 AND 600),
      read_only_retry_limit INTEGER NOT NULL DEFAULT 1 CHECK(read_only_retry_limit BETWEEN 0 AND 3),
      missed_schedule_policy TEXT NOT NULL DEFAULT 'hold_for_review' CHECK(missed_schedule_policy IN ('hold_for_review','dry_run_catch_up')),
      updated_at TEXT NOT NULL,
      CHECK((worker_id IS NULL AND process_id IS NULL AND lease_expires_at IS NULL) OR (worker_id IS NOT NULL AND process_id IS NOT NULL AND lease_expires_at IS NOT NULL))
    );
    INSERT OR IGNORE INTO publishing_scheduler_worker_state(id,updated_at) VALUES('local',CURRENT_TIMESTAMP);
  `));
  tx.immediate();
  const bindExistingQueueRows=db.transaction(()=>{
    const queueColumns=new Set((db.prepare("PRAGMA table_info(publishing_queue_items)").all() as {name:string}[]).map(row=>row.name));
    if(!queueColumns.has("account_id"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN account_id TEXT REFERENCES publishing_accounts(id) ON DELETE RESTRICT");
    if(!queueColumns.has("destination_id"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN destination_id TEXT");
    if(!queueColumns.has("parent_remote_video_id"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN parent_remote_video_id TEXT");
    db.exec("UPDATE publishing_queue_items SET account_id=(SELECT account_id FROM publishing_deliveries WHERE publishing_deliveries.id=publishing_queue_items.delivery_id) WHERE account_id IS NULL");
    db.exec("UPDATE publishing_queue_items SET destination_id=(SELECT remote_account_id FROM publishing_accounts WHERE publishing_accounts.id=(SELECT account_id FROM publishing_deliveries WHERE publishing_deliveries.id=publishing_queue_items.delivery_id)) WHERE destination_id IS NULL");
    db.exec("UPDATE publishing_queue_items SET parent_remote_video_id=(SELECT remote_video_id FROM publishing_deliveries WHERE publishing_deliveries.id=publishing_queue_items.parent_delivery_id) WHERE parent_delivery_id IS NOT NULL AND parent_remote_video_id IS NULL");
    if((db.prepare("SELECT count(*) n FROM publishing_queue_items WHERE account_id IS NULL OR destination_id IS NULL").get() as {n:number}).n)throw new Error("Publishing queue account binding backfill failed");
  });
  bindExistingQueueRows.immediate();
  if (!hasPublishingQueueSchema(db)) throw new Error("Publishing queue schema verification failed");
  if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("Publishing queue foreign-key check failed");
}

export function hasPublishingQueueSchema(db: Database.Database): boolean {
  const required: Record<string,string[]> = {
    publishing_queue_items: ["id","job_id","delivery_id","platform","content_mode","source_artifact_id","source_sha256","metadata_revision_id","parent_delivery_id","scheduled_at","schedule_timezone","sequence_number","state","idempotency_key","lease_owner","lease_expires_at","remote_video_id","created_by_operator_id"],
    publishing_queue_events: ["id","queue_item_id","job_id","delivery_id","actor_operator_id","event_type","payload_json","created_at"],
    publishing_scheduler_config: ["id","mode","scheduler_enabled","public_execution_enabled","timezone","minimum_spacing_minutes","series_delay_minutes","daily_limit"],
  };
  for (const [table, columns] of Object.entries(required)) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return false;
    const found = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(row=>row.name));
    if (columns.some(column=>!found.has(column))) return false;
  }
  const triggers = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(row=>row.name));
  return triggers.has("publishing_queue_events_no_update") && triggers.has("publishing_queue_events_no_delete");
}

export function hasPublishingSchedulerWorkerSchema(db: Database.Database): boolean {
  const columns = new Set((db.prepare("PRAGMA table_info(publishing_scheduler_worker_state)").all() as {name:string}[]).map(row=>row.name));
  const queueColumns = new Set((db.prepare("PRAGMA table_info(publishing_queue_items)").all() as {name:string}[]).map(row=>row.name));
  return ["id","worker_id","process_id","generation","lease_expires_at","heartbeat_at","last_poll_at","last_cycle_at","last_cycle_result","last_error_code","poll_interval_seconds","max_concurrent_claims","lease_duration_seconds","read_only_retry_limit","missed_schedule_policy","updated_at"].every(column=>columns.has(column))&&queueColumns.has("account_id")&&queueColumns.has("destination_id")&&queueColumns.has("parent_remote_video_id");
}

/** Phase 5A additive extension. Deliberately separate from normal schema opening; invoke only from the audited publishing migration. */
export function initializeFacebookNewReelQueueSchema(db: Database.Database): void {
  const tx=db.transaction(()=>{
    const columns=new Set((db.prepare("PRAGMA table_info(publishing_queue_items)").all() as {name:string}[]).map(x=>x.name));
    if(!columns.has("reel_lifecycle_state"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_lifecycle_state TEXT NOT NULL DEFAULT 'LEGACY_STAGED' CHECK(reel_lifecycle_state IN ('LEGACY_STAGED','LOCAL_READY','AUTHORIZATION_PENDING','AUTHORIZED_AND_SCHEDULED','PREFLIGHT','START_RESERVED','START_AMBIGUOUS','REMOTE_SESSION_CREATED','UPLOAD_PENDING','FINISH_PENDING','BLOCKED','CANCELLED_BEFORE_REMOTE_WRITE'))");
    if(!columns.has("reel_start_operation_id"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_start_operation_id TEXT");
    if(!columns.has("reel_upload_url_ciphertext"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_upload_url_ciphertext TEXT");
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS publishing_queue_remote_reel_id_immutable
      BEFORE UPDATE OF remote_video_id ON publishing_queue_items
      WHEN OLD.remote_video_id IS NOT NULL AND NEW.remote_video_id IS NOT OLD.remote_video_id
      BEGIN SELECT RAISE(ABORT,'publishing_queue_remote_reel_id_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_remote_reel_id_requires_start_reservation
      BEFORE UPDATE OF remote_video_id ON publishing_queue_items
      WHEN OLD.reel_lifecycle_state <> 'LEGACY_STAGED' AND OLD.remote_video_id IS NULL AND NEW.remote_video_id IS NOT NULL AND
        NOT (OLD.reel_lifecycle_state='START_RESERVED' AND OLD.reel_start_operation_id IS NOT NULL AND NEW.reel_lifecycle_state='REMOTE_SESSION_CREATED' AND NEW.state='uploading' AND NEW.reel_upload_url_ciphertext IS NOT NULL)
      BEGIN SELECT RAISE(ABORT,'publishing_queue_remote_reel_id_requires_start_reservation'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_operation_immutable
      BEFORE UPDATE OF reel_start_operation_id ON publishing_queue_items
      WHEN OLD.reel_start_operation_id IS NOT NULL AND NEW.reel_start_operation_id IS NOT OLD.reel_start_operation_id
      BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_operation_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_operation_requires_reservation
      BEFORE UPDATE OF reel_start_operation_id ON publishing_queue_items
      WHEN OLD.reel_start_operation_id IS NULL AND NEW.reel_start_operation_id IS NOT NULL AND
        NOT (OLD.reel_lifecycle_state='PREFLIGHT' AND NEW.reel_lifecycle_state='START_RESERVED' AND OLD.state='preflight_verification' AND NEW.state='preflight_verification')
      BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_operation_requires_reservation'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_facebook_reel_binding_immutable
      BEFORE UPDATE OF job_id,delivery_id,platform,account_id,destination_id,content_mode,source_artifact_id,source_sha256,metadata_revision_id,parent_delivery_id,parent_remote_video_id,sequence_number,idempotency_key ON publishing_queue_items
      WHEN OLD.reel_lifecycle_state <> 'LEGACY_STAGED' AND (
        NEW.job_id IS NOT OLD.job_id OR NEW.delivery_id IS NOT OLD.delivery_id OR NEW.platform IS NOT OLD.platform OR
        NEW.account_id IS NOT OLD.account_id OR NEW.destination_id IS NOT OLD.destination_id OR NEW.content_mode IS NOT OLD.content_mode OR
        NEW.source_artifact_id IS NOT OLD.source_artifact_id OR NEW.source_sha256 IS NOT OLD.source_sha256 OR
        NEW.metadata_revision_id IS NOT OLD.metadata_revision_id OR NEW.parent_delivery_id IS NOT OLD.parent_delivery_id OR
        NEW.parent_remote_video_id IS NOT OLD.parent_remote_video_id OR NEW.sequence_number IS NOT OLD.sequence_number OR
        NEW.idempotency_key IS NOT OLD.idempotency_key
      ) BEGIN SELECT RAISE(ABORT,'publishing_queue_facebook_reel_binding_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_facebook_reel_lifecycle_transition
      BEFORE UPDATE OF reel_lifecycle_state ON publishing_queue_items
      WHEN OLD.reel_lifecycle_state <> NEW.reel_lifecycle_state AND NOT (
        (OLD.reel_lifecycle_state='LEGACY_STAGED' AND NEW.reel_lifecycle_state='LOCAL_READY' AND NEW.platform='facebook' AND NEW.state='awaiting_authorization' AND NEW.remote_video_id IS NULL) OR
        (OLD.reel_lifecycle_state='LOCAL_READY' AND NEW.reel_lifecycle_state IN ('AUTHORIZATION_PENDING','BLOCKED','CANCELLED_BEFORE_REMOTE_WRITE')) OR
        (OLD.reel_lifecycle_state='AUTHORIZATION_PENDING' AND NEW.reel_lifecycle_state IN ('LOCAL_READY','AUTHORIZED_AND_SCHEDULED','BLOCKED','CANCELLED_BEFORE_REMOTE_WRITE')) OR
        (OLD.reel_lifecycle_state='AUTHORIZED_AND_SCHEDULED' AND NEW.reel_lifecycle_state IN ('LOCAL_READY','PREFLIGHT','BLOCKED','CANCELLED_BEFORE_REMOTE_WRITE')) OR
        (OLD.reel_lifecycle_state='PREFLIGHT' AND NEW.reel_lifecycle_state IN ('AUTHORIZED_AND_SCHEDULED','START_RESERVED','BLOCKED','CANCELLED_BEFORE_REMOTE_WRITE')) OR
        (OLD.reel_lifecycle_state='START_RESERVED' AND NEW.reel_lifecycle_state='START_AMBIGUOUS' AND NEW.state='ambiguous') OR
        (OLD.reel_lifecycle_state='START_RESERVED' AND NEW.reel_lifecycle_state='REMOTE_SESSION_CREATED' AND NEW.state='uploading' AND NEW.remote_video_id IS NOT NULL AND NEW.reel_upload_url_ciphertext IS NOT NULL) OR
        (OLD.reel_lifecycle_state='REMOTE_SESSION_CREATED' AND NEW.reel_lifecycle_state IN ('UPLOAD_PENDING','BLOCKED')) OR
        (OLD.reel_lifecycle_state='UPLOAD_PENDING' AND NEW.reel_lifecycle_state IN ('FINISH_PENDING','BLOCKED')) OR
        (OLD.reel_lifecycle_state='BLOCKED' AND NEW.reel_lifecycle_state IN ('LOCAL_READY','CANCELLED_BEFORE_REMOTE_WRITE'))
      ) BEGIN SELECT RAISE(ABORT,'publishing_queue_facebook_reel_lifecycle_transition_invalid'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_delivery_remote_video_id_immutable
      BEFORE UPDATE OF remote_video_id ON publishing_deliveries
      WHEN OLD.remote_video_id IS NOT NULL AND NEW.remote_video_id IS NOT OLD.remote_video_id
      BEGIN SELECT RAISE(ABORT,'publishing_delivery_remote_video_id_immutable'); END;
      CREATE INDEX IF NOT EXISTS idx_publishing_queue_reel_lifecycle ON publishing_queue_items(platform,reel_lifecycle_state,scheduled_at);
    `);
  });tx.immediate();
  if(!hasFacebookNewReelQueueSchema(db)||(db.pragma("foreign_key_check") as unknown[]).length)throw new Error("Facebook new-Reel queue schema verification failed");
}

/** Phase 5B additive lifecycle extension. It does not run during normal database opening. */
export function initializeFacebookNewReelDeliverySchema(db: Database.Database): void {
  const tx=db.transaction(()=>{
    const columns=new Set((db.prepare("PRAGMA table_info(publishing_queue_items)").all() as {name:string}[]).map(x=>x.name));
    if(!columns.has("reel_delivery_state"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_delivery_state TEXT NOT NULL DEFAULT 'NOT_APPLICABLE' CHECK(reel_delivery_state IN ('NOT_APPLICABLE','UPLOAD_PENDING','UPLOAD_RESERVED','UPLOADING','UPLOAD_CONFIRMED','FINISH_RESERVED','FINISH_AMBIGUOUS','PROCESSING','VERIFY_PENDING','PUBLISHED_VERIFIED','BLOCKED','RECONCILIATION_REQUIRED'))");
    if(!columns.has("reel_upload_operation_id"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_upload_operation_id TEXT");
    if(!columns.has("reel_finish_operation_id"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_finish_operation_id TEXT");
    if(!columns.has("reel_transfer_ack_json"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_transfer_ack_json TEXT");
    if(!columns.has("reel_finish_ack_json"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_finish_ack_json TEXT");
    if(!columns.has("reel_upload_url_sha256"))db.exec("ALTER TABLE publishing_queue_items ADD COLUMN reel_upload_url_sha256 TEXT");
    // Backfill only already-created new-Reel sessions. Legacy staged media remains NOT_APPLICABLE.
    db.exec("UPDATE publishing_queue_items SET reel_delivery_state='UPLOAD_PENDING' WHERE reel_lifecycle_state IN ('REMOTE_SESSION_CREATED','UPLOAD_PENDING') AND remote_video_id IS NOT NULL AND reel_delivery_state='NOT_APPLICABLE'");
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_upload_operation_immutable
      BEFORE UPDATE OF reel_upload_operation_id ON publishing_queue_items
      WHEN OLD.reel_upload_operation_id IS NOT NULL AND NEW.reel_upload_operation_id IS NOT OLD.reel_upload_operation_id
      BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_upload_operation_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_finish_operation_immutable
      BEFORE UPDATE OF reel_finish_operation_id ON publishing_queue_items
      WHEN OLD.reel_finish_operation_id IS NOT NULL AND NEW.reel_finish_operation_id IS NOT OLD.reel_finish_operation_id
      BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_finish_operation_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_upload_operation_requires_reservation
      BEFORE UPDATE OF reel_upload_operation_id ON publishing_queue_items
      WHEN OLD.reel_upload_operation_id IS NULL AND NEW.reel_upload_operation_id IS NOT NULL AND
        NOT (OLD.reel_delivery_state='UPLOAD_PENDING' AND NEW.reel_delivery_state='UPLOAD_RESERVED' AND NEW.remote_video_id IS NOT NULL)
      BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_upload_operation_requires_reservation'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_finish_operation_requires_reservation
      BEFORE UPDATE OF reel_finish_operation_id ON publishing_queue_items
      WHEN OLD.reel_finish_operation_id IS NULL AND NEW.reel_finish_operation_id IS NOT NULL AND
        NOT (OLD.reel_delivery_state='UPLOAD_CONFIRMED' AND NEW.reel_delivery_state='FINISH_RESERVED' AND NEW.remote_video_id IS NOT NULL)
      BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_finish_operation_requires_reservation'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_delivery_state_transition
      BEFORE UPDATE OF reel_delivery_state ON publishing_queue_items
      WHEN OLD.reel_delivery_state<>NEW.reel_delivery_state AND NOT (
        (OLD.reel_delivery_state='NOT_APPLICABLE' AND NEW.reel_delivery_state='UPLOAD_PENDING' AND NEW.remote_video_id IS NOT NULL) OR
        (OLD.reel_delivery_state='NOT_APPLICABLE' AND NEW.reel_delivery_state='BLOCKED') OR
        (OLD.reel_delivery_state='UPLOAD_PENDING' AND NEW.reel_delivery_state IN ('UPLOAD_RESERVED','BLOCKED','RECONCILIATION_REQUIRED')) OR
        (OLD.reel_delivery_state='UPLOAD_RESERVED' AND NEW.reel_delivery_state IN ('UPLOAD_PENDING','UPLOADING','BLOCKED','RECONCILIATION_REQUIRED')) OR
        (OLD.reel_delivery_state='UPLOADING' AND NEW.reel_delivery_state IN ('UPLOAD_CONFIRMED','RECONCILIATION_REQUIRED','BLOCKED')) OR
        (OLD.reel_delivery_state='UPLOAD_CONFIRMED' AND NEW.reel_delivery_state IN ('FINISH_RESERVED','BLOCKED')) OR
        (OLD.reel_delivery_state='FINISH_RESERVED' AND NEW.reel_delivery_state IN ('FINISH_AMBIGUOUS','PROCESSING','VERIFY_PENDING','BLOCKED')) OR
        (OLD.reel_delivery_state='FINISH_AMBIGUOUS' AND NEW.reel_delivery_state IN ('PROCESSING','VERIFY_PENDING','PUBLISHED_VERIFIED','RECONCILIATION_REQUIRED')) OR
        (OLD.reel_delivery_state='PROCESSING' AND NEW.reel_delivery_state IN ('VERIFY_PENDING','PUBLISHED_VERIFIED','RECONCILIATION_REQUIRED','BLOCKED')) OR
        (OLD.reel_delivery_state='VERIFY_PENDING' AND NEW.reel_delivery_state IN ('PROCESSING','PUBLISHED_VERIFIED','RECONCILIATION_REQUIRED','BLOCKED')) OR
        (OLD.reel_delivery_state='RECONCILIATION_REQUIRED' AND NEW.reel_delivery_state IN ('UPLOAD_CONFIRMED','PROCESSING','VERIFY_PENDING','PUBLISHED_VERIFIED','BLOCKED'))
      ) BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_delivery_state_transition_invalid'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_ack_immutable
      BEFORE UPDATE OF reel_transfer_ack_json,reel_finish_ack_json ON publishing_queue_items
      WHEN (OLD.reel_transfer_ack_json IS NOT NULL AND NEW.reel_transfer_ack_json IS NOT OLD.reel_transfer_ack_json) OR
           (OLD.reel_finish_ack_json IS NOT NULL AND NEW.reel_finish_ack_json IS NOT OLD.reel_finish_ack_json)
      BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_ack_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS publishing_queue_reel_upload_url_hash_immutable
      BEFORE UPDATE OF reel_upload_url_sha256 ON publishing_queue_items
      WHEN OLD.reel_upload_url_sha256 IS NOT NULL AND NEW.reel_upload_url_sha256 IS NOT OLD.reel_upload_url_sha256
      BEGIN SELECT RAISE(ABORT,'publishing_queue_reel_upload_url_hash_immutable'); END;
      CREATE INDEX IF NOT EXISTS idx_publishing_queue_reel_delivery_state ON publishing_queue_items(platform,reel_delivery_state,scheduled_at);
    `);
  });tx.immediate();
  if(!hasFacebookNewReelDeliverySchema(db)||(db.pragma("foreign_key_check") as unknown[]).length)throw new Error("Facebook new-Reel delivery schema verification failed");
}

export function hasFacebookNewReelDeliverySchema(db: Database.Database): boolean {
  const columns=new Set((db.prepare("PRAGMA table_info(publishing_queue_items)").all() as {name:string}[]).map(x=>x.name));
  const triggers=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map((x:any)=>x.name));
  const indexes=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as {name:string}[]).map(x=>x.name));
  return ["reel_delivery_state","reel_upload_operation_id","reel_finish_operation_id","reel_transfer_ack_json","reel_finish_ack_json","reel_upload_url_sha256"].every(x=>columns.has(x))&&["publishing_queue_reel_upload_operation_immutable","publishing_queue_reel_finish_operation_immutable","publishing_queue_reel_upload_operation_requires_reservation","publishing_queue_reel_finish_operation_requires_reservation","publishing_queue_reel_delivery_state_transition","publishing_queue_reel_ack_immutable","publishing_queue_reel_upload_url_hash_immutable"].every(trigger=>triggers.has(trigger))&&indexes.has("idx_publishing_queue_reel_delivery_state");
}

export function hasFacebookNewReelQueueSchema(db: Database.Database): boolean {
  const columns=new Set((db.prepare("PRAGMA table_info(publishing_queue_items)").all() as {name:string}[]).map(x=>x.name));
  const triggers=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map((x:any)=>x.name));
  return ["reel_lifecycle_state","reel_start_operation_id","reel_upload_url_ciphertext"].every(x=>columns.has(x))&&["publishing_queue_remote_reel_id_immutable","publishing_queue_remote_reel_id_requires_start_reservation","publishing_queue_reel_operation_immutable","publishing_queue_reel_operation_requires_reservation","publishing_queue_facebook_reel_binding_immutable","publishing_queue_facebook_reel_lifecycle_transition","publishing_delivery_remote_video_id_immutable"].every(trigger=>triggers.has(trigger));
}
