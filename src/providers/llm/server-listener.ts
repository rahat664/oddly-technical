import { spawnSync } from "node:child_process";
import type { LlmRuntimeConfig } from "./runtime-config.js";

export type ListenerInspection =
    | {state:"free"}
    | {state:"occupied";pid:number;executablePath:string|null;commandLine:string|null;parentProcessId?:number|null;parentExecutablePath?:string|null;parentCommandLine?:string|null}
    | {state:"unknown";detail:string};

export function inspectWindowsListener(port:number):ListenerInspection {
    if(!Number.isInteger(port)||port<1||port>65535)return {state:"unknown",detail:"invalid_port"};
    if(process.platform!=="win32")return {state:"unknown",detail:"windows_process_inspection_unavailable"};
    const script=`$ErrorActionPreference='Stop'; $listeners=@(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue); if($listeners.Count -eq 0){'[]'; exit 0}; $owners=@($listeners | Select-Object -ExpandProperty OwningProcess -Unique); $rows=@(); foreach($ownerPid in $owners){$proc=Get-CimInstance Win32_Process -Filter \"ProcessId = $ownerPid\"; $parent=Get-CimInstance Win32_Process -Filter \"ProcessId = $($proc.ParentProcessId)\" -ErrorAction SilentlyContinue; $rows+=@{pid=[int]$ownerPid; executablePath=$proc.ExecutablePath; commandLine=$proc.CommandLine; parentProcessId=[int]$proc.ParentProcessId; parentExecutablePath=$parent.ExecutablePath; parentCommandLine=$parent.CommandLine}}; ConvertTo-Json -InputObject @($rows) -Compress`;
    const result=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],{encoding:"utf8",windowsHide:true,timeout:5000});
    if(result.error||result.status!==0)return {state:"unknown",detail:"listener_process_inspection_failed"};
    try {
        const parsed=JSON.parse(result.stdout.trim()||"[]") as Array<{pid?:unknown;executablePath?:unknown;commandLine?:unknown;parentProcessId?:unknown;parentExecutablePath?:unknown;parentCommandLine?:unknown}>;
        if(parsed.length===0)return {state:"free"};
        if(parsed.length!==1||!Number.isInteger(parsed[0]?.pid))return {state:"unknown",detail:"multiple_or_invalid_port_owners"};
        const owner=parsed[0]!;
        return {state:"occupied",pid:owner.pid as number,
            executablePath:typeof owner.executablePath==="string"?owner.executablePath:null,
            commandLine:typeof owner.commandLine==="string"?owner.commandLine:null,
            parentProcessId:Number.isInteger(owner.parentProcessId)?owner.parentProcessId as number:null,
            parentExecutablePath:typeof owner.parentExecutablePath==="string"?owner.parentExecutablePath:null,
            parentCommandLine:typeof owner.parentCommandLine==="string"?owner.parentCommandLine:null};
    } catch {return {state:"unknown",detail:"listener_process_output_invalid"};}
}

function normalizedWindowsPath(value:string):string {
    return value.replaceAll("/","\\").replace(/^\\\?\\/u,"").toLowerCase();
}

export type ListenerIdentity="matching"|"incompatible"|"uncertain";

/** A matching process is only an identity match; it does not assert model readiness. */
export function classifyConfiguredListener(listener:ListenerInspection,config:LlmRuntimeConfig):ListenerIdentity|"free" {
    if(listener.state==="free")return "free";
    if(listener.state==="unknown"||!listener.executablePath||!listener.commandLine)return "uncertain";
    if(normalizedWindowsPath(listener.executablePath)!==normalizedWindowsPath(config.executablePath))return "incompatible";
    const command=listener.commandLine.toLowerCase();
    const required=[
        ["--model",config.modelPath],
        ["--alias",config.modelAlias],
        ["--host",config.host],
        ["--port",String(config.port)],
        ["--ctx-size",String(config.contextTokens)],
        ["--batch-size",String(config.batchSize)],
        ["--parallel",String(config.parallelSlots)],
        ["--device",config.deviceId],
        ["--n-gpu-layers",String(config.gpuLayers)],
    ];
    const argsMatch=required.every(([flag,value])=>new RegExp(`(?:^|\\s)${flag}\\s+\"?${escapeRegExp(value!)}(?:\"|\\s|$)`,"iu").test(listener.commandLine!));
    return argsMatch?"matching":"incompatible";
}

/** Rechecks immediately before spawn; inspection and spawn are injectable for deterministic safety tests. */
export function spawnLlmServerOnlyWhenPortFree<T>(
    config:LlmRuntimeConfig,
    inspect:(port:number)=>ListenerInspection,
    spawnServer:()=>T,
):T {
    const identity=classifyConfiguredListener(inspect(config.port),config);
    if(identity!=="free")throw new Error(identity==="matching"?
        "llm_server_already_listening_no_duplicate_spawn":"llm_server_port_occupied_or_identity_uncertain_no_spawn");
    return spawnServer();
}

function escapeRegExp(value:string):string {return value.replace(/[.*+?^${}()|[\]\\]/gu,"\\$&");}
