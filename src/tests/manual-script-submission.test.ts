import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import { getManualScriptSubmissionContext, submitManualScript } from "../core/manual-script-submission.js";
import { advancePipelineStage, assertScriptGenerationOutput, decideCurrentApproval } from "../db/stages.js";
import { ManualScriptGenerationOutputSchema } from "../core/script-generation-output.js";
import { createTestOperator } from "./helpers/operator-auth.js";
import { bootstrapLocalAdministrator } from "../operator/api/auth.js";
import { createOperatorServer } from "../operator/api/server.js";

const claims=[
  {id:"claim",groupId:"group-qr-1",text:"QR Code has error correction capability to restore data if the code is dirty or damaged."},
  {id:"claim-qr-2",groupId:"group-qr-2",text:"The error correction capability depends on the amount of data to be corrected."},
  {id:"claim-qr-3",groupId:"group-qr-3",text:"Four error correction levels are available for users to choose according to the operating environment."},
  {id:"claim-qr-4",groupId:"group-qr-4",text:"The QR Code error correction feature is implemented by adding a Reed-Solomon Code to the original data."},
];
const sourceText=claims.map(c=>c.text).join(" ");
function draft(){return {
  hook:{id:"manual-hook",purpose:"hook",text:"What if part of a QR Code is damaged?",supportingClaimIds:[]},
  body:claims.map((claim,index)=>({id:`manual-body-${index+1}`,purpose:index===0?"explanation":"support",text:claim.text,supportingClaimIds:[claim.id]})),
  closing:{id:"manual-closing",purpose:"payoff",text:"A useful distinction to keep in mind.",supportingClaimIds:[]},
};}
async function fixture(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"manual-script-submission-"));const dbPath=path.join(dir,"test.sqlite");const db=new Database(dbPath);const prior=process.env.HARNESS_ARTIFACT_ROOT;process.env.HARNESS_ARTIFACT_ROOT=path.join(dir,"artifacts");
  const jobId="manual-script-job";researchValidationFixture(db,jobId,true,sourceText,claims[0]!.text,"https://www.qrcode.com/en/about/error_correction.html",claims.slice(1).map(c=>c));
  const validation=await runResearchValidationStage(db,jobId);assert.equal(validation.status,"completed");
  const operator=createTestOperator(db);
  const run=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running'").get(jobId) as {id:string};
  return {dir,db,jobId,runId:run.id,operator,restore:()=>{if(prior===undefined)delete process.env.HARNESS_ARTIFACT_ROOT;else process.env.HARNESS_ARTIFACT_ROOT=prior;}};
}

test("manual script submission binds validated claims and sources, remains pending, and survives database reopen",async()=>{
  const f=await fixture();try{
    const context=getManualScriptSubmissionContext(f.db,f.jobId);assert.equal(context.mode,"submit");if(context.mode!=="submit")throw new Error("submit context expected");assert.equal(context.claims.length,4);
    const result=submitManualScript(f.db,f.jobId,{...draft(),stageRunId:f.runId},f.operator);
    assert.equal(result.output.version,3);assert.equal(result.output.origin.kind,"MANUAL_SUBMISSION");assert.equal(result.output.origin.submittedByOperatorId,f.operator.id);assert.equal(result.output.origin.submittedBy,f.operator.username);assert.equal(result.output.citations.length,4);assert.equal(result.job.current_stage,"script_approval");assert.equal(result.job.status,"waiting_approval");
    const approval=f.db.prepare("SELECT id,status,stage_run_id FROM approvals WHERE job_id=? AND stage='script_approval'").get(f.jobId) as {id:string;status:string;stage_run_id:string};assert.equal(approval.status,"pending");
    assert.throws(()=>advancePipelineStage(f.db,f.jobId,"script_approval",approval.stage_run_id),/not been decided/i);
    const persisted=assertScriptGenerationOutput(f.db,f.jobId,(f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.runId) as {output_json:string}).output_json,f.runId);assert.equal(persisted.version,3);
    const artifact=f.db.prepare("SELECT path,sha256 FROM artifacts WHERE id=?").get(result.output.submissionArtifact.artifactId) as {path:string;sha256:string};assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(process.env.HARNESS_ARTIFACT_ROOT!,artifact.path.replace(/^data\/artifacts\//u,"")))).digest("hex"),artifact.sha256);
    f.db.close();const reopened=new Database(path.join(f.dir,"test.sqlite"),{readonly:true,fileMustExist:true});try{const row=reopened.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.runId) as {output_json:string};const output=ManualScriptGenerationOutputSchema.parse(JSON.parse(row.output_json));assert.equal(output.origin.submissionId,result.output.origin.submissionId);assert.equal(output.content.fullNarration,result.output.content.fullNarration);assert.equal(getManualScriptSubmissionContext(reopened,f.jobId).mode,"review");}finally{reopened.close();}
  }finally{try{f.db.close()}catch{}f.restore();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test("manual submission rejects unsupported, duplicate, out-of-scope, or too-short content and cannot bypass approval",async()=>{
  const f=await fixture();try{
    const baseline=draft();
    assert.throws(()=>submitManualScript(f.db,f.jobId,{...baseline,stageRunId:f.runId,submittedBy:"Spoofed Name"} as any,f.operator),/unrecognized key/i);
    assert.throws(()=>submitManualScript(f.db,f.jobId,{...baseline,stageRunId:f.runId,body:[...baseline.body,{id:"dup",purpose:"payoff",text:claims[0]!.text,supportingClaimIds:[claims[0]!.id]}]},f.operator),/exactly once/i);
    assert.throws(()=>submitManualScript(f.db,f.jobId,{...baseline,stageRunId:f.runId,body:baseline.body.map((s,i)=>i===0?{...s,text:"Every damaged code scans successfully.",supportingClaimIds:[claims[0]!.id]}:s)},f.operator),/unsupported outcome|factual|grounding/i);
    assert.throws(()=>submitManualScript(f.db,f.jobId,{...baseline,stageRunId:f.runId,body:baseline.body.map((s,i)=>i===0?{...s,supportingClaimIds:["outside-validation"]}:s)},f.operator),/outside the validated evidence/i);
    const short={...baseline,hook:{...baseline.hook,text:"A damaged code?"},body:[{...baseline.body[0]!,text:"QR Code restores data.",supportingClaimIds:[claims[0]!.id]}],closing:{...baseline.closing,text:"That matters."}};
    assert.throws(()=>submitManualScript(f.db,f.jobId,{...short,stageRunId:f.runId},f.operator),/word-count|duration/i);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM artifacts WHERE job_id=?").get(f.jobId) as {n:number}).n,0);
    const valid=submitManualScript(f.db,f.jobId,{...baseline,stageRunId:f.runId},f.operator);
    const approval=f.db.prepare("SELECT id,stage_run_id FROM approvals WHERE job_id=? AND stage='script_approval'").get(f.jobId) as {id:string;stage_run_id:string};
    decideCurrentApproval(f.db,f.jobId,"rejected","Needs revision",approval.id,approval.stage_run_id,f.operator);
    assert.throws(()=>advancePipelineStage(f.db,f.jobId,"script_approval",approval.stage_run_id),/rejected/i);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='voice_generation'").get(f.jobId) as {n:number}).n,0);
    assert.equal((f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.runId) as {output_json:string}).output_json.length>0,true);
    assert.equal(valid.output.review.status,"pending_human_approval");
  }finally{f.db.close();f.restore();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test("very short manual closing is flagged for human review without rewriting narration",async()=>{
  const f=await fixture();try{
    const candidate={...draft(),closing:{...draft().closing,text:"The clever part."}};
    const submitted=submitManualScript(f.db,f.jobId,{...candidate,stageRunId:f.runId},f.operator);
    assert.equal(submitted.output.content.closing.text,"The clever part.");
    assert.match(submitted.output.review.warnings?.[0]??"",/closing section is very short/i);
    const context=getManualScriptSubmissionContext(f.db,f.jobId);
    assert.equal(context.mode,"review");if(context.mode==="review")assert.match(context.warnings[0]??"",/not been rewritten/i);
  }finally{f.db.close();f.restore();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test("authenticated Operator submission and script approval use only the server principal",async()=>{
  const f=await fixture();const password="isolated manual operator password";f.db.prepare("DELETE FROM operator_users").run();const principal=await bootstrapLocalAdministrator(f.db,"manual.operator",password);const server=createOperatorServer(f.db,{actionsEnabled:true,writableDb:f.db,expectedOrigin:"http://127.0.0.1:5173"});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const base=`http://127.0.0.1:${(server.address() as any).port}`;
  try{
    const login=await fetch(base+"/api/auth/login",{method:"POST",headers:{Origin:"http://127.0.0.1:5173","Content-Type":"application/json"},body:JSON.stringify({username:"manual.operator",password})});assert.equal(login.status,200);const session=await login.json() as any;const headers={Origin:"http://127.0.0.1:5173","Content-Type":"application/json",Cookie:login.headers.get("set-cookie")!.split(";")[0]!,"X-CSRF-Token":session.csrfToken};
    const spoofed=await fetch(base+`/api/actions/jobs/${f.jobId}/manual-script-submission`,{method:"POST",headers,body:JSON.stringify({...draft(),stageRunId:f.runId,submittedBy:"Spoofed Client"})});assert.equal(spoofed.status,409);assert.equal((f.db.prepare("SELECT COUNT(*) n FROM artifacts WHERE job_id=?").get(f.jobId) as {n:number}).n,0);
    const submitted=await fetch(base+`/api/actions/jobs/${f.jobId}/manual-script-submission`,{method:"POST",headers,body:JSON.stringify({...draft(),stageRunId:f.runId})});assert.equal(submitted.status,201);const result=await submitted.json() as any;assert.equal(result.output.origin.submittedByOperatorId,principal.id);assert.equal(result.output.origin.submittedBy,principal.username);assert.equal(result.job.current_stage,"script_approval");
    const approval=f.db.prepare("SELECT id,stage_run_id FROM approvals WHERE job_id=? AND stage='script_approval'").get(f.jobId) as {id:string;stage_run_id:string};const decision=await fetch(base+`/api/actions/jobs/${f.jobId}/approval-decision`,{method:"POST",headers,body:JSON.stringify({approvalId:approval.id,stageRunId:approval.stage_run_id,decision:"approved",note:"Reviewed in isolated API test"})});assert.equal(decision.status,200);const actor=f.db.prepare("SELECT operator_id FROM operator_approval_attributions WHERE approval_id=?").get(approval.id) as {operator_id:string};assert.equal(actor.operator_id,principal.id);assert.equal((f.db.prepare("SELECT status FROM approvals WHERE id=?").get(approval.id) as {status:string}).status,"approved");
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));f.db.close();f.restore();fs.rmSync(f.dir,{recursive:true,force:true});}
});
