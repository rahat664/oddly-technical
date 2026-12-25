import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { createJob } from "../db/jobs.js";
import { initializeSchema } from "../db/schema.js";
import { startPipeline } from "../db/stages.js";
import { evaluateCurrentTopic } from "../core/evaluate-topic.js";
import { discoverJobResearch } from "../core/discover-research.js";
import { loadDiscoveryConfig } from "../core/research-discovery-config.js";
import { researchBudget, spendResearchBudget, withPhaseLlmAttemptLedger, withResearchBudgetOperation, type ResearchBudget } from "../core/research-budget.js";
import { PHASE_4C4H_ID, PHASE_4C4H_LLM_ALLOWANCE, PhaseLlmBudgetExceeded, ResearchPhaseLedger, assertIsolatedPhasePaths } from "../core/research-phase-ledger.js";
import { checkLlmHealth, checkLlmReadinessOnly, getLlmModelInfo, requestStructuredJson } from "../providers/llm/client.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";

type Fixture={root:string;databasePath:string;artifactRoot:string;ledgerPath:string;db:Database.Database;ledgerDb:Database.Database;ledger:ResearchPhaseLedger;jobId:string;attemptId:string;close:()=>void};
function fixture():Fixture {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"harness-phase-ledger-"));
    const databasePath=path.join(root,"harness.sqlite"),artifactRoot=path.join(root,"artifacts"),ledgerPath=path.join(root,"phase-ledger.sqlite");
    fs.mkdirSync(artifactRoot);
    const db=new Database(databasePath);db.pragma("foreign_keys=ON");initializeSchema(db);
    const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Why QR codes can still work when part of the code is damaged"});startPipeline(db,job.id);
    const ledgerDb=new Database(ledgerPath);const ledger=new ResearchPhaseLedger(ledgerDb);const attemptId="phase-attempt-one";
    ledger.registerAttempt({attemptId,jobId:job.id,database:db,databasePath,artifactRoot});
        let closed=false;
        return {root,databasePath,artifactRoot,ledgerPath,db,ledgerDb,ledger,jobId:job.id,attemptId,close(){if(closed)return;closed=true;try{db.close();}catch{}try{ledger.close();}catch{}try{fs.rmSync(root,{recursive:true,force:true});}catch{}}};
}

test("production research default remains 64 and a per-run override requires the phase ledger",async()=>{
    assert.equal(loadDiscoveryConfig().max_llm_calls,64);
    const db=new Database(":memory:");initializeSchema(db);db.exec("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','QR topic','running','research')");
    try{await assert.rejects(discoverJobResearch(db,"job",{config:{...loadDiscoveryConfig(),max_llm_calls:65},provider:{name:"unused",search:async()=>{assert.fail("search must not start")}}}),/requires_phase_4c4h_isolated_ledger/);}
    finally{db.close();}
});

test("durable phase ledger admits exactly 128 attempts, counts failures/retries, and denies call 129 before transport",()=>{
    const f=fixture();
    try{
        const budget:ResearchBudget={llm:0,network:0,maxLlm:128,maxNetwork:1,llmAttemptsByOperation:{}};
        researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,()=>{
            for(let i=0;i<128;i++){
                const id=withResearchBudgetOperation("source_extraction",()=>spendResearchBudget("llm",{provider:"llama.cpp",model:"test-model"}),"source-test");
                assert.ok(id);
                f.ledger.finish(id!,i<2?"failed":"succeeded",i<2?"timeout":undefined);
            }
        }));
        const nextAttemptId="phase-attempt-two";
        f.ledger.registerAttempt({attemptId:nextAttemptId,jobId:f.jobId,database:f.db,databasePath:f.databasePath,artifactRoot:f.artifactRoot});
        let transported=false;
        researchBudget.run({llm:0,network:0,maxLlm:128,maxNetwork:1},()=>withPhaseLlmAttemptLedger(f.ledger,nextAttemptId,()=>{
            assert.throws(()=>{spendResearchBudget("llm",{provider:"llama.cpp",model:"test-model"});transported=true;},PhaseLlmBudgetExceeded);
        }));
        assert.equal(transported,false);
        assert.equal(budget.llm,128);
        assert.deepEqual(f.ledger.snapshot(),{phaseId:PHASE_4C4H_ID,allowance:128,admitted:128,historicallyReconciled:0,effectiveConsumed:128,remaining:0,failed:2,interrupted:0,unresolved:0,denied:1,budgetExhaustionReason:"phase_allowance_exhausted"});
    }finally{f.close();}
});

test("nested phase-ledger wrappers share the outer attempt counter and cannot reset its ceiling",()=>{
    const f=fixture();
    try{
        researchBudget.run({llm:0,network:0,maxLlm:24,maxNetwork:0},()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,()=>{
            withPhaseLlmAttemptLedger(f.ledger,f.attemptId,()=>{
                for(let i=0;i<2;i++){
                    const id=spendResearchBudget("llm",{provider:"fixture",model:"fixture"});
                    f.ledger.finish(id!,"succeeded");
                }
                assert.throws(()=>spendResearchBudget("llm",{provider:"fixture",model:"fixture"}),/research_llm_budget_exhausted/u);
            });
        },{maxAttempts:2}));
        assert.equal(f.ledger.snapshot().admitted,2);
    }finally{f.close();}
});

test("nested phase-ledger wrappers reject another ledger identity and another ceiling",()=>{
    const f=fixture(),otherDb=new Database(f.ledgerPath),other=new ResearchPhaseLedger(otherDb);
    try{
        assert.throws(()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,()=>
            withPhaseLlmAttemptLedger(other,f.attemptId,()=>undefined)),/phase_llm_nested_context_mismatch/u);
        assert.throws(()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,()=>
            withPhaseLlmAttemptLedger(f.ledger,f.attemptId,()=>undefined,{maxAttempts:3}),{maxAttempts:2}),/phase_llm_nested_budget_mismatch/u);
        assert.equal(f.ledger.snapshot().admitted,0);
    }finally{other.close();f.close();}
});

test("24-attempt operation cap admits concurrent readiness, inference, and retries but blocks request 25 before transport",async()=>{
    const f=fixture();let transportCount=0;
    try{
        await researchBudget.run({llm:0,network:0,maxLlm:24,maxNetwork:0},async()=>
            withPhaseLlmAttemptLedger(f.ledger,f.attemptId,async()=>{
                const attempts=Array.from({length:30},(_,index)=>Promise.resolve().then(()=>{
                    const operation=index===0?"model_readiness":index%3===0?"llm_inference":"verification_initial";
                    const callId=withResearchBudgetOperation(operation as any,()=>spendResearchBudget("llm",{provider:"fixture",model:"fixture"}));
                    transportCount++;
                    f.ledger.finish(callId!,"succeeded");
                }));
                const results=await Promise.allSettled(attempts);
                assert.equal(results.filter(result=>result.status==="fulfilled").length,24);
                assert.equal(results.filter(result=>result.status==="rejected").length,6);
                assert.equal(transportCount,24);
            },{maxAttempts:24}));
        const snapshot=f.ledger.snapshot();
        assert.equal(snapshot.admitted,24);
        assert.equal(snapshot.effectiveConsumed,24);
        assert.equal((f.ledgerDb.prepare("SELECT COUNT(*) n FROM research_phase_llm_calls WHERE operation='model_readiness'").get() as {n:number}).n,1);
    }finally{f.close();}
});

test("phase attempts share persisted allowance across reopen and transport retries are separate admissions",()=>{
    const f=fixture();
    try{
        for(let i=0;i<5;i++){const id=f.ledger.admit({attemptId:f.attemptId,operation:"other",sourceId:null,provider:"llama.cpp",model:"test-model"});f.ledger.finish(id,"failed","transport_failure");}
        f.ledger.close();
        const reopenedDb=new Database(f.ledgerPath);const reopened=new ResearchPhaseLedger(reopenedDb);
        try{
            assert.equal(reopened.snapshot().admitted,5);
            reopened.registerAttempt({attemptId:"phase-attempt-two",jobId:f.jobId,database:f.db,databasePath:f.databasePath,artifactRoot:f.artifactRoot});
            for(let i=0;i<123;i++){const id=reopened.admit({attemptId:"phase-attempt-two",operation:"verification_initial",sourceId:null,provider:"llama.cpp",model:"test-model"});reopened.finish(id,"succeeded");}
            assert.equal(reopened.snapshot().admitted,128);
            assert.throws(()=>reopened.admit({attemptId:"phase-attempt-two",operation:"verification_initial",sourceId:null,provider:"llama.cpp",model:"test-model"}),PhaseLlmBudgetExceeded);
        }finally{reopened.close();}
    }finally{f.db.close();fs.rmSync(f.root,{recursive:true,force:true});}
});

test("simultaneous ledger connections cannot admit more than the shared ceiling",async()=>{
    const f=fixture();const secondDb=new Database(f.ledgerPath);const second=new ResearchPhaseLedger(secondDb);
    try{
        const admitted=await Promise.all(Array.from({length:180},(_,i)=>Promise.resolve().then(()=>{
            const ledger=i%2?f.ledger:second;
            try{return ledger.admit({attemptId:f.attemptId,operation:"other",sourceId:null,provider:"llama.cpp",model:"test-model"});}
            catch(error){if(error instanceof PhaseLlmBudgetExceeded)return null;throw error;}
        })));
        assert.equal(admitted.filter(Boolean).length,128);
        assert.equal(f.ledger.snapshot().admitted,128);
        assert.equal(f.ledger.snapshot().denied,52);
    }finally{second.close();f.close();}
});

test("durable research invocation cap is atomic across ledger connections and terminal invocations cannot restart",async()=>{
    const f=fixture(),secondDb=new Database(f.ledgerPath),second=new ResearchPhaseLedger(secondDb),invocationId="research-stage-invocation";
    try{
        f.db.prepare("UPDATE jobs SET status='running',current_stage='research' WHERE id=?").run(f.jobId);
        f.db.prepare("UPDATE stage_runs SET status='failed',finished_at=CURRENT_TIMESTAMP WHERE job_id=? AND status='running'").run(f.jobId);
        f.db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(?,?,'research','running',1,CURRENT_TIMESTAMP)").run(invocationId,f.jobId);
        f.ledger.beginInvocation({invocationId,attemptId:f.attemptId,jobId:f.jobId,stageRunId:invocationId,database:f.db,maxAttempts:20});
        let transports=0;
        const outcomes=await Promise.all(Array.from({length:40},(_,index)=>Promise.resolve().then(()=>{
            const ledger=index%2?f.ledger:second;
            try{
                const id=ledger.admit({attemptId:f.attemptId,invocationId,operation:index%2?"model_readiness":"llm_inference",sourceId:null,provider:"fixture",model:"fixture"});
                transports++;ledger.finish(id,"succeeded");return "admitted";
            }catch(error){if(error instanceof PhaseLlmBudgetExceeded)return "denied";throw error;}
        })));
        assert.equal(outcomes.filter(x=>x==="admitted").length,20);assert.equal(outcomes.filter(x=>x==="denied").length,20);assert.equal(transports,20);
        assert.equal(f.ledger.invocationSnapshot(invocationId)?.admitted,20);
        assert.equal(f.ledger.snapshot().effectiveConsumed,20);
        f.ledger.finishInvocation(invocationId,"failed");
        assert.throws(()=>f.ledger.beginInvocation({invocationId,attemptId:f.attemptId,jobId:f.jobId,stageRunId:invocationId,database:f.db,maxAttempts:20}),/already_claimed/u);
        assert.throws(()=>second.admit({attemptId:f.attemptId,invocationId,operation:"other",sourceId:null,provider:"fixture",model:"fixture"}),/invocation_binding_invalid/u);
        assert.throws(()=>f.ledgerDb.prepare("DELETE FROM research_phase_invocation_calls").run(),/immutable/u);
    }finally{second.close();f.close();}
});

test("nested research wrappers cannot substitute the durable invocation identity",()=>{
    const f=fixture();
    try {
        assert.throws(()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,()=>
            withPhaseLlmAttemptLedger(f.ledger,f.attemptId,()=>undefined,{maxAttempts:20,invocationId:"other-invocation"}),
        {maxAttempts:20,invocationId:"outer-invocation"}),/nested_invocation_mismatch/u);
    } finally { f.close(); }
});

test("corrupt or unavailable ledger fails closed without resetting existing rows",()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"harness-phase-ledger-corrupt-"));const badPath=path.join(root,"ledger.sqlite");
    const bad=new Database(badPath);bad.exec("CREATE TABLE research_phase_budget(phase_id TEXT PRIMARY KEY)");
    assert.throws(()=>new ResearchPhaseLedger(bad),/phase_llm_ledger_schema_invalid/);bad.close();
    const check=new Database(badPath,{readonly:true});assert.deepEqual(check.prepare("PRAGMA table_info(research_phase_budget)").all().map((c:any)=>c.name),["phase_id"]);check.close();
    fs.rmSync(root,{recursive:true,force:true});
    const unavailable=new Database(":memory:");const ledger=new ResearchPhaseLedger(unavailable);unavailable.close();
    assert.throws(()=>ledger.snapshot());
});

test("existing-ledger validation path does not create, repair, or migrate schema",()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"harness-ledger-open-existing-"));const file=path.join(root,"ledger.sqlite");
    const first=new Database(file);new ResearchPhaseLedger(first);const before=first.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();first.close();
    const reopened=new Database(file);const validated=new ResearchPhaseLedger(reopened,false);
    try{assert.deepEqual(reopened.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all(),before);}
    finally{validated.close();fs.rmSync(root,{recursive:true,force:true});}
});

test("isolated override rejects production/shared paths and cannot inherit an approval",()=>{
    const f=fixture();
    try{
        assert.throws(()=>assertIsolatedPhasePaths({databasePath:f.databasePath,artifactRoot:path.resolve("data/artifacts/job"),ledgerPath:f.ledgerPath,productionDatabasePath:path.resolve("data/harness.db"),sharedArtifactRoot:path.resolve("data/artifacts")}),/artifact_root_overlaps_shared/);
        assert.throws(()=>assertIsolatedPhasePaths({databasePath:path.resolve("data/harness.db"),artifactRoot:f.artifactRoot,ledgerPath:f.ledgerPath,productionDatabasePath:path.resolve("data/harness.db"),sharedArtifactRoot:path.resolve("data/artifacts")}),/database_overlaps_production/);
        const stage=f.db.prepare("SELECT id FROM stage_runs WHERE job_id=?").get(f.jobId) as {id:string};
        f.ledgerDb.prepare("DELETE FROM research_phase_attempts WHERE attempt_id=?").run(f.attemptId);
        f.db.prepare("INSERT INTO approvals(id,job_id,stage,stage_run_id,status) VALUES('unexpected',?,'topic_approval',?,'approved')").run(f.jobId,stage.id);
        assert.throws(()=>f.ledger.registerAttempt({attemptId:"second-job-attempt",jobId:f.jobId,database:f.db,databasePath:f.databasePath,artifactRoot:f.artifactRoot}),/fresh_and_unapproved/);
    }finally{f.close();}
});

test("existing provider-call guard prevents transport even inside the phase ledger context",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;let providerCalls=0;
    globalThis.fetch=async()=>{providerCalls++;assert.fail("a denied request must not reach provider transport");};
    try{
        const budget:ResearchBudget={llm:0,network:0,maxLlm:0,maxNetwork:0};
        await researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,async()=>{
            await assert.rejects(requestStructuredJson({system:"test",user:"test",schema:{type:"object"},singleAttempt:true},z.object({ok:z.boolean()})),/llm_budget_exhausted/);
        }));
        assert.equal(providerCalls,0);assert.equal(f.ledger.snapshot().admitted,0);
    }finally{globalThis.fetch=originalFetch;f.close();}
});

test("failed model-readiness request is admitted first and remains charged",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;let transports=0;
    globalThis.fetch=async()=>{transports++;throw new Error("ECONNREFUSED fixture");};
    try{
        const budget:ResearchBudget={llm:0,network:0,maxLlm:2,maxNetwork:0};
        await researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,async()=>{
            await assert.rejects(getLlmModelInfo(),/LLM server unavailable/);
        }));
        assert.equal(transports,1);
        assert.equal(budget.llm,1);
        const calls=f.ledgerDb.prepare("SELECT operation,status,failure_code FROM research_phase_llm_calls").all();
        assert.deepEqual(calls,[{operation:"model_readiness",status:"failed",failure_code:"provider_transport_failure"}]);
        assert.equal(f.ledger.snapshot().admitted,1);
    }finally{globalThis.fetch=originalFetch;f.close();}
});

test("wrong model identity remains a readiness failure and is metered",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;let transports=0;
    globalThis.fetch=async()=>{transports++;return new Response(JSON.stringify({data:[{id:"different-model"}]}),{headers:{"content-type":"application/json"}});};
    try{
        const budget:ResearchBudget={llm:0,network:0,maxLlm:2,maxNetwork:0};
        await researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,async()=>{
            const info=await getLlmModelInfo();
            assert.equal(info.expectedModelLoaded,false);
            assert.deepEqual(info.loadedModels,["different-model"]);
        }));
        assert.equal(transports,1);
        assert.equal(f.ledger.snapshot().admitted,1);
        assert.equal((f.ledgerDb.prepare("SELECT operation,status FROM research_phase_llm_calls").get() as any).operation,"model_readiness");
    }finally{globalThis.fetch=originalFetch;f.close();}
});

test("phase-exhausted readiness is denied before provider transport",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;let transports=0;
    globalThis.fetch=async()=>{transports++;return new Response("unexpected");};
    try{
        for(let i=0;i<PHASE_4C4H_LLM_ALLOWANCE;i++){
            const id=f.ledger.admit({attemptId:f.attemptId,operation:"other",sourceId:null,provider:"llama.cpp",model:"test-model"});
            f.ledger.finish(id,"succeeded");
        }
        const budget:ResearchBudget={llm:0,network:0,maxLlm:128,maxNetwork:0};
        await researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,async()=>{
            await assert.rejects(getLlmModelInfo(),/phase_4c4h_llm_budget_exhausted/);
        }));
        assert.equal(transports,0);
        assert.equal(f.ledger.snapshot().admitted,128);
        assert.equal(f.ledger.snapshot().denied,1);
    }finally{globalThis.fetch=originalFetch;f.close();}
});

test("ledger-bound health, model readiness and inference use separate single admissions",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;const requested:string[]=[];
    globalThis.fetch=async(input)=>{
        const url=String(input);requested.push(new URL(url).pathname);
        if(url.endsWith("/health"))return new Response("ok");
        if(url.endsWith("/v1/models"))return new Response(JSON.stringify({data:[{id:"oddly-qwen3-4b"}]}),{headers:{"content-type":"application/json"}});
        if(url.endsWith("/v1/chat/completions"))return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({ok:true})}}]}),{headers:{"content-type":"application/json"}});
        assert.fail(`unexpected provider route: ${url}`);
    };
    try{
        const budget:ResearchBudget={llm:0,network:0,maxLlm:4,maxNetwork:0};
        await researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,async()=>{
            assert.equal((await checkLlmHealth()).healthy,true);
            await withResearchBudgetOperation("source_extraction",()=>requestStructuredJson(
                {system:"test",user:"test",schema:{type:"object"},singleAttempt:true},z.object({ok:z.boolean()}),
            ));
        }));
        assert.deepEqual(requested,["/health","/v1/models","/v1/chat/completions"]);
        assert.equal(budget.llm,3);
        const operations=f.ledgerDb.prepare("SELECT operation,status,COUNT(*) AS n FROM research_phase_llm_calls GROUP BY operation,status ORDER BY operation").all();
        assert.deepEqual(operations,[
            {operation:"model_readiness",status:"succeeded",n:1},
            {operation:"provider_health",status:"succeeded",n:1},
            {operation:"source_extraction",status:"succeeded",n:1},
        ]);
        assert.equal(f.ledger.snapshot().admitted,3);
    }finally{globalThis.fetch=originalFetch;f.close();}
});

test("readiness-only uses exactly health and model GET admissions and never posts inference",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;const methods:Array<{path:string;method:string}>=[];
    globalThis.fetch=async(input,init)=>{
        const url=String(input),method=init?.method??"GET";methods.push({path:new URL(url).pathname,method});
        if(url.endsWith("/health"))return new Response("ok");
        if(url.endsWith("/v1/models"))return new Response(JSON.stringify({data:[{id:"oddly-qwen3-4b"}]}),{headers:{"content-type":"application/json"}});
        assert.fail(`readiness-only must not call ${url}`);
    };
    try{
        const budget:ResearchBudget={llm:0,network:0,maxLlm:64,maxNetwork:0,llmAttemptsByOperation:{}};
        const result=await researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,checkLlmReadinessOnly));
        assert.equal(result.inferenceTested,false);assert.deepEqual(methods,[{path:"/health",method:"GET"},{path:"/v1/models",method:"GET"}]);
        assert.equal(f.ledger.snapshot().admitted,2);assert.deepEqual(f.ledgerDb.prepare("SELECT operation,status FROM research_phase_llm_calls ORDER BY rowid").all(),[
            {operation:"provider_health",status:"succeeded"},{operation:"model_readiness",status:"succeeded"},
        ]);
    }finally{globalThis.fetch=originalFetch;f.close();}
});

test("readiness health failure is metered once and prevents the model-list request",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;const paths:string[]=[];
    globalThis.fetch=async(input)=>{const url=String(input);paths.push(new URL(url).pathname);return new Response("unavailable",{status:503});};
    try{
        const budget:ResearchBudget={llm:0,network:0,maxLlm:64,maxNetwork:0,llmAttemptsByOperation:{}};
        await researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,async()=>assert.rejects(checkLlmReadinessOnly(),/llm_readiness_failed/)));
        assert.deepEqual(paths,["/health"]);assert.equal(f.ledger.snapshot().admitted,1);assert.equal(budget.llm,1);
        assert.deepEqual(f.ledgerDb.prepare("SELECT operation,status,failure_code FROM research_phase_llm_calls").all(),[{operation:"provider_health",status:"failed",failure_code:"http_503"}]);
    }finally{globalThis.fetch=originalFetch;f.close();}
});

test("inference transport retries are admitted and failed individually after readiness",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;let postCalls=0;
    globalThis.fetch=async(input)=>{
        const url=String(input);
        if(url.endsWith("/health"))return new Response("ok");
        if(url.endsWith("/v1/models"))return new Response(JSON.stringify({data:[{id:"oddly-qwen3-4b"}]}),{headers:{"content-type":"application/json"}});
        if(url.endsWith("/v1/chat/completions")){postCalls++;return new Response("unavailable",{status:503});}
        assert.fail(`unexpected provider route: ${url}`);
    };
    try{
        const budget:ResearchBudget={llm:0,network:0,maxLlm:8,maxNetwork:0};
        await researchBudget.run(budget,()=>withPhaseLlmAttemptLedger(f.ledger,f.attemptId,async()=>{
            assert.equal((await checkLlmHealth()).healthy,true);
            await assert.rejects(requestStructuredJson({system:"test",user:"test",schema:{type:"object"}},z.object({ok:z.boolean()})),/transport failed/);
        }));
        assert.equal(postCalls,loadLlmRuntimeConfig().transportFailureAttempts);
        assert.equal(budget.llm,2+postCalls);
        const failures=f.ledgerDb.prepare("SELECT COUNT(*) AS n FROM research_phase_llm_calls WHERE operation='llm_inference' AND status='failed' AND failure_code='http_503'").get() as {n:number};
        assert.equal(failures.n,postCalls);
        assert.equal(f.ledger.snapshot().admitted,2+postCalls);
    }finally{globalThis.fetch=originalFetch;f.close();}
});

test("explicit phase-bound topic evaluation records mocked inference in the same durable allowance",async()=>{
    const f=fixture();const originalFetch=globalThis.fetch;let chatCalls=0;
    globalThis.fetch=async(input)=>{
        const url=String(input);
        if(url.endsWith("/v1/chat/completions")){chatCalls++;return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({ok:true})}}]}),{headers:{"content-type":"application/json"}});}
        return new Response(JSON.stringify({data:[{id:"oddly-qwen3-4b"}]}),{headers:{"content-type":"application/json"}});
    };
    try{
        await assert.rejects(evaluateCurrentTopic(f.db,f.jobId,async()=>{
            await requestStructuredJson({system:"test",user:"test",schema:{type:"object"},singleAttempt:true},z.object({ok:z.boolean()}));
            throw new Error("fixture_stop_after_inference");
        },{ledger:f.ledger,attemptId:f.attemptId,artifactRoot:f.artifactRoot}),/fixture_stop_after_inference/);
        assert.equal(chatCalls,1);
        const snapshot=f.ledger.snapshot();
        assert.equal(snapshot.admitted,1);
        assert.equal(snapshot.remaining,127);
        assert.equal(snapshot.unresolved,0);
        const operation=f.ledgerDb.prepare("SELECT operation,status FROM research_phase_llm_calls").get();
        assert.deepEqual(operation,{operation:"topic_evaluation",status:"succeeded"});
    }finally{globalThis.fetch=originalFetch;f.close();}
});

function bindAuthorizedHistoricalAttempt(f:Fixture):void {
    f.ledgerDb.prepare("DELETE FROM research_phase_attempts WHERE attempt_id=?").run(f.attemptId);
    f.ledgerDb.prepare(`INSERT INTO research_phase_attempts(attempt_id,phase_id,job_id,database_path,artifact_root)
        VALUES(?,?,?,?,?)`).run("4a42dbdb-121f-4944-8208-86f58c7ba2df",PHASE_4C4H_ID,
        "2f41f11c-bb62-479e-8d82-6f587ce18c94",f.databasePath,f.artifactRoot);
}

const authorizedHistoricalReadiness={attemptId:"4a42dbdb-121f-4944-8208-86f58c7ba2df",jobId:"2f41f11c-bb62-479e-8d82-6f587ce18c94",
    stageRunId:"fbbc286f-05d6-494d-ac5a-5667613dacfa",discoveryRunId:"61e06b6f-75f5-4dad-ab65-b2f8d2e9ba6e"};

test("the single authorized historical readiness reconciliation is append-only, idempotent and survives reopen",()=>{
    const f=fixture();
    try{
        bindAuthorizedHistoricalAttempt(f);
        const originalCall=f.ledger.admit({attemptId:authorizedHistoricalReadiness.attemptId,operation:"topic_evaluation",sourceId:null,provider:"llama.cpp",model:"oddly-qwen3-4b"});
        f.ledger.finish(originalCall,"succeeded");
        const originalRows=f.ledgerDb.prepare("SELECT * FROM research_phase_llm_calls ORDER BY call_id").all();
        const first=f.ledger.reconcileAuthorizedHistoricalReadinessRequest(authorizedHistoricalReadiness);
        assert.deepEqual(first,{reconciliationId:"4c4h-model-readiness-get-20261022-140452-140453",created:true,effectiveConsumed:2,remaining:126});
        assert.deepEqual(f.ledger.snapshot(),{phaseId:PHASE_4C4H_ID,allowance:128,admitted:1,historicallyReconciled:1,effectiveConsumed:2,remaining:126,failed:0,interrupted:0,unresolved:0,denied:0,budgetExhaustionReason:null});
        assert.deepEqual(f.ledgerDb.prepare("SELECT * FROM research_phase_llm_calls ORDER BY call_id").all(),originalRows);
        const reconciliation=f.ledgerDb.prepare("SELECT * FROM research_phase_reconciliations").get() as Record<string,unknown>;
        assert.equal(reconciliation.operation,"model_readiness");assert.equal(reconciliation.http_method,"GET");
        assert.equal(reconciliation.provider,"llama.cpp");assert.equal(reconciliation.model,"oddly-qwen3-4b");
        assert.equal(reconciliation.endpoint,"http://127.0.0.1:8080/v1/models");
        assert.equal(reconciliation.event_window_start,"2026-10-22 14:04:52");assert.equal(reconciliation.event_window_end,"2026-10-22 14:04:53");
        assert.equal(reconciliation.event_time_interpretation,"recorded_naive_event_window_timezone_unspecified_no_exact_instant_asserted");
        assert.equal(reconciliation.quantity,1);assert.equal(reconciliation.status,"historical_reconciled");
        const provenance=JSON.parse(String(reconciliation.provenance_json));
        assert.deepEqual(provenance.map((event:any)=>event.eventId),[31,32]);
        assert.throws(()=>f.ledgerDb.prepare("UPDATE research_phase_reconciliations SET quantity=0").run(),/phase_reconciliation_append_only/);
        assert.throws(()=>f.ledgerDb.prepare("DELETE FROM research_phase_reconciliations").run(),/phase_reconciliation_append_only/);

        f.ledger.close();
        const reopenedDb=new Database(f.ledgerPath);const reopened=new ResearchPhaseLedger(reopenedDb);
        try{
            assert.deepEqual(reopened.snapshot(),{phaseId:PHASE_4C4H_ID,allowance:128,admitted:1,historicallyReconciled:1,effectiveConsumed:2,remaining:126,failed:0,interrupted:0,unresolved:0,denied:0,budgetExhaustionReason:null});
            assert.deepEqual(reopened.reconcileAuthorizedHistoricalReadinessRequest(authorizedHistoricalReadiness),{reconciliationId:"4c4h-model-readiness-get-20261022-140452-140453",created:false,effectiveConsumed:2,remaining:126});
            assert.equal((reopenedDb.prepare("SELECT COUNT(*) AS n FROM research_phase_reconciliations").get() as any).n,1);
            const next=reopened.admit({attemptId:authorizedHistoricalReadiness.attemptId,operation:"other",sourceId:null,provider:"llama.cpp",model:"oddly-qwen3-4b"});
            reopened.finish(next,"failed","transport_failure");
            assert.equal(reopened.snapshot().effectiveConsumed,3);
        }finally{reopened.close();}
    }finally{f.db.close();fs.rmSync(f.root,{recursive:true,force:true});}
});

test("historical reconciliation rejects unauthorized or conflicting identity and cannot exceed the allowance",()=>{
    const f=fixture();
    try{
        bindAuthorizedHistoricalAttempt(f);
        assert.throws(()=>f.ledger.reconcileAuthorizedHistoricalReadinessRequest({...authorizedHistoricalReadiness,jobId:"other-job"}),/not_authorized/);
        assert.throws(()=>f.ledger.reconcileAuthorizedHistoricalReadinessRequest({...authorizedHistoricalReadiness,attemptId:"other-attempt"}),/not_authorized/);
        assert.equal(f.ledger.snapshot().effectiveConsumed,0);
        f.ledgerDb.prepare(`INSERT INTO research_phase_reconciliations(reconciliation_id,phase_id,attempt_id,job_id,stage_run_id,discovery_run_id,operation,provider,model,http_method,endpoint,event_window_start,event_window_end,event_time_interpretation,quantity,reason,status,provenance_json)
            VALUES('4c4h-model-readiness-get-20261022-140452-140453',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(PHASE_4C4H_ID,
            authorizedHistoricalReadiness.attemptId,authorizedHistoricalReadiness.jobId,authorizedHistoricalReadiness.stageRunId,
            authorizedHistoricalReadiness.discoveryRunId,"model_readiness","llama.cpp","oddly-qwen3-4b","GET","http://127.0.0.1:8080/v1/models","2026-10-22 14:04:52",
            "2026-10-22 14:04:53","recorded_naive_event_window_timezone_unspecified_no_exact_instant_asserted",1,"conflicting", "historical_reconciled","[]");
        assert.throws(()=>f.ledger.reconcileAuthorizedHistoricalReadinessRequest(authorizedHistoricalReadiness),/conflict/);
        assert.equal(f.ledger.snapshot().effectiveConsumed,1);
    }finally{f.close();}
});

test("concurrent duplicate historical reconciliation requests consume allowance once",async()=>{
    const f=fixture();const secondDb=new Database(f.ledgerPath);const second=new ResearchPhaseLedger(secondDb);
    try{
        bindAuthorizedHistoricalAttempt(f);
        const results=await Promise.all([f.ledger,second].map(ledger=>Promise.resolve().then(()=>ledger.reconcileAuthorizedHistoricalReadinessRequest(authorizedHistoricalReadiness))));
        assert.deepEqual(results.map(result=>result.created).sort(),[false,true]);
        assert.equal(f.ledger.snapshot().historicallyReconciled,1);
        assert.equal(f.ledger.snapshot().effectiveConsumed,1);
        assert.equal((f.ledgerDb.prepare("SELECT COUNT(*) AS n FROM research_phase_reconciliations").get() as any).n,1);
    }finally{second.close();f.close();}
});

test("failed historical reconciliation insert rolls back without partial allowance consumption",()=>{
    const f=fixture();
    try{
        bindAuthorizedHistoricalAttempt(f);
        f.ledgerDb.exec(`CREATE TRIGGER reject_test_historical_reconciliation BEFORE INSERT ON research_phase_reconciliations
            BEGIN SELECT RAISE(ABORT,'injected_reconciliation_failure'); END`);
        assert.throws(()=>f.ledger.reconcileAuthorizedHistoricalReadinessRequest(authorizedHistoricalReadiness),/reconciliation_failed/);
        assert.equal((f.ledgerDb.prepare("SELECT COUNT(*) AS n FROM research_phase_reconciliations").get() as any).n,0);
        assert.equal(f.ledger.snapshot().effectiveConsumed,0);
    }finally{f.close();}
});
