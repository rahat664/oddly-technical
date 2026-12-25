import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";
import { startPipeline } from "../db/stages.js";
import { ResearchPhaseLedger } from "../core/research-phase-ledger.js";
import { researchBudget, withPhaseLlmAttemptLedger } from "../core/research-budget.js";
import { checkLlmHealth, getLlmModelInfo } from "../providers/llm/client.js";
import { parsePhaseLauncherBinding, withPhaseLauncherBudget, type PhaseLauncherBinding } from "../providers/llm/launcher-context.js";
import { classifyConfiguredListener, spawnLlmServerOnlyWhenPortFree, type ListenerInspection } from "../providers/llm/server-listener.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";

function fixture() {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"harness-llm-launcher-"));
    const databasePath=path.join(root,"harness.sqlite"),artifactRoot=path.join(root,"artifacts"),ledgerPath=path.join(root,"phase-ledger.sqlite");
    fs.mkdirSync(artifactRoot);
    const db=new Database(databasePath);initializeSchema(db);
    const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"QR damage"});startPipeline(db,job.id);
    const ledgerDb=new Database(ledgerPath),ledger=new ResearchPhaseLedger(ledgerDb),attemptId="launcher-attempt";
    ledger.registerAttempt({attemptId,jobId:job.id,database:db,databasePath,artifactRoot});
    const binding:PhaseLauncherBinding={phaseId:"4C.4H",attemptId,jobId:job.id,databasePath,artifactRoot,ledgerPath:path.resolve("data/phase-ledgers/phase-4c4h.sqlite")};
    return {root,databasePath,artifactRoot,ledgerPath,db,ledgerDb,ledger,binding,close(){ledger.close();db.close();fs.rmSync(root,{recursive:true,force:true});}};
}

test("launcher phase binding is all-or-nothing and cannot select another ledger",()=>{
    assert.equal(parsePhaseLauncherBinding([]),null);
    assert.throws(()=>parsePhaseLauncherBinding(["--phase-id","4C.4H"]),/incomplete/);
    assert.throws(()=>parsePhaseLauncherBinding(["--phase-id=4C.4H","--attempt-id=x","--job-id=x","--database-path=C:\\temp\\db","--artifact-root=C:\\temp\\art","--ledger-path=C:\\temp\\ledger"]),/ledger_path_mismatch/);
});

test("ordinary launcher provider checks do not automatically consume the phase ledger",async()=>{
    const f=fixture(),originalFetch=globalThis.fetch;let calls=0;
    globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({data:[{id:"oddly-qwen3-4b"}]}),{headers:{"content-type":"application/json"}});};
    try {
        const info=await getLlmModelInfo();
        assert.equal(info.expectedModelLoaded,true);
        assert.equal(calls,1);
        assert.equal(f.ledger.snapshot().effectiveConsumed,0);
    } finally {globalThis.fetch=originalFetch;f.close();}
});

test("explicitly phase-bound launcher readiness, health and smoke inference each receive one admission",async()=>{
    const f=fixture(),originalFetch=globalThis.fetch;const requests:string[]=[];
    globalThis.fetch=async(input)=>{
        const url=String(input);requests.push(url);
        if(url.endsWith("/v1/models"))return new Response(JSON.stringify({data:[{id:"oddly-qwen3-4b"}]}),{headers:{"content-type":"application/json"}});
        if(url.endsWith("/health"))return new Response("ok");
        if(url.endsWith("/v1/chat/completions"))return new Response(JSON.stringify({choices:[{message:{content:"{\"ok\":true}"}}]}),{headers:{"content-type":"application/json"}});
        assert.fail(`unexpected mocked provider request: ${url}`);
    };
    try {
        await researchBudget.run({llm:0,network:0,maxLlm:64,maxNetwork:0,llmAttemptsByOperation:{}},()=>
            withPhaseLlmAttemptLedger(f.ledger,f.binding.attemptId,async()=>{
                await getLlmModelInfo();
                const health=await checkLlmHealth({structuredOutputTest:true});
                assert.equal(health.healthy,true);
                assert.equal(health.structuredOutputPassed,true);
            }));
        assert.deepEqual(requests.map(url=>new URL(url).pathname),["/v1/models","/health","/v1/models","/v1/chat/completions"]);
        assert.equal(f.ledger.snapshot().effectiveConsumed,4);
        assert.deepEqual(f.ledgerDb.prepare("SELECT operation,status FROM research_phase_llm_calls ORDER BY rowid").all(),[
            {operation:"model_readiness",status:"succeeded"},
            {operation:"provider_health",status:"succeeded"},
            {operation:"model_readiness",status:"succeeded"},
            {operation:"llm_inference",status:"succeeded"},
        ]);
    } finally {globalThis.fetch=originalFetch;f.close();}
});

test("phase binding mismatch fails closed before provider transport",async()=>{
    const f=fixture(),originalFetch=globalThis.fetch;let transports=0;
    globalThis.fetch=async()=>{transports++;throw new Error("must not transport");};
    try {
        await assert.rejects(withPhaseLauncherBudget({...f.binding,jobId:"another-job"},async()=>getLlmModelInfo()),/phase_llm_isolated_binding_invalid/);
        assert.equal(transports,0);
        assert.equal(f.ledger.snapshot().effectiveConsumed,0);
    } finally {globalThis.fetch=originalFetch;f.close();}
});

test("occupied listener identity is conservative and never implies model readiness",()=>{
    const config=loadLlmRuntimeConfig();
    const args=["--model",config.modelPath,"--alias",config.modelAlias,"--host",config.host,"--port",String(config.port),"--ctx-size",String(config.contextTokens),"--batch-size",String(config.batchSize),"--parallel",String(config.parallelSlots),"--device",config.deviceId,"--n-gpu-layers",String(config.gpuLayers)];
    const commandLine=args.map((value,index)=>index%2===0?value:`"${value}"`).join(" ");
    const owner:ListenerInspection={state:"occupied",pid:42,executablePath:config.executablePath,commandLine};
    assert.equal(classifyConfiguredListener(owner,config),"matching");
    assert.equal(classifyConfiguredListener({...owner,executablePath:"C:\\Other\\server.exe"},config),"incompatible");
    assert.equal(classifyConfiguredListener({...owner,commandLine:null},config),"uncertain");
    assert.equal(classifyConfiguredListener({state:"free"},config),"free");
});

test("launcher rechecks the port through injected inspection and never spawns over an occupied listener",()=>{
    const config=loadLlmRuntimeConfig();let inspections=0,spawns=0;
    const occupied:ListenerInspection={state:"occupied",pid:42,executablePath:"C:\\Other\\server.exe",commandLine:"server --port 8080"};
    assert.throws(()=>spawnLlmServerOnlyWhenPortFree(config,port=>{inspections++;assert.equal(port,config.port);return occupied;},()=>{spawns++;return {}; }),/no_spawn/);
    assert.equal(inspections,1);
    assert.equal(spawns,0);
    assert.equal(spawnLlmServerOnlyWhenPortFree(config,()=>({state:"free"}),()=>{spawns++;return "mock-child";}),"mock-child");
    assert.equal(spawns,1);
});
