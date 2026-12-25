import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PHASE_4C4H_AUTHORIZED_BINDING, AUTHORIZED_ISOLATED_DATABASE, AUTHORIZED_ISOLATED_ARTIFACT_ROOT, parseAuthorizedPhaseArguments, assertAuthorizedPhaseBinding, equivalentAbsolutePaths, assertAuthorizedResearchCheckpoint, withResearchInvocationLock, recoverStaleResearchInvocationLock } from "../core/phase-4c4h-bound-execution.js";
import { runPhaseBoundReadiness } from "../core/phase-4c4h-readiness.js";
import { phaseBoundResearchConfig, runAuthorizedPhaseResearch } from "../core/phase-4c4h-research-runner.js";
import { loadDiscoveryConfig } from "../core/research-discovery-config.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { main as readinessMain } from "../cli/phase-4c4h-readiness.js";
import { main as researchMain } from "../cli/phase-4c4h-research.js";

const binding={...PHASE_4C4H_AUTHORIZED_BINDING,databasePath:AUTHORIZED_ISOLATED_DATABASE,artifactRoot:AUTHORIZED_ISOLATED_ARTIFACT_ROOT,
    ledgerPath:path.resolve("data/phase-ledgers/phase-4c4h.sqlite")};

function checkpointDb(overrides:Record<string,unknown>={}) {
    const expectedSeeds=[
        {id:PHASE_4C4H_AUTHORIZED_BINDING.keyenceSeedId,job_id:binding.jobId,research_stage_run_id:binding.stageRunId,url:"https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp",permission_status:"allowed"},
        {id:PHASE_4C4H_AUTHORIZED_BINDING.densoSeedId,job_id:binding.jobId,research_stage_run_id:binding.stageRunId,url:"https://www.qrcode.com/en/about/error_correction.html",permission_status:"allowed"},
    ].sort((a,b)=>a.id.localeCompare(b.id));
    const fake={close(){},prepare(sql:string){return {
        get(..._args:unknown[]){
            if(sql.includes("FROM jobs"))return overrides.job??{status:"running",current_stage:"research",topic:PHASE_4C4H_AUTHORIZED_BINDING.topic};
            if(sql.includes("FROM approvals"))return overrides.approval??{job_id:binding.jobId,stage_run_id:PHASE_4C4H_AUTHORIZED_BINDING.approvalStageRunId,stage:"topic_approval",status:"approved"};
            if(sql.includes("stage='topic_approval'"))return overrides.approvalStage??{id:PHASE_4C4H_AUTHORIZED_BINDING.approvalStageRunId};
            if(sql.includes("stage='topic_evaluation'"))return overrides.evaluation??{output_json:JSON.stringify({evaluation:{topic:PHASE_4C4H_AUTHORIZED_BINDING.topic,approved:true}})};
            if(sql.includes("research_discovery_runs"))return overrides.activeDiscovery;
            return undefined;
        },
        all(..._args:unknown[]){
            if(sql.includes("FROM stage_runs")&&sql.includes("SELECT id,attempt"))return overrides.stageRows??[{id:binding.stageRunId,attempt:1,output_json:null}];
            if(sql.includes("FROM stage_runs"))return overrides.activeStages??[{id:binding.stageRunId}];
            if(sql.includes("research_reviewed_source_seeds"))return overrides.seeds??expectedSeeds;
            return [];
        },
    };}};
    return fake as any;
}

function args(confirmation:string){return ["--phase-id",binding.phaseId,"--attempt-id",binding.attemptId,"--job-id",binding.jobId,"--stage-run-id",binding.stageRunId,
    "--database-path",binding.databasePath,"--artifact-root",binding.artifactRoot,"--ledger-path",binding.ledgerPath,confirmation];}

test("authorized binding parser requires exact phase, attempt, job, stage and isolated paths",()=>{
    const parsed=parseAuthorizedPhaseArguments(args("--confirm").slice(0,-1));
    assert.deepEqual(parsed,{phaseId:binding.phaseId,attemptId:binding.attemptId,jobId:binding.jobId,stageRunId:binding.stageRunId,
        databasePath:binding.databasePath,artifactRoot:binding.artifactRoot,ledgerPath:binding.ledgerPath});
    assert.throws(()=>parseAuthorizedPhaseArguments(["--phase-id","4C.4H"]),/incomplete/);
    assert.throws(()=>parseAuthorizedPhaseArguments(args("--confirm").slice(0,-2).concat(["--job-id","other","--database-path",binding.databasePath,"--artifact-root",binding.artifactRoot,"--ledger-path",binding.ledgerPath])),/arguments_invalid/);
    assert.throws(()=>parseAuthorizedPhaseArguments(args("--confirm").slice(0,-2)),/arguments_invalid/);
    for(const [index,replacement] of [[1,"other-phase"],[3,"other-attempt"],[5,"other-job"],[7,"other-stage"]] as const){
        const invalid=args("--confirm").slice(0,-1);invalid[index]=replacement;assert.throws(()=>parseAuthorizedPhaseArguments(invalid),/binding_mismatch/);
    }
});

test("all three filesystem bindings use explicit platform-aware absolute-path comparison",()=>{
    assert.doesNotThrow(()=>assertAuthorizedPhaseBinding(binding));
    const winRoot=String.raw`D:\OddlyTechnical\harness\data\phase-runs\phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df\artifacts`;
    assert.equal(equivalentAbsolutePaths(winRoot,winRoot,"win32"),true);
    assert.equal(equivalentAbsolutePaths(winRoot.replaceAll("\\","/"),winRoot,"win32"),true);
    assert.equal(equivalentAbsolutePaths(winRoot.toUpperCase(),winRoot,"win32"),true);
    assert.equal(equivalentAbsolutePaths(`${winRoot}\\`,winRoot,"win32"),true);
    assert.equal(equivalentAbsolutePaths(String.raw`D:\OddlyTechnical\harness\data\phase-runs\phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df\folder\..\artifacts`,winRoot,"win32"),true);
    assert.equal(equivalentAbsolutePaths(String.raw`D:\OddlyTechnical\harness\data\phase-runs\phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df\artifacts-other`,winRoot,"win32"),false);
    assert.equal(equivalentAbsolutePaths(String.raw`D:\elsewhere\artifacts`,winRoot,"win32"),false);
    assert.equal(equivalentAbsolutePaths(String.raw`D:\OddlyTechnical\harness\data\phase-runs\other\..\artifacts`,winRoot,"win32"),false);
    assert.equal(equivalentAbsolutePaths(String.raw`D:relative\artifacts`,winRoot,"win32"),false);
    assert.equal(equivalentAbsolutePaths(String.raw`\OddlyTechnical\harness\data\artifacts`,winRoot,"win32"),false);
    assert.equal(equivalentAbsolutePaths("relative\\artifacts",winRoot,"win32"),false);
    assert.equal(equivalentAbsolutePaths("/var/data/Artifacts","/var/data/artifacts","posix"),false);
    assert.equal(equivalentAbsolutePaths("/var/data/./artifacts/","/var/data/artifacts","posix"),true);
    assert.equal(equivalentAbsolutePaths("/var/data/../production","/var/data/artifacts","posix"),false);
    assert.equal(equivalentAbsolutePaths("\0/var/data/artifacts","/var/data/artifacts","posix"),false);

    if(process.platform==="win32"){
        const windowsVariant=(value:string)=>value.replaceAll("\\","/").toUpperCase()+"/";
        const variant={...binding,databasePath:windowsVariant(binding.databasePath),artifactRoot:windowsVariant(binding.artifactRoot),ledgerPath:windowsVariant(binding.ledgerPath)};
        assert.doesNotThrow(()=>assertAuthorizedPhaseBinding(variant));
        const forwarded=args("--confirm");forwarded[9]=variant.databasePath;forwarded[11]=variant.artifactRoot;forwarded[13]=variant.ledgerPath;
        const parsedVariant=parseAuthorizedPhaseArguments(forwarded.slice(0,-1));
        assert.equal(parsedVariant.databasePath,variant.databasePath);assert.equal(parsedVariant.artifactRoot,variant.artifactRoot);assert.equal(parsedVariant.ledgerPath,variant.ledgerPath);
        for(const badRoot of ["",String.raw`D:relative\artifacts`,binding.artifactRoot+"-other",path.win32.resolve(binding.artifactRoot,"..","other")])
            assert.throws(()=>assertAuthorizedPhaseBinding({...binding,artifactRoot:badRoot}));
    }
    assert.throws(()=>assertAuthorizedPhaseBinding({...binding,databasePath:path.resolve("data","harness.db")}));
    assert.throws(()=>assertAuthorizedPhaseBinding({...binding,ledgerPath:path.resolve("data","phase-ledgers","other.sqlite")}));
    assert.throws(()=>assertAuthorizedPhaseBinding({...binding,artifactRoot:path.resolve("data","artifacts")}));
});

test("junction or symlink resolution remains distinct from the authorized lexical path",()=>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"phase-path-identity-"));
    const target=path.join(temp,"real-root");const link=path.join(temp,"authorized-looking-link");
    fs.mkdirSync(target);
    try{
        fs.symlinkSync(target,link,process.platform==="win32"?"junction":"dir");
        assert.equal(equivalentAbsolutePaths(fs.realpathSync(target),target),true);
        assert.equal(equivalentAbsolutePaths(fs.realpathSync(link),link),false);
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
});

test("readiness and research CLI argument mapping reject a bad root before their service boundary",async()=>{
    const readinessErrors:string[]=[];const researchErrors:string[]=[];
    const readinessArgs=args("--confirm-live-provider-requests");readinessArgs[11]=binding.artifactRoot+"-other";
    const researchArgs=args("--confirm-live-research");researchArgs[11]=binding.artifactRoot+"-other";
    assert.equal(await readinessMain(readinessArgs,()=>{},message=>readinessErrors.push(message)),1);
    assert.equal(await researchMain(researchArgs,()=>{},message=>researchErrors.push(message)),1);
    assert.match(readinessErrors[0]!,/binding_mismatch:artifactRoot/);
    assert.match(researchErrors[0]!,/binding_mismatch:artifactRoot/);

    const validCliArgs=args("--confirm-live-provider-requests").slice(0,-1);
    const parsed=parseAuthorizedPhaseArguments(validCliArgs);
    assert.equal(parsed.artifactRoot,binding.artifactRoot);
});

test("missing, empty, relative and drive-relative artifact roots fail before service use",()=>{
    const complete=args("--confirm-live-provider-requests").slice(0,-1);
    assert.throws(()=>parseAuthorizedPhaseArguments(complete.slice(0,10).concat(complete.slice(12))),/incomplete/);
    const empty=[...complete];empty[11]="";
    assert.throws(()=>parseAuthorizedPhaseArguments(empty),/arguments_invalid/);
    for(const invalid of ["relative/artifacts",String.raw`D:phase-runs\artifacts`]){
        const candidate=[...complete];candidate[11]=invalid;
        assert.throws(()=>parseAuthorizedPhaseArguments(candidate));
    }
});

test("research checkpoint verifies existing approval, completed evaluation, one active stage and exact seeds",()=>{
    assert.doesNotThrow(()=>assertAuthorizedResearchCheckpoint(checkpointDb(),binding));
    assert.throws(()=>assertAuthorizedResearchCheckpoint(checkpointDb({approval:{job_id:binding.jobId,stage_run_id:"wrong",stage:"topic_approval",status:"approved"}}),binding),/approval_binding/);
    assert.throws(()=>assertAuthorizedResearchCheckpoint(checkpointDb({evaluation:{output_json:JSON.stringify({evaluation:{topic:"wrong",approved:true}})}}),binding),/evaluation_lineage/);
    assert.throws(()=>assertAuthorizedResearchCheckpoint(checkpointDb({seeds:[]}),binding),/seed_binding/);
    assert.throws(()=>assertAuthorizedResearchCheckpoint(checkpointDb({activeDiscovery:{id:"active"}}),binding),/already_active/);
    assert.throws(()=>assertAuthorizedResearchCheckpoint(checkpointDb({job:{status:"running",current_stage:"script_generation",topic:binding.topic}}),binding),/job_checkpoint/);
});

test("readiness-only requires matching listener before calls and reports inference untested",async()=>{
    const cfg=loadLlmRuntimeConfig();const state=checkpointDb();let providerCalls=0,listenerCalls=0,budgetCalls=0;
    const result=await runPhaseBoundReadiness(binding,{
        validateStorage:()=>{},
        openReadOnly:()=>state,
        inspect:port=>{listenerCalls++;assert.equal(port,cfg.port);return {state:"occupied",pid:42,executablePath:cfg.executablePath,
            commandLine:["--model",cfg.modelPath,"--alias",cfg.modelAlias,"--host",cfg.host,"--port",String(cfg.port),"--ctx-size",String(cfg.contextTokens),"--batch-size",String(cfg.batchSize),"--parallel",String(cfg.parallelSlots),"--device",cfg.deviceId,"--n-gpu-layers",String(cfg.gpuLayers)].join(" ")};},
        withBudget:async(_binding,action)=>{budgetCalls++;return await action({snapshot:()=>({effectiveConsumed:3,remaining:125})} as any);},
        check:async()=>{providerCalls++;return {healthVerified:true,expectedModel:"oddly-qwen3-4b",loadedModels:["oddly-qwen3-4b"],inferenceTested:false};},
    });
    assert.equal(listenerCalls,1);assert.equal(budgetCalls,1);assert.equal(providerCalls,1);assert.equal(result.readiness.inferenceTested,false);
    for(const listener of [{state:"unknown",detail:"unknown"} as const,{state:"free"} as const,
        {state:"occupied",pid:5,executablePath:"C:\\wrong\\server.exe",commandLine:"server"} as const]){
        await assert.rejects(runPhaseBoundReadiness(binding,{validateStorage:()=>{},openReadOnly:()=>state,inspect:()=>listener,check:async()=>{providerCalls++;throw Error("not reached");}}),/listener_not_verified/);
    }
    assert.equal(providerCalls,1);
});

test("runner fixes one round and three fetch candidates, injects the current ledger and DENSO guard once",async()=>{
    const config=phaseBoundResearchConfig();assert.equal(config.max_rounds,1);assert.equal(config.max_sources_per_round,3);assert.equal(config.max_llm_calls,64);
    assert.equal(loadDiscoveryConfig().max_llm_calls,64);
    let stageCalls=0,lockCalls=0,budgetCalls=0;let captured:any;
    const fakeDb={close(){},prepare:(sql:string)=>checkpointDb().prepare(sql)} as any;
    const result=await runAuthorizedPhaseResearch(binding,{
        validateStorage:()=>{},
        openReadOnly:()=>checkpointDb(),openWritable:()=>fakeDb,
        lock:async(_root,action)=>{lockCalls++;return await action({pid:1,startedAt:"2026-01-01T00:00:00.000Z"});},
        withBudget:async(_binding,action)=>{budgetCalls++;return await action({} as any);},
        runStage:async(db,jobId,deps)=>{stageCalls++;captured={db,jobId,deps};return {status:"blocked",stopReason:"fixture",blockers:[],researchRunId:"mock",verificationRunId:null} as any;},
    });
    assert.equal(result.status,"blocked");assert.equal(stageCalls,1);assert.equal(lockCalls,1);assert.equal(budgetCalls,1);
    assert.equal(captured.jobId,binding.jobId);assert.equal(captured.deps.config.max_rounds,1);assert.equal(captured.deps.config.max_sources_per_round,3);
    assert.equal(captured.deps.phaseLlm.attemptId,binding.attemptId);assert.equal(captured.deps.phaseLlm.artifactRoot,binding.artifactRoot);
    assert.equal(captured.deps.densoHostRequestGuard.enabled,true);
});

test("runner fails closed if configured fetch cap cannot meet the authorized three-candidate ceiling",()=>{
    assert.throws(()=>phaseBoundResearchConfig(()=>({...loadDiscoveryConfig(),max_sources_per_round:2})),/below_authorized_limit/);
});

test("cross-process invocation lock rejects a concurrent second entry and releases on completion",async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"phase-run-lock-"));let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
    const first=withResearchInvocationLock(root,async()=>hold);await new Promise(resolve=>setImmediate(resolve));
    await assert.rejects(withResearchInvocationLock(root,async()=>{}),/lock_exists/);release();await first;
    assert.equal(fs.existsSync(path.join(root,".phase-4c4h-research-invocation.lock")),false);fs.rmSync(root,{recursive:true,force:true});
});

test("stale research lock recovery archives only an old lock whose owner is confirmed dead",()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"phase-stale-lock-"));
    const lock=path.join(root,".phase-4c4h-research-invocation.lock");
    const now=Date.now(),startedAt=new Date(now-2*60*60*1000).toISOString();
    fs.writeFileSync(lock,JSON.stringify({pid:54321,startedAt}));
    fs.utimesSync(lock,new Date(now-2*60*60*1000),new Date(now-2*60*60*1000));
    assert.throws(()=>recoverStaleResearchInvocationLock(root,{now,pidIsAlive:()=>true}),/owner_alive/u);
    assert.equal(fs.existsSync(lock),true);
    const recovered=recoverStaleResearchInvocationLock(root,{now,pidIsAlive:()=>false});
    assert.equal(recovered?.pid,54321);assert.equal(recovered?.startedAt,startedAt);
    assert.equal(fs.existsSync(lock),false);assert.equal(fs.readFileSync(recovered!.archivedPath,"utf8"),JSON.stringify({pid:54321,startedAt}));
    fs.writeFileSync(lock,"not-json");
    assert.throws(()=>recoverStaleResearchInvocationLock(root,{now,pidIsAlive:()=>false}),/malformed/u);
    fs.rmSync(root,{recursive:true,force:true});
});

test("CLI help is side-effect free and live commands require explicit confirmation",async()=>{
    const output:string[]=[],errors:string[]=[];
    assert.equal(await readinessMain(["--help"],s=>output.push(s),s=>errors.push(s)),0);
    assert.match(output[0]!,/no spawn/i);
    assert.equal(await readinessMain([],s=>output.push(s),s=>errors.push(s)),2);
    assert.equal(await researchMain([],s=>output.push(s),s=>errors.push(s)),2);
    assert.equal(errors.length,2);
});
