import crypto from 'node:crypto';
import type Database from 'better-sqlite3';

/** Called inside the account-save transaction before a different-key OAuth replacement.
 * Retains the complete original encrypted record without attempting to decrypt it.
 */
export function preserveCredentialBeforeKeyChange(db:Database.Database, platform:string, remoteAccountId:string, newKeyId:string):void {
    const old=db.prepare('SELECT * FROM publishing_accounts WHERE platform=? AND remote_account_id=?').get(platform,remoteAccountId) as Record<string,unknown>|undefined;
    if(!old?.token_ciphertext || old.token_key_id===newKeyId)return;
    db.exec(`CREATE TABLE IF NOT EXISTS publishing_credential_recovery_archive (
        snapshot_sha256 TEXT PRIMARY KEY, account_id TEXT NOT NULL, original_key_id TEXT NOT NULL,
        encrypted_account_snapshot_json TEXT NOT NULL, preserved_at TEXT NOT NULL
    )`);
    const snapshot=JSON.stringify(old),digest=crypto.createHash('sha256').update(snapshot).digest('hex');
    db.prepare('INSERT OR IGNORE INTO publishing_credential_recovery_archive VALUES(?,?,?,?,?)').run(digest,old.id,old.token_key_id,snapshot,new Date().toISOString());
    const saved=db.prepare('SELECT encrypted_account_snapshot_json FROM publishing_credential_recovery_archive WHERE snapshot_sha256=?').get(digest) as {encrypted_account_snapshot_json:string}|undefined;
    if(saved?.encrypted_account_snapshot_json!==snapshot)throw new Error('publishing_original_credential_preservation_failed');
}
