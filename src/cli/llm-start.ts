import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { getLlmBaseUrl, loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { checkLlmHealth, getLlmModelInfo } from "../providers/llm/client.js";
import { parsePhaseLauncherBinding, withPhaseLauncherBudget } from "../providers/llm/launcher-context.js";
import { classifyConfiguredListener, inspectWindowsListener, spawnLlmServerOnlyWhenPortFree } from "../providers/llm/server-listener.js";
import { createDeploymentFingerprint, prepareLlmProcessLaunch, startPreparedLlmProcess, waitForLlmProcessExit } from "../providers/llm/process-launch.js";
import { assertGgufQuantizationConsistent, inspectGgufMetadata } from "../providers/llm/gguf-fingerprint.js";

function sleep(ms:number):Promise<void> { return new Promise(resolve=>setTimeout(resolve,ms)); }

async function verifyModelReady():Promise<void> {
    const config=loadLlmRuntimeConfig();
    const info=await getLlmModelInfo();
    if(!info.expectedModelLoaded)throw new Error(`Expected LLM model is not loaded: ${config.modelAlias}. Loaded: ${info.loadedModels.join(", ")||"none"}`);
}

async function runStartup():Promise<void> {
    const config=loadLlmRuntimeConfig();
    if(!fs.existsSync(config.executablePath))throw new Error(`llama.cpp server missing: ${config.executablePath}`);
    if(!fs.existsSync(config.modelPath))throw new Error(`LLM model missing: ${config.modelPath}`);
    assertGgufQuantizationConsistent(inspectGgufMetadata(config.modelPath));
    const baseUrl=getLlmBaseUrl(config);
    console.log("Oddly Technical Local LLM");
    console.log(`Server: ${config.executablePath}`);
    console.log(`Model: ${config.modelPath}`);
    console.log(`Alias: ${config.modelAlias}`);
    console.log(`Endpoint: ${baseUrl}`);
    console.log(`Expected device: ${config.deviceId} (${config.deviceName})`);

    const listener=inspectWindowsListener(config.port);
    const identity=classifyConfiguredListener(listener,config);
    if(identity==="uncertain")throw new Error(`LLM endpoint port ${config.port} is occupied, but its process identity cannot be verified; refusing to launch a competing server.`);
    if(identity==="incompatible")throw new Error(`LLM endpoint port ${config.port} is occupied by a different process; refusing to terminate it or launch another server.`);
    if(identity==="matching") {
        console.log("Configured llama.cpp process is listening; checking model readiness separately.");
        await verifyModelReady();
        const health=await checkLlmHealth({structuredOutputTest:true});
        if(!health.healthy)throw new Error(health.detail);
        console.log("Structured output smoke test: PASS");
        return;
    }
    if(listener.state!=="free")throw new Error(`Unable to confirm that configured LLM port ${config.port} is free; refusing to launch.`);

    console.log("Checking SYCL devices...");
    const deviceCheck=spawnSync(config.executablePath,["--list-devices"],{
        encoding:"utf8",windowsHide:true,env:{...process.env,ZES_ENABLE_SYSMAN:config.zesEnableSysman},
    });
    if(deviceCheck.error)throw deviceCheck.error;
    if(deviceCheck.status!==0)throw new Error(["Unable to enumerate llama.cpp devices.",deviceCheck.stderr,deviceCheck.stdout].filter(Boolean).join("\n"));
    const deviceOutput=[deviceCheck.stdout,deviceCheck.stderr].join("\n");
    if(!deviceOutput.includes(config.deviceId))throw new Error(`Expected SYCL device not found: ${config.deviceId}`);
    if(!deviceOutput.includes(config.deviceName))throw new Error(`Expected Intel Arc device not found: ${config.deviceName}`);
    console.log(`SYCL device verified: ${config.deviceId}`);

    const args=["--model",config.modelPath,"--alias",config.modelAlias,"--host",config.host,"--port",String(config.port),
        "--cors-origins","localhost","--no-cors-credentials","--no-webui","--ctx-size",String(config.contextTokens),
        "--batch-size",String(config.batchSize),"--parallel",String(config.parallelSlots),"--device",config.deviceId,
        "--n-gpu-layers",String(config.gpuLayers)];
    console.log("Starting llama.cpp...");
    const child=spawnLlmServerOnlyWhenPortFree(config,inspectWindowsListener,()=>spawn(config.executablePath,args,{
        stdio:"inherit",windowsHide:false,env:{...process.env,ZES_ENABLE_SYSMAN:config.zesEnableSysman},
    }));
    let shuttingDown=false;
    const stopChild=():void=>{if(shuttingDown)return;shuttingDown=true;if(child.exitCode===null)child.kill();};
    process.once("SIGINT",stopChild);
    process.once("SIGTERM",stopChild);
    try {
        const startedAt=Date.now();
        let ready=false;
        while(Date.now()-startedAt<120_000) {
            if(child.exitCode!==null)throw new Error(`llama.cpp exited before becoming ready. Exit code: ${child.exitCode}`);
            try { await verifyModelReady(); ready=true; break; }
            catch(error) {
                if(error instanceof Error && /^(research_llm_budget_exhausted|phase_4c4h_llm_budget_exhausted|phase_llm_)/u.test(error.message))throw error;
            }
            await sleep(1000);
        }
        if(!ready)throw new Error("LLM server startup timed out after 120 seconds");
        console.log("Running structured-output smoke test...");
        const health=await checkLlmHealth({structuredOutputTest:true});
        if(!health.healthy)throw new Error(`LLM smoke test failed: ${health.detail}`);
        console.log("Structured output smoke test: PASS");
        console.log("LLM READY");
        console.log(`Model: ${config.modelAlias}`);
        console.log(`Device: ${config.deviceId}`);
        console.log(`Endpoint: ${baseUrl}`);
    } catch(error) {
        stopChild();
        throw error;
    }
    await new Promise<void>((resolve,reject)=>{
        child.once("error",reject);
        child.once("exit",code=>{
            if(shuttingDown||code===0){resolve();return;}
            reject(new Error(`llama.cpp exited with code ${code}`));
        });
    });
}

export async function main(args=process.argv.slice(2)):Promise<void> {
    const startOnly=args.includes("--start-only");
    const dryRun=args.includes("--dry-run")||args.includes("--fingerprint");
    const expectedIndex=args.indexOf("--expected-model-sha256");
    const expectedModelSha256=expectedIndex>=0?args[expectedIndex+1]:undefined;
    const knownArgs=new Set(["--start-only","--dry-run","--fingerprint","--expected-model-sha256"]);
    const unknown=args.filter((arg,index)=>!knownArgs.has(arg)&&!(expectedIndex>=0&&index===expectedIndex+1));
    if((startOnly&&dryRun)||(startOnly||dryRun)&&unknown.length>0||expectedIndex>=0&&!expectedModelSha256||expectedIndex>=0&&!startOnly&&!dryRun){
        throw new Error("llm_start_options_invalid");
    }
    if(startOnly||dryRun){
        if(parsePhaseLauncherBinding(args))throw new Error("process_only_start_cannot_be_phase_bound");
        const config=loadLlmRuntimeConfig();
        const prepared=await prepareLlmProcessLaunch(config,{...(expectedModelSha256?{expectedModelSha256}:{})});
        const fingerprint=createDeploymentFingerprint(prepared);
        if(dryRun){
            console.log(JSON.stringify({
                mode:"dry_run_no_process_or_http",
                deploymentFingerprint:fingerprint,
                command:[prepared.executablePath,...prepared.args],
                listener:prepared.listener,
                wouldStart:prepared.canStart,
                blockingReasons:prepared.blockingReasons,
                apiReadiness:"NOT_CHECKED",
                inference:"NOT_RUN",
            },null,2));
            return;
        }
        if(!prepared.canStart)throw new Error(`llm_start_only_refused:${prepared.blockingReasons.join(";")||"listener_not_free"}`);
        const child=await startPreparedLlmProcess(config,prepared);
        console.log(JSON.stringify({
            mode:"process_started_api_not_verified",
            pid:child.pid,
            executablePath:prepared.executablePath,
            modelPath:prepared.modelPath,
            modelSha256:prepared.model.sha256,
            alias:prepared.alias,
            host:prepared.host,
            port:prepared.port,
            apiReadiness:"NOT_CHECKED",
            inference:"NOT_RUN",
        }));
        await waitForLlmProcessExit(child);
        return;
    }
    const binding=parsePhaseLauncherBinding(args);
    if(binding){await withPhaseLauncherBudget(binding,runStartup);return;}
    await runStartup();
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch((error:unknown)=>{
    console.error("");
    console.error("LLM startup FAILED");
    console.error(error instanceof Error?error.message:String(error));
    process.exitCode=1;
});
