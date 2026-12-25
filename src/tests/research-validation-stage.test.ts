import test from "node:test";
import assert from "node:assert/strict";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import { advancePipelineStage } from "../db/stages.js";
import { runWithoutPipelineAdvance } from "../core/stage-execution-context.js";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";

test("research validation builds a bounded packet and advances to script generation",async()=>{
    const db=researchValidationFixture(); try { const result=await runResearchValidationStage(db,"job"); assert.equal(result.status,"completed"); assert.equal(result.output.scriptEvidence.claims.length,1); assert.equal(result.job?.current_stage,"script_generation"); assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='validation-stage'").get() as {status:string}).status,"completed"); assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='script_generation'").get() as {n:number}).n,1);const scriptInput=JSON.parse((db.prepare("SELECT input_json FROM stage_runs WHERE stage='script_generation'").get() as {input_json:string}).input_json);assert.equal(scriptInput.parentResearchValidationStageRunId,"validation-stage"); } finally {db.close();}
});

test("research validation can persist a passing checkpoint without creating the next script attempt",async()=>{
    const db=researchValidationFixture(); try {
        const result=await runWithoutPipelineAdvance(()=>runResearchValidationStage(db,"job"));
        assert.equal(result.status,"completed");
        assert.equal(result.stageRunId,"validation-stage");
        assert.equal(result.output.validation.passed,true);
        assert.equal(result.job?.current_stage,"research_validation");
        assert.equal((db.prepare("SELECT status,output_json IS NOT NULL AS has_output FROM stage_runs WHERE id='validation-stage'").get() as any).status,"running");
        assert.equal((db.prepare("SELECT output_json IS NOT NULL AS has_output FROM stage_runs WHERE id='validation-stage'").get() as any).has_output,1);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM stage_runs WHERE stage='script_generation'").get() as any).n,0);
    } finally { db.close(); }
});

test("research validation honors its explicit research parent when a newer research row exists",async()=>{
    const db=researchValidationFixture(); try {
        db.prepare("UPDATE stage_runs SET input_json=? WHERE id='validation-stage'").run(JSON.stringify({parentResearchStageRunId:"research-stage"}));
        db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,output_json) VALUES('research-newer','job','research','completed',2,CURRENT_TIMESTAMP,?)").run((db.prepare("SELECT output_json FROM stage_runs WHERE id='research-stage'").get() as any).output_json);
        const result=await runResearchValidationStage(db,"job");
        assert.equal(result.status,"completed");
        assert.equal(result.output.researchStageRunId,"research-stage");
    } finally { db.close(); }
});

test("research validation transition rejects a missing output",()=>{
    const db=researchValidationFixture(); try { assert.throws(()=>advancePipelineStage(db,"job"),/research validation stage cannot advance/i); } finally {db.close();}
});
