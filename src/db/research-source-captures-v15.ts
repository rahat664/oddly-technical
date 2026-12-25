import type Database from "better-sqlite3";

/** Additive, append-only history for recaptured versions of an existing source identity. */
export function createResearchSourceCaptureSchemaV15(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS research_source_refresh_operations (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
      source_id TEXT NOT NULL,
      expected_content_sha256 TEXT NOT NULL CHECK(length(expected_content_sha256)=64),
      policy_id TEXT NOT NULL,
      policy_version INTEGER NOT NULL CHECK(policy_version>0),
      policy_sha256 TEXT NOT NULL CHECK(length(policy_sha256)=64),
      operator_id TEXT NOT NULL,
      rationale TEXT NOT NULL CHECK(length(trim(rationale))>=12),
      source_url TEXT NOT NULL,
      worker_pid INTEGER NOT NULL,
      worker_instance_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','succeeded','unchanged','failed','interrupted')),
      result_capture_id TEXT,
      result_json TEXT,
      before_content_sha256 TEXT,
      after_content_sha256 TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT,
      FOREIGN KEY(source_id,job_id) REFERENCES research_sources(id,job_id) ON DELETE RESTRICT,
      CHECK((status='running' AND finished_at IS NULL) OR (status<>'running' AND finished_at IS NOT NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_research_source_refresh_one_running_job
      ON research_source_refresh_operations(job_id) WHERE status='running';
    CREATE INDEX IF NOT EXISTS idx_research_source_refresh_source
      ON research_source_refresh_operations(job_id,source_id,created_at);

    CREATE TABLE IF NOT EXISTS research_source_captures (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version>0),
      capture_kind TEXT NOT NULL CHECK(capture_kind IN ('legacy_snapshot','initial_fetch','authorized_refresh')),
      refresh_operation_id TEXT REFERENCES research_source_refresh_operations(id) ON DELETE RESTRICT,
      url TEXT NOT NULL,
      canonical_url TEXT,
      title TEXT,
      publisher TEXT,
      publication_date TEXT,
      publication_date_provenance_json TEXT,
      update_date TEXT,
      update_date_provenance_json TEXT,
      fetched_at TEXT,
      http_status INTEGER,
      content_type TEXT,
      content_bytes INTEGER NOT NULL CHECK(content_bytes>=0),
      content_text TEXT NOT NULL,
      content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
      response_sha256 TEXT CHECK(response_sha256 IS NULL OR length(response_sha256)=64),
      metadata_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(source_id,version),
      FOREIGN KEY(source_id,job_id) REFERENCES research_sources(id,job_id) ON DELETE RESTRICT,
      CHECK((capture_kind='legacy_snapshot' AND response_sha256 IS NULL) OR
            (capture_kind<>'legacy_snapshot' AND response_sha256 IS NOT NULL)),
      CHECK((capture_kind='authorized_refresh' AND refresh_operation_id IS NOT NULL) OR
            (capture_kind<>'authorized_refresh' AND refresh_operation_id IS NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_research_source_captures_hash
      ON research_source_captures(job_id,source_id,content_sha256);
    CREATE TRIGGER IF NOT EXISTS research_source_capture_no_update
      BEFORE UPDATE ON research_source_captures
      BEGIN SELECT RAISE(ABORT,'Research source captures are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS research_source_capture_no_delete
      BEFORE DELETE ON research_source_captures
      BEGIN SELECT RAISE(ABORT,'Research source capture history is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS research_source_refresh_identity_immutable
      BEFORE UPDATE OF id,request_id,job_id,source_id,expected_content_sha256,policy_id,policy_version,policy_sha256,
        operator_id,rationale,source_url,worker_pid,worker_instance_id,created_at
      ON research_source_refresh_operations
      BEGIN SELECT RAISE(ABORT,'Research source refresh binding is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS research_source_refresh_terminal_immutable
      BEFORE UPDATE ON research_source_refresh_operations WHEN OLD.status<>'running'
      BEGIN SELECT RAISE(ABORT,'Terminal source refresh operations are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS research_source_refresh_no_delete
      BEFORE DELETE ON research_source_refresh_operations
      BEGIN SELECT RAISE(ABORT,'Research source refresh history is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS research_source_refresh_status_transition
      BEFORE UPDATE OF status ON research_source_refresh_operations
      WHEN NOT (OLD.status='running' AND NEW.status IN ('succeeded','unchanged','failed','interrupted'))
      BEGIN SELECT RAISE(ABORT,'Invalid source refresh status transition'); END;
    CREATE TRIGGER IF NOT EXISTS research_source_refresh_success_requires_capture
      BEFORE UPDATE OF status ON research_source_refresh_operations
      WHEN NEW.status IN ('succeeded','unchanged') AND NOT EXISTS (
        SELECT 1 FROM research_source_captures c WHERE c.id=NEW.result_capture_id AND c.refresh_operation_id=NEW.id
          AND c.job_id=NEW.job_id AND c.source_id=NEW.source_id AND c.content_sha256=NEW.after_content_sha256
      )
      BEGIN SELECT RAISE(ABORT,'Successful source refresh requires its exact immutable capture'); END;
  `);
}

export function hasResearchSourceCaptureSchema(db: Database.Database): boolean {
  try {
    const required:Record<string,string[]>={
      research_source_refresh_operations:["id","request_id","job_id","source_id","expected_content_sha256","policy_id","policy_version","policy_sha256","operator_id","rationale","source_url","worker_pid","worker_instance_id","status","result_capture_id","result_json","before_content_sha256","after_content_sha256","error_code","created_at","finished_at"],
      research_source_captures:["id","job_id","source_id","version","capture_kind","refresh_operation_id","url","canonical_url","title","publisher","publication_date","publication_date_provenance_json","update_date","update_date_provenance_json","fetched_at","http_status","content_type","content_bytes","content_text","content_sha256","response_sha256","metadata_json","created_at"],
    };
    for(const [table,columns] of Object.entries(required)){
      const present=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);if(!present)return false;
      const actual=new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).map(row=>row.name));if(columns.some(column=>!actual.has(column)))return false;
    }
    const indexes=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{name:string}>).map(row=>row.name));
    const triggers=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as Array<{name:string}>).map(row=>row.name));
    return ["idx_research_source_refresh_one_running_job","idx_research_source_refresh_source","idx_research_source_captures_hash"].every(name=>indexes.has(name))&&
      ["research_source_capture_no_update","research_source_capture_no_delete","research_source_refresh_identity_immutable","research_source_refresh_terminal_immutable","research_source_refresh_no_delete","research_source_refresh_status_transition","research_source_refresh_success_requires_capture"].every(name=>triggers.has(name));
  } catch { return false; }
}
