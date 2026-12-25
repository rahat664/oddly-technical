import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import {fetchResearchHtml} from '../core/research-fetch.js';
import {extractReadableText} from '../core/research-source.js';

const stamp=new Date().toISOString().replace(/[:.]/g,'-');
const root=path.resolve('data/recovery',stamp);fs.mkdirSync(root,{recursive:true});
const db=new Database('data/harness.db',{readonly:true,fileMustExist:true});
try {await db.backup(path.join(root,'preserved-harness.sqlite'));} finally {db.close();}
const urls=[
 'https://support.google.com/pixelphone/answer/15701861?hl=en',
 'https://support.google.com/pixelphone/answer/15738128?hl=en',
 'https://support.google.com/pixelphone/answer/16340779?hl=en',
 'https://www.ti.com/product/BQ27441-G1',
];
const captures=[];
for(const [index,url] of urls.entries()){
 try {
  const fetched=await fetchResearchHtml(url,{enforceRobots:true});
  const extracted=extractReadableText(fetched.html);
  const record={url,canonicalUrl:fetched.canonicalUrl,fetchedAt:new Date().toISOString(),httpStatus:fetched.httpStatus,
   responseSha256:crypto.createHash('sha256').update(fetched.html).digest('hex'),
   contentSha256:crypto.createHash('sha256').update(extracted.text).digest('hex'),...extracted,
   gateStatus:'NOT_ADMITTED_NOT_VERIFIED',independence:'Publisher origin only; language variants are not independent'};
  fs.writeFileSync(path.join(root,`source-${index+1}.json`),JSON.stringify(record,null,2));
  captures.push({url,status:'captured',responseSha256:record.responseSha256,contentSha256:record.contentSha256});
 }catch(error){captures.push({url,status:'blocked',error:error instanceof Error?error.message:'capture_failed'});}
}
fs.writeFileSync(path.join(root,'manifest.json'),JSON.stringify({createdAt:new Date().toISOString(),databaseBackup:'preserved-harness.sqlite',captures,
 providerWrites:0,gateChanges:0},null,2));
console.log(JSON.stringify({root,captures,providerWrites:0,gateChanges:0},null,2));
