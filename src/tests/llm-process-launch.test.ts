import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { assertGgufQuantizationConsistent, inspectGguf } from "../providers/llm/gguf-fingerprint.js";
import { buildLlamaServerArguments, createDeploymentFingerprint, prepareLlmProcessLaunch, startPreparedLlmProcess, waitForLlmProcessExit, type LaunchDependencies, type LaunchedProcess } from "../providers/llm/process-launch.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import type { ListenerInspection } from "../providers/llm/server-listener.js";

function u32(value:number):Buffer { const b=Buffer.alloc(4);b.writeUInt32LE(value);return b; }
function u64(value:number):Buffer { const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(value));return b; }
function ggufString(value:string):Buffer { const b=Buffer.from(value,"utf8");return Buffer.concat([u64(b.length),b]); }

function makeGguf(options:{magic?:string;fileType?:number;filename?:string;tensors?:readonly (readonly [string,number])[]}={}) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"harness-gguf-fingerprint-"));
    const modelPath=path.join(root,options.filename??"Qwen3-4B-Q4_K_M.gguf");
    const metadata:[string,number,Buffer][]=[
        ["general.architecture",8,ggufString("qwen3")],
        ["general.name",8,ggufString("Qwen3 4B Instruct Awq")],
        ["general.size_label",8,ggufString("4B")],
        ["general.file_type",4,u32(options.fileType??15)],
        ["general.quantization_version",4,u32(2)],
        ["qwen3.context_length",4,u32(40960)],
    ];
    const tensors=options.tensors??[
        ["layer.q4",12],
        ["layer.q6",14],
    ] as const;
    const tensorRecords=tensors.map(([name,type])=>Buffer.concat([ggufString(name),u32(1),u64(32),u32(type),u64(0)]));
    const body=Buffer.concat([
        Buffer.from(options.magic??"GGUF","ascii"),u32(3),u64(tensors.length),u64(metadata.length),
        ...metadata.flatMap(([key,type,value])=>[ggufString(key),u32(type),value]),
        ...tensorRecords,
        Buffer.alloc(64),
    ]);
    fs.writeFileSync(modelPath,body);
    return {root,modelPath,close(){fs.rmSync(root,{recursive:true,force:true});}};
}

function dependencies(modelPath:string,listener:ListenerInspection={state:"free"},spawnCounter={count:0}):LaunchDependencies {
    return {
        exists:filePath=>filePath===modelPath||filePath==="C:\\test\\llama-server.exe",
        inspectListener:()=>listener,
        inspectModel:inspectGguf,
        hashFile:async filePath=>filePath===modelPath?(await inspectGguf(modelPath)).sha256:"a".repeat(64),
        spawnProcess:((..._args:unknown[])=>{spawnCounter.count++;const child=new EventEmitter() as EventEmitter & {pid:number;exitCode:number|null;kill:()=>boolean};child.pid=12345;child.exitCode=null;child.kill=()=>true;return child;}) as LaunchDependencies["spawnProcess"],
    };
}

function testConfig(modelPath:string) {
    return {...loadLlmRuntimeConfig(),executablePath:"C:\\test\\llama-server.exe",modelPath,host:"127.0.0.1",modelAlias:"oddly-qwen3-4b"};
}

test("offline GGUF inspector hashes bytes and reports metadata and actual tensor types",async()=>{
    const fixture=makeGguf();
    try {
        const value=await inspectGguf(fixture.modelPath);
        assert.equal(value.format,"GGUF");
        assert.equal(value.version,3);
        assert.equal(value.tensorCount,2);
        assert.deepEqual(value.tensorTypeIds,{"12":1,"14":1});
        assert.equal(value.metadata["general.architecture"],"qwen3");
        assert.equal(value.metadata["general.name"],"Qwen3 4B Instruct Awq");
        assert.equal(value.metadata["qwen3.context_length"],40960);
        assert.deepEqual(value.tensorTypes,{Q4_K:1,Q6_K:1});
        assert.deepEqual(value.unknownTensorTypes,{});
        assert.equal(value.filenameQuantization,"Q4_K_M");
        assert.equal(value.metadataFileTypeQuantization,"Q4_K_M");
        assert.equal(value.quantizationConsistent,true);
        assert.match(value.sha256,/^[a-f0-9]{64}$/u);
    } finally {fixture.close();}
});

test("GGML tensor IDs use explicit enum values and preserve removed or unknown IDs",async()=>{
    const fixture=makeGguf({tensors:[
        ["f32",0], ["q4k",12], ["q6k",14], ["iq2xxs",16],
        ["removed-q4-2",4], ["removed-q4-3",5], ["future",127],
    ]});
    try {
        const value=await inspectGguf(fixture.modelPath);
        assert.deepEqual(value.tensorTypeIds,{"0":1,"4":1,"5":1,"12":1,"14":1,"16":1,"127":1});
        assert.deepEqual(value.tensorTypes,{F32:1,Q4_K:1,Q6_K:1,IQ2_XXS:1});
        assert.deepEqual(value.unknownTensorTypes,{TYPE_4:1,TYPE_5:1,TYPE_127:1});
        // GGUF general.file_type is a separate enum (15 = Q4_K_M here).
        assert.equal(value.metadata["general.file_type"],15);
        assert.equal(value.metadataFileTypeQuantization,"Q4_K_M");
        assert.equal(value.quantizationConsistent,false);
        assert.throws(()=>assertGgufQuantizationConsistent(value),/llm_model_quantization_metadata_mismatch/u);
    } finally {fixture.close();}
});

test("malformed GGUF headers and truncated tensor directories fail closed",async()=>{
    const fixture=makeGguf({magic:"NOPE"});
    try { await assert.rejects(inspectGguf(fixture.modelPath),/gguf_invalid_magic/u); }
    finally { fixture.close(); }
    const truncated=fs.mkdtempSync(path.join(os.tmpdir(),"harness-gguf-truncated-"));
    const p=path.join(truncated,"bad.gguf");fs.writeFileSync(p,Buffer.from("GGUF"));
    try { await assert.rejects(inspectGguf(p),/gguf_truncated_or_invalid_header/u); }
    finally { fs.rmSync(truncated,{recursive:true,force:true}); }
});

test("filename and GGUF file-type claims disagree when actual quantization metadata differs",async()=>{
    const fixture=makeGguf({filename:"Qwen3-4B-Q5_K_M.gguf",fileType:15});
    try {
        const value=await inspectGguf(fixture.modelPath);
        assert.equal(value.filenameQuantization,"Q5_K_M");
        assert.equal(value.metadataFileTypeQuantization,"Q4_K_M");
        assert.equal(value.quantizationConsistent,false);
        assert.throws(()=>assertGgufQuantizationConsistent(value),/llm_model_quantization_metadata_mismatch/u);
        const prepared=await prepareLlmProcessLaunch(testConfig(fixture.modelPath),{dependencies:dependencies(fixture.modelPath)});
        assert.ok(prepared.blockingReasons.includes("model_quantization_metadata_inconsistent"));
        assert.equal(prepared.canStart,false);
    } finally {fixture.close();}
});

test("process launch preparation rejects missing files and an explicitly mismatched fingerprint",async()=>{
    const fixture=makeGguf();
    try {
        const deps=dependencies(fixture.modelPath);
        await assert.rejects(prepareLlmProcessLaunch(testConfig(fixture.modelPath),{dependencies:{...deps,exists:filePath=>filePath==="C:\\test\\llama-server.exe"}}),/llm_model_missing/u);
        await assert.rejects(prepareLlmProcessLaunch(testConfig(fixture.modelPath),{dependencies:{...deps,exists:()=>false}}),/llama_server_missing/u);
        const prepared=await prepareLlmProcessLaunch(testConfig(fixture.modelPath),{dependencies:deps});
        await assert.rejects(prepareLlmProcessLaunch(testConfig(fixture.modelPath),{dependencies:deps,expectedModelSha256:"0".repeat(64)}),/llm_model_fingerprint_mismatch/u);
        const matched=await prepareLlmProcessLaunch(testConfig(fixture.modelPath),{dependencies:deps,expectedModelSha256:(await inspectGguf(fixture.modelPath)).sha256});
        assert.equal(matched.model.sha256,(await inspectGguf(fixture.modelPath)).sha256);
        assert.equal(prepared.canStart,true);
    } finally {fixture.close();}
});

test("dry-run preparation reports occupied listener and exact args without spawning or HTTP",async()=>{
    const fixture=makeGguf();
    const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{throw new Error("HTTP forbidden in process startup tests");};
    try {
        const counter={count:0};
        const owner:ListenerInspection={state:"occupied",pid:13852,executablePath:"C:\\test\\llama-server.exe",commandLine:"existing"};
        const deps=dependencies(fixture.modelPath,owner,counter);
        const prepared=await prepareLlmProcessLaunch(testConfig(fixture.modelPath),{dependencies:deps});
        const manifest=createDeploymentFingerprint(prepared,"2026-10-24T00:00:00.000Z");
        assert.equal(prepared.canStart,false);
        assert.ok(prepared.blockingReasons.includes("listener_occupied_by_pid_13852"));
        if(prepared.listener.state==="occupied")assert.equal(prepared.listener.pid,13852);
        assert.deepEqual(prepared.args.slice(0,6),["--model",fixture.modelPath,"--alias","oddly-qwen3-4b","--host","127.0.0.1"]);
        assert.equal(counter.count,0);
        assert.equal(manifest.fingerprintStatus,"LOCAL_FINGERPRINT_VERIFIED");
        assert.equal(manifest.launchStatus,"BLOCKED_LISTENER_OCCUPIED");
        assert.equal(manifest.upstreamProvenanceStatus,"UPSTREAM_PROVENANCE_UNVERIFIED");
        assert.equal(manifest.publisherArtifactMatchStatus,"NOT_ASSESSED_BY_GENERIC_FINGERPRINT");
        assert.equal(manifest.runtimeModelLoadedStatus,"RUNTIME_MODEL_LOADED_NOT_VERIFIED");
        assert.equal(manifest.operatorDeploymentApprovalStatus,"OPERATOR_DEPLOYMENT_NOT_APPROVED");
        assert.equal(manifest.explicitlyApproved,false);
        await assert.rejects(startPreparedLlmProcess(testConfig(fixture.modelPath),prepared,deps),/listener_occupied_by_pid_13852/u);
        assert.equal(counter.count,0);
        assert.equal(globalThis.fetch===originalFetch,false);
    } finally {globalThis.fetch=originalFetch;fixture.close();}
});

test("start-only launches once through the mocked process boundary and never checks API readiness",async()=>{
    const fixture=makeGguf();
    const originalFetch=globalThis.fetch;let fetchCalls=0;
    globalThis.fetch=async()=>{fetchCalls++;throw new Error("HTTP forbidden");};
    try {
        const counter={count:0};
        const deps=dependencies(fixture.modelPath,{state:"free"},counter);
        const config=testConfig(fixture.modelPath);
        const prepared=await prepareLlmProcessLaunch(config,{dependencies:deps});
        const child=await startPreparedLlmProcess(config,prepared,deps);
        assert.equal(child.pid,12345);
        assert.equal(counter.count,1);
        assert.equal(fetchCalls,0);
        assert.equal(prepared.alias,config.modelAlias);
        assert.equal(prepared.port,config.port);
        assert.equal(buildLlamaServerArguments(config).includes("--n-gpu-layers"),true);
        await assert.rejects(startPreparedLlmProcess({...config,modelAlias:"other"},prepared,deps),/configuration_mismatch/u);
    } finally {globalThis.fetch=originalFetch;fixture.close();}
});

test("listener race denies duplicate spawn and non-loopback binds fail closed",async()=>{
    const fixture=makeGguf();
    try {
        const counter={count:0};
        const config=testConfig(fixture.modelPath);
        const deps=dependencies(fixture.modelPath,{state:"free"},counter);
        const prepared=await prepareLlmProcessLaunch(config,{dependencies:deps});
        const raced={...deps,inspectListener:()=>({state:"occupied",pid:9,executablePath:null,commandLine:null} as ListenerInspection)};
        await assert.rejects(startPreparedLlmProcess(config,prepared,raced),/no_spawn/u);
        assert.equal(counter.count,0);
        assert.throws(()=>buildLlamaServerArguments({...config,host:"0.0.0.0"}),/loopback/u);
    } finally {fixture.close();}
});

test("process-only shutdown signal terminates its child once and never restarts it",async()=>{
    const child=new EventEmitter() as EventEmitter & {pid:number;exitCode:number|null;kill:()=>boolean};
    child.pid=321;child.exitCode=null;let kills=0;child.kill=()=>{kills++;return true;};
    const signals=new EventEmitter();
    const waiting=waitForLlmProcessExit(child as unknown as LaunchedProcess,signals as never);
    signals.emit("SIGINT");signals.emit("SIGINT");
    assert.equal(kills,1);
    child.exitCode=0;child.emit("exit",0,null);
    await waiting;
    assert.equal(kills,1);
    assert.equal(signals.listenerCount("SIGINT"),0);
    assert.equal(signals.listenerCount("SIGTERM"),0);
});
