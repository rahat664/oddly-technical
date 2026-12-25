import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import {initializeSchema} from '../db/schema.js';
import {initializeOperatorAuthSchema} from '../operator/api/auth.js';
import {initializePublishingSchema} from '../db/publishing-schema.js';
import {saveConnectedAccount,getAccountToken} from '../core/publishing.js';
import {preserveCredentialBeforeKeyChange} from '../core/publishing-credential-recovery.js';

test('credential recovery retains exact old encrypted record and rolls back atomically',()=>{
    const db=new Database(':memory:');
    try {
        db.exec('CREATE TABLE publishing_accounts(id TEXT,platform TEXT,remote_account_id TEXT,token_key_id TEXT,token_ciphertext TEXT)');
        db.prepare('INSERT INTO publishing_accounts VALUES(?,?,?,?,?)').run('account','youtube','channel','old-key','original-ciphertext');
        const old=db.prepare('SELECT * FROM publishing_accounts').get();
        preserveCredentialBeforeKeyChange(db,'youtube','channel','old-key');
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='publishing_credential_recovery_archive'").get(),undefined);
        assert.throws(()=>db.transaction(()=>{preserveCredentialBeforeKeyChange(db,'youtube','channel','new-key');throw new Error('abort')})());
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='publishing_credential_recovery_archive'").get(),undefined);
        db.transaction(()=>{preserveCredentialBeforeKeyChange(db,'youtube','channel','new-key');preserveCredentialBeforeKeyChange(db,'youtube','channel','new-key')})();
        const rows=db.prepare('SELECT * FROM publishing_credential_recovery_archive').all() as any[];
        assert.equal(rows.length,1);assert.deepEqual(JSON.parse(rows[0].encrypted_account_snapshot_json),old);
        assert.deepEqual(db.prepare('SELECT * FROM publishing_accounts').get(),old);
    } finally {db.close();}
});

test('actual account reconnection preserves original ciphertext before replacing the active token',()=>{
    const previous=process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY,db=new Database(':memory:');
    try {
        db.pragma('foreign_keys=ON');initializeSchema(db);initializeOperatorAuthSchema(db);initializePublishingSchema(db);
        const actor={id:'recovery-admin',username:'recovery-admin',role:'admin' as const};
        db.prepare("INSERT INTO operator_users(id,username,role,password_salt,password_hash) VALUES(?,?,'admin',?,?)").run(actor.id,actor.username,Buffer.alloc(16),Buffer.alloc(64));
        const account={platform:'youtube' as const,remoteAccountId:'exact-channel',displayName:'Original channel',tasks:[],scopes:[],token:{accessToken:'old-test-token'},tokenExpiresAt:null};
        process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY=crypto.randomBytes(32).toString('base64');
        const saved=saveConnectedAccount(db,account,actor),before=db.prepare('SELECT * FROM publishing_accounts WHERE id=?').get(saved.id);
        process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY=crypto.randomBytes(32).toString('base64');
        assert.throws(()=>getAccountToken(db,saved.id,'youtube'),/publishing_encryption_key_mismatch/);
        const recovered=saveConnectedAccount(db,{...account,token:{accessToken:'new-test-token'}},actor);
        assert.equal(recovered.id,saved.id);assert.deepEqual(getAccountToken(db,saved.id,'youtube'),{accessToken:'new-test-token'});
        const archived=db.prepare('SELECT encrypted_account_snapshot_json FROM publishing_credential_recovery_archive WHERE account_id=?').get(saved.id) as any;
        assert.deepEqual(JSON.parse(archived.encrypted_account_snapshot_json),before);
    } finally {db.close();if(previous===undefined)delete process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY;else process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY=previous;}
});
