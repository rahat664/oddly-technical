// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import { detectUnsupportedCrossClaimRelationship, runScriptGenerationStage } from "../core/run-script-generation-stage.js";
import { buildScriptGenerationPrompt } from "../core/run-script-generation-stage.js";
import { decideCurrentApproval, reworkRejectedScriptApproval } from "../db/stages.js";

test("grounded script generation uses only validation claims and advances to approval",async()=>{
    const db=researchValidationFixture(); try {
        await runResearchValidationStage(db,"job");
        let calls=0;
        const result=await runScriptGenerationStage(db,"job",{
            generate:async()=>{calls++;return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:{hook:{id:"hook",text:"Watch this clever trick.",purpose:"hook",supportingClaimIds:[]},body:[{id:"body",text:"QR codes can recover data when part of the code is dirty or damaged.",purpose:"explanation",supportingClaimIds:["claim"]},{id:"body2",text:"This capability helps preserve the information.",purpose:"payoff",supportingClaimIds:["claim"]}],closing:{id:"closing",text:"The clever part.",purpose:"closing",supportingClaimIds:[]}}}},
            review:async()=>({classification:"supported",reasoning:"The excerpt supports the segment."}),
        });
        assert.equal(result.status,"completed");assert.equal(calls,1);assert.equal(result.job?.current_stage,"script_approval");assert.equal(result.job?.status,"waiting_approval");
        const output=(db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation'").get() as {output_json:string}).output_json;assert.doesNotMatch(output,/50%|30%|25%/);assert.equal((db.prepare("SELECT COUNT(*) n FROM approvals WHERE stage='script_approval'").get() as {n:number}).n,1);
    } finally {db.close();}
});

test("script generation honors its explicit validation parent when a newer validation row exists",async()=>{
    const db=researchValidationFixture(); try {
        await runResearchValidationStage(db,"job");
        const validationOutput=(db.prepare("SELECT output_json FROM stage_runs WHERE id='validation-stage'").get() as any).output_json;
        db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,output_json) VALUES('validation-newer','job','research_validation','completed',2,CURRENT_TIMESTAMP,?)").run(validationOutput);
        const result=await runScriptGenerationStage(db,"job",{maxAttempts:1,generate:async()=>({provider:"fake",model:"test",generationTokensPerSecond:null,draft:{hook:{id:"h",text:"Watch this clever trick.",purpose:"hook",supportingClaimIds:[]},body:[{id:"b",text:"QR codes can recover data when the code is dirty or damaged. This validated capability describes recovery of the encoded data when visible portions are affected by dirt or damage.",purpose:"body",supportingClaimIds:["claim"]}],closing:{id:"c",text:"Done.",purpose:"closing",supportingClaimIds:[]}}}),review:async()=>({classification:"supported",reasoning:"ok"})});
        assert.equal(result.status,"completed");
        const output=JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as any).output_json);
        assert.equal(output.bindings.researchValidationStageRunId,"validation-stage");
    } finally { db.close(); }
});

test("unsupported numeric narration is rejected even with an allowed claim",async()=>{
    const db=researchValidationFixture(); try {await runResearchValidationStage(db,"job");const result=await runScriptGenerationStage(db,"job",{maxAttempts:1,generate:async()=>({provider:"fake",model:"test",generationTokensPerSecond:null,draft:{hook:{id:"h",text:"QR codes restore 50% of data.",purpose:"hook",supportingClaimIds:["claim"]},body:[{id:"b",text:"This is a factual claim.",purpose:"body",supportingClaimIds:["claim"]}],closing:{id:"c",text:"Done.",purpose:"closing",supportingClaimIds:[]}}}),review:async()=>({classification:"supported",reasoning:"ok"})});assert.equal(result.status,"failed");assert.match(result.error,/unsupported numeric|grounded script/i);assert.equal((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation'").get() as {output_json:string|null}).output_json,null);} finally {db.close();}
});

test("echoed input object is rejected, feeds structural retry feedback, then valid draft succeeds",async()=>{
    const db=researchValidationFixture(); try {await runResearchValidationStage(db,"job");let attempt=0;let retryFailure:string|null=null;const valid={hook:{id:"h",text:"Watch this clever trick.",purpose:"hook",supportingClaimIds:[]},body:[{id:"b",text:"QR codes can recover data when part of the code is dirty or damaged.",purpose:"body",supportingClaimIds:["claim"]},{id:"b2",text:"This capability helps preserve the information.",purpose:"payoff",supportingClaimIds:["claim"]}],closing:{id:"c",text:"The clever part.",purpose:"closing",supportingClaimIds:[]}};const result=await runScriptGenerationStage(db,"job",{generate:async(input)=>{attempt++;retryFailure=input.failure;return attempt===1?({topic:input.topic,contentType:input.contentType,allowedClaims:input.claims} as any):({provider:"fake",model:"test",generationTokensPerSecond:null,draft:valid});},review:async()=>({classification:"supported",reasoning:"ok"})});assert.equal(result.status,"completed");assert.equal(attempt,2);assert.match(retryFailure ?? "",/hook|body|closing|validation/i);assert.equal((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation'").get() as {output_json:string}).output_json.includes("allowedClaims"),false);} finally {db.close();}
});

test("script prompt separates tagged context from the strict output contract",()=>{
    const prompt=buildScriptGenerationPrompt({topic:"Why QR codes work",contentType:"short",attempt:1,failure:null,claims:[{claimId:"claim",groupId:"group",claimType:"factual",importance:4,verificationStatus:"verified",sourceId:"source",evidence:{text:"QR codes can recover data when damaged.",start:null,end:null}}]});
    assert.match(prompt,/TOPIC:/);assert.match(prompt,/ALLOWED FACTUAL CLAIMS:/);assert.match(prompt,/top-level output fields must be exactly: hook, body, closing/);assert.match(prompt,/Do not repeat TOPIC, CONTENT TYPE, or ALLOWED CLAIMS/);assert.doesNotMatch(prompt,/"allowedClaims"\s*:/);assert.match(prompt,/CLAIM ID: claim/);
    assert.match(prompt,/CREATOR STYLE PREFERENCES \(lowest priority; style only\)/);
    assert.match(prompt,/factual restrictions, safety rules, and editorial requirements take precedence/);
    assert.match(prompt,/"before we get started"/);
});

test("long-form prompts do not inherit Shorts duration limits or preferences",()=>{
    const prompt=buildScriptGenerationPrompt({topic:"A long-form topic",contentType:"long_form",attempt:1,failure:null,claims:[]});
    assert.doesNotMatch(prompt,/SHORTS DURATION POLICY/);
    assert.doesNotMatch(prompt,/15-45 seconds/);
    assert.doesNotMatch(prompt,/20-35 seconds/);
});

test("hook and script prompt modes share creator voice guidance without changing claims or framing",()=>{
    const common={topic:"Why QR codes work",contentType:"short",attempt:1,failure:null,claims:[{claimId:"claim",groupId:"group",claimType:"factual",importance:4,evidence:{text:"QR codes can recover data when damaged."}}]};
    const hookPrompt=buildScriptGenerationPrompt({...common,phase:"hook",hookSlot:"open_question"});
    const scriptPrompt=buildScriptGenerationPrompt({...common,phase:"script",hook:{id:"hook-1",text:"Why can damaged data still be recovered?"},generationClaimIds:["claim"]});
    for(const prompt of [hookPrompt,scriptPrompt]){
        assert.match(prompt,/CREATOR STYLE PREFERENCES/);
        assert.match(prompt,/CLAIM ID: claim/);
        assert.match(prompt,/QR codes can recover data when damaged\./);
    }
    assert.match(hookPrompt,/Requested framing slot: open_question/);
    assert.match(scriptPrompt,/SELECTED HOOK[\s\S]*Why can damaged data still be recovered/);
    assert.match(scriptPrompt,/SELECTED HOOK CLAIM IDS \(these bind only the selected hook\)[\s\S]*claim/);
});

test("script prompt treats hypothetical hook and approved topic as context, not evidence",()=>{
    const prompt=buildScriptGenerationPrompt({
        topic:"Why QR codes can still work when part of the code is damaged",
        contentType:"short",
        attempt:1,
        failure:null,
        claims:[{claimId:"claim-1",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Error correction can restore encoded data when a QR Code is dirty or damaged."}}],
        hook:{id:"hypothetical",text:"What if a QR code could still scan properly even if its top quarter was torn off?",supportingClaimIds:[]},
        generationClaimIds:["claim-1"],
        scriptEvidenceClaimIds:["claim-1"],
        phase:"script",
    });
    assert.match(prompt,/TOPIC and SELECTED HOOK are editorial context, not factual evidence/);
    assert.match(prompt,/A hypothetical or rhetorical hook is a question, not proof/);
    assert.match(prompt,/Do not answer an unsupported damage scenario/);
    assert.match(prompt,/Claims are independent unless one supplied evidence excerpt explicitly states their relationship/);
    assert.match(prompt,/Error correction can restore encoded data when a QR Code is dirty or damaged/);
});

test("separate valid facts cannot be composed into an unsupported QR/Reed-Solomon relationship",()=>{
    const claims=[
        {claimId:"qr",groupId:"g1",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"s1",evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",start:null,end:null}},
        {claimId:"rs",groupId:"g2",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"s2",evidence:{text:"Reed-Solomon Code is a mathematical error correction method used for music CDs etc.",start:null,end:null}},
    ];
    const issue=detectUnsupportedCrossClaimRelationship("QR codes use a special error correction method called Reed-Solomon coding.",claims);
    assert.match(issue ?? "",/Unsupported relationship/i);
    assert.equal(detectUnsupportedCrossClaimRelationship("QR codes can restore data when the code is dirty or damaged.",[claims[0]!]),null);
});

test("rejected script approval reopens an immutable new generation attempt",async()=>{
    const db=researchValidationFixture(); try {await runResearchValidationStage(db,"job");const {createTestOperator}=await import("./helpers/operator-auth.js");const operator=createTestOperator(db);const valid={hook:{id:"h",text:"Watch this clever trick.",purpose:"hook",supportingClaimIds:[]},body:[{id:"b",text:"QR codes can recover data when part of the code is dirty or damaged.",purpose:"body",supportingClaimIds:["claim"]},{id:"b2",text:"This capability helps preserve the information.",purpose:"payoff",supportingClaimIds:["claim"]}],closing:{id:"c",text:"The clever part.",purpose:"closing",supportingClaimIds:[]}};const first=await runScriptGenerationStage(db,"job",{generate:async()=>({provider:"fake",model:"test",generationTokensPerSecond:null,draft:valid}),review:async()=>({classification:"supported",reasoning:"ok"})});assert.equal(first.status,"completed");const old=(db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as {output_json:string}).output_json;decideCurrentApproval(db,"job","rejected","Unsupported relationship: use only directly supported facts.",undefined,undefined,operator);const reopened=reworkRejectedScriptApproval(db,"job");assert.equal(reopened.status,"running");assert.equal(reopened.current_stage,"script_generation");assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='script_generation'").get() as {n:number}).n,2);assert.equal((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as {output_json:string}).output_json,old);const second=await runScriptGenerationStage(db,"job",{generate:async(input)=>{assert.match(input.editorialFeedback ?? "",/Unsupported relationship/);return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:valid};},review:async()=>({classification:"supported",reasoning:"ok"})});assert.equal(second.status,"completed");assert.equal(second.job?.current_stage,"script_approval");assert.equal((db.prepare("SELECT COUNT(*) n FROM approvals WHERE stage='script_approval'").get() as {n:number}).n,2);assert.equal((db.prepare("SELECT COUNT(*) n FROM approvals WHERE status='rejected'").get() as {n:number}).n,1); } finally {db.close();}
});






