// Read-only recovery: compare existing base64 values to the stored key identity.
// Never print, persist, replace, or generate key material.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const Database=require('better-sqlite3');
const db=new Database('data/harness.db',{readonly:true,fileMustExist:true});
const records=db.prepare("SELECT token_key_id,token_ciphertext FROM publishing_accounts WHERE status='connected'").all();
db.close();
let scanned=0,values=0;const matches=[],errors=[];
function inspectText(file,content){
  scanned++;
  for(const candidate of new Set(content.match(/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/=])/g)??[])){
   const key=Buffer.from(candidate,'base64');if(key.length!==32)continue;values++;
   const keyId=crypto.createHash('sha256').update(key).digest('hex').slice(0,16);
   const row=records.find(r=>r.token_key_id===keyId);if(!row)continue;
   try {
    const blob=JSON.parse(row.token_ciphertext),decipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(blob.iv,'base64url'));
    decipher.setAAD(Buffer.from(`oddly-technical-publishing-v1:${keyId}`));decipher.setAuthTag(Buffer.from(blob.tag,'base64url'));
    decipher.update(Buffer.from(blob.data,'base64url'));decipher.final();
    matches.push({file,authenticated:true});
   } finally { key.fill(0); }
  }
}
function inspect(file){
 try{
  const stat=fs.statSync(file);if(!stat.isFile()||stat.size>40*1024*1024)return;
  inspectText(file,fs.readFileSync(file,'utf8'));
 }catch(e){errors.push({file,code:e.code??'read_failed'});}
}
function walk(root){
 try{for(const item of fs.readdirSync(root,{withFileTypes:true})){
  if(item.isSymbolicLink())continue;
  const full=path.join(root,item.name);
  if(item.isDirectory()&&!['node_modules','.git','plugins','cache','venvs','models'].includes(item.name))walk(full);
  else if(item.isFile()&&(/\.(jsonl|json|txt|ps1|cmd|bat|env)$/i.test(item.name)||item.name.startsWith('.env')))inspect(full);
 }}catch(e){errors.push({file:root,code:e.code??'read_failed'});}
}
if(process.argv.includes('--stdin')){
 try { for(const record of JSON.parse(fs.readFileSync(0,'utf8')))inspectText(record.source,record.content); }
 catch {errors.push({file:'in-memory configuration',code:'configuration_inspection_failed'});}
}else for(const target of process.argv.slice(2)){if(fs.existsSync(target)){if(fs.statSync(target).isDirectory())walk(target);else inspect(target);}}
console.log(JSON.stringify({scannedFiles:scanned,existingBase64ValuesChecked:values,matches,errors},null,2));
