import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {encryptPublishingSecret,decryptPublishingSecret} from '../core/publishing-crypto.js';

const sealed=encryptPublishingSecret('local recovery self-test; not an OAuth token');
assert.equal(decryptPublishingSecret(sealed),'local recovery self-test; not an OAuth token');
const db=new Database('data/harness.db',{readonly:true,fileMustExist:true});
try {
 const checks=(db.prepare("SELECT platform,token_ciphertext FROM publishing_accounts WHERE status='connected'").all() as any[]).map(row=>{
  try {decryptPublishingSecret(row.token_ciphertext);return {platform:row.platform,originalKeyRecovered:true};}
  catch(error){const code=error instanceof Error?error.message:'decryption_failed';if(!['publishing_encryption_key_mismatch','publishing_ciphertext_authentication_failed'].includes(code))throw error;return {platform:row.platform,originalKeyRecovered:false,code};}
 });
 console.log(JSON.stringify({recoveryEncryptionRoundtrip:'PASS',checks,providerVerified:false,providerWrites:0},null,2));
} finally {db.close();}
