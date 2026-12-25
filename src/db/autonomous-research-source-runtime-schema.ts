import crypto from "node:crypto";
import type Database from "better-sqlite3";

/** Separate source-access pointer: it carries no authority to make editorial decisions. */
export function hasAutonomousResearchSourceRuntimeSchema(db: Database.Database): boolean {
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomous_research_source_runtime'").get();
    const trigger = db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='autonomous_research_source_runtime_no_delete'").get();
    const columns = new Set((db.prepare("PRAGMA table_info(autonomous_research_source_runtime)").all() as Array<{name:string}>).map(row => row.name));
    const sql=(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='autonomous_research_source_runtime'").get() as {sql:string}|undefined)?.sql??"";
    const foreignKeys=db.prepare("PRAGMA foreign_key_list(autonomous_research_source_runtime)").all() as Array<{table:string;from:string;to:string}>;
    return Boolean(table && trigger && ["id","enabled","policy_id","policy_version","definition_sha256","activated_by_operator_id","activated_at","updated_at"].every(name => columns.has(name)) &&
      sql.includes("CHECK(id='local')") && sql.includes("CHECK(enabled IN(0,1))") && sql.includes("CHECK((enabled=0") &&
      foreignKeys.some(key=>key.table==="autonomous_editorial_policies"&&key.from==="policy_id"&&key.to==="id") &&
      foreignKeys.some(key=>key.table==="operator_users"&&key.from==="activated_by_operator_id"&&key.to==="id"));
  } catch { return false; }
}

/** Additive migration helper. Called only by the audited isolated migration, never at API startup. */
export function initializeAutonomousResearchSourceRuntimeSchema(db: Database.Database): void {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map(row => row.name));
  for (const name of ["autonomous_editorial_policies","autonomous_editorial_policy_events","autonomous_editorial_runtime","operator_users"]) {
    if (!tables.has(name)) throw new Error("autonomous_research_source_runtime_prerequisite_missing");
  }
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomous_research_source_runtime'").get());
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS autonomous_research_source_runtime (
      id TEXT PRIMARY KEY CHECK(id='local'),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
      policy_id TEXT,
      policy_version INTEGER,
      definition_sha256 TEXT,
      activated_by_operator_id TEXT,
      activated_at TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(policy_id,policy_version) REFERENCES autonomous_editorial_policies(id,version) ON DELETE RESTRICT,
      FOREIGN KEY(activated_by_operator_id) REFERENCES operator_users(id) ON DELETE RESTRICT,
      CHECK((enabled=0 AND policy_id IS NULL AND policy_version IS NULL AND definition_sha256 IS NULL AND activated_by_operator_id IS NULL AND activated_at IS NULL)
        OR (enabled=1 AND policy_id IS NOT NULL AND policy_version IS NOT NULL AND length(definition_sha256)=64 AND activated_by_operator_id IS NOT NULL AND activated_at IS NOT NULL))
    );
    INSERT OR IGNORE INTO autonomous_research_source_runtime(id) VALUES('local');
    CREATE TRIGGER IF NOT EXISTS autonomous_research_source_runtime_no_delete BEFORE DELETE ON autonomous_research_source_runtime BEGIN SELECT RAISE(ABORT,'autonomous_research_source_runtime_required'); END;`);
    // One-time compatibility adoption: preserve an already approved v1 source policy without
    // retaining a shared runtime switch. Subsequent runs never resynchronize either pointer.
    const row = db.prepare(`SELECT r.enabled,r.policy_id,r.policy_version,r.activated_by_operator_id,r.activated_at,
        p.definition_json,p.definition_sha256
      FROM autonomous_editorial_runtime r JOIN autonomous_editorial_policies p ON p.id=r.policy_id AND p.version=r.policy_version
      WHERE r.id='local' AND r.enabled=1`).get() as any;
    const target = db.prepare("SELECT enabled FROM autonomous_research_source_runtime WHERE id='local'").get() as {enabled:number};
    if (!existed && target.enabled === 0 && row?.policy_id && row.activated_by_operator_id && row.activated_at &&
        crypto.createHash("sha256").update(row.definition_json).digest("hex") === row.definition_sha256) {
      const definition = JSON.parse(row.definition_json);
      const approved = db.prepare(`SELECT 1 FROM autonomous_editorial_policy_events e WHERE e.policy_id=? AND e.policy_version=? AND e.event_type='approved'
        AND NOT EXISTS(SELECT 1 FROM autonomous_editorial_policy_events x WHERE x.policy_id=e.policy_id AND x.policy_version=e.policy_version AND x.event_type='revoked' AND x.created_at>e.created_at) LIMIT 1`).get(row.policy_id,row.policy_version);
      if (approved && definition.automaticResearchSources?.enabled === true) {
        db.prepare(`UPDATE autonomous_research_source_runtime SET enabled=1,policy_id=?,policy_version=?,definition_sha256=?,activated_by_operator_id=?,activated_at=?,updated_at=? WHERE id='local' AND enabled=0`)
          .run(row.policy_id,row.policy_version,row.definition_sha256,row.activated_by_operator_id,row.activated_at,new Date().toISOString());
      }
    }
    if (!hasAutonomousResearchSourceRuntimeSchema(db)) throw new Error("autonomous_research_source_runtime_schema_incomplete");
    if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("autonomous_research_source_runtime_foreign_key_check_failed");
  }).immediate();
}
