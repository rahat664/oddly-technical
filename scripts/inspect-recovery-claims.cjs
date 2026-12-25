const Database=require('better-sqlite3');
const db=new Database('data/harness.db',{readonly:true,fileMustExist:true});
const job='f46f9650-d70d-4bce-a264-c2d184206da5';
const run=db.prepare("SELECT id,summary_json FROM research_verification_runs WHERE job_id=? AND status='completed' ORDER BY rowid DESC LIMIT 1").get(job);
const groups=db.prepare('SELECT g.id,g.canonical_claim_text,v.verification_status,v.reasoning,v.factors_json FROM research_claim_groups g JOIN research_claim_group_verifications v ON v.group_id=g.id AND v.job_id=g.job_id WHERE g.job_id=? AND v.run_id=?').all(job,run.id);
for(const group of groups){group.sources=db.prepare('SELECT DISTINCT s.id,s.title,s.url,s.content_sha256,c.claim_text,c.evidence_text FROM research_claim_group_members m JOIN research_claims c ON c.id=m.claim_id JOIN research_sources s ON s.id=c.source_id WHERE m.run_id=? AND m.group_id=?').all(run.id,group.id);}
console.log(JSON.stringify({job,run,groups},null,2));db.close();
