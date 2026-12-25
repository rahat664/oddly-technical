import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import type { LlmRuntimeConfig } from "./runtime-config.js";
import { inspectGguf, sha256File, type GgufFingerprint } from "./gguf-fingerprint.js";
import { inspectWindowsListener, spawnLlmServerOnlyWhenPortFree, type ListenerInspection } from "./server-listener.js";

export const LOCAL_FINGERPRINT_STATUS = "LOCAL_FINGERPRINT_VERIFIED" as const;
export const UPSTREAM_PROVENANCE_STATUS = "UPSTREAM_PROVENANCE_UNVERIFIED" as const;

export interface LaunchDependencies {
    exists: (filePath: string) => boolean;
    inspectListener: (port: number) => ListenerInspection;
    inspectModel: (filePath: string) => Promise<GgufFingerprint>;
    hashFile: (filePath: string) => Promise<string>;
    spawnProcess: typeof spawn;
}

const defaultDependencies: LaunchDependencies = {
    exists: fs.existsSync,
    inspectListener: inspectWindowsListener,
    inspectModel: inspectGguf,
    hashFile: sha256File,
    spawnProcess: spawn,
};

export interface PreparedProcessLaunch {
    executablePath: string;
    executableSha256: string;
    modelPath: string;
    model: GgufFingerprint;
    alias: string;
    host: string;
    port: number;
    args: string[];
    listener: ListenerInspection;
    canStart: boolean;
    blockingReasons: string[];
}

export function buildLlamaServerArguments(config: LlmRuntimeConfig): string[] {
    if (!isLoopbackHost(config.host)) throw new Error("llm_server_host_must_be_loopback");
    return [
        "--model", config.modelPath,
        "--alias", config.modelAlias,
        "--host", config.host,
        "--port", String(config.port),
        "--cors-origins", "localhost",
        "--no-cors-credentials",
        "--no-webui",
        "--ctx-size", String(config.contextTokens),
        "--batch-size", String(config.batchSize),
        "--parallel", String(config.parallelSlots),
        "--device", config.deviceId,
        "--n-gpu-layers", String(config.gpuLayers),
    ];
}

export async function prepareLlmProcessLaunch(
    config: LlmRuntimeConfig,
    options: { expectedModelSha256?: string; dependencies?: LaunchDependencies } = {},
): Promise<PreparedProcessLaunch> {
    const dependencies = options.dependencies ?? defaultDependencies;
    if (!dependencies.exists(config.executablePath)) throw new Error(`llama_server_missing:${config.executablePath}`);
    if (!dependencies.exists(config.modelPath)) throw new Error(`llm_model_missing:${config.modelPath}`);
    const model = await dependencies.inspectModel(config.modelPath);
    const expected = options.expectedModelSha256?.toLowerCase();
    if (expected && !/^[a-f0-9]{64}$/u.test(expected)) throw new Error("expected_model_sha256_invalid");
    if (expected && expected !== model.sha256.toLowerCase()) throw new Error("llm_model_fingerprint_mismatch");
    const executableSha256 = await dependencies.hashFile(config.executablePath);
    const listener = dependencies.inspectListener(config.port);
    const blockingReasons: string[] = [];
    if (listener.state === "occupied") blockingReasons.push(`listener_occupied_by_pid_${listener.pid}`);
    if (listener.state === "unknown") blockingReasons.push(`listener_identity_unknown:${listener.detail}`);
    if (model.quantizationConsistent === false) blockingReasons.push("model_quantization_metadata_inconsistent");
    const canStart = blockingReasons.length === 0 && listener.state === "free";
    return {
        executablePath: config.executablePath,
        executableSha256,
        modelPath: config.modelPath,
        model,
        alias: config.modelAlias,
        host: config.host,
        port: config.port,
        args: buildLlamaServerArguments(config),
        listener,
        canStart,
        blockingReasons,
    };
}

export type LaunchedProcess = Pick<ChildProcess, "pid" | "exitCode" | "kill" | "once">;

export async function startPreparedLlmProcess(
    config: LlmRuntimeConfig,
    prepared: PreparedProcessLaunch,
    dependencies: LaunchDependencies = defaultDependencies,
): Promise<LaunchedProcess> {
    if (prepared.executablePath !== config.executablePath || prepared.modelPath !== config.modelPath ||
        prepared.alias !== config.modelAlias || prepared.host !== config.host || prepared.port !== config.port ||
        JSON.stringify(prepared.args) !== JSON.stringify(buildLlamaServerArguments(config))) {
        throw new Error("llm_prepared_launch_configuration_mismatch");
    }
    if (!prepared.canStart || prepared.listener.state !== "free") {
        throw new Error(prepared.blockingReasons.join(";") || "llm_server_listener_not_free");
    }
    const child = spawnLlmServerOnlyWhenPortFree(
        config,
        dependencies.inspectListener,
        () => dependencies.spawnProcess(prepared.executablePath, prepared.args, {
            stdio: "inherit",
            windowsHide: false,
            env: { ...process.env, ZES_ENABLE_SYSMAN: config.zesEnableSysman },
        }),
    );
    if (!child.pid) throw new Error("llm_server_process_spawn_missing_pid");
    return child;
}

export async function waitForLlmProcessExit(
    child: LaunchedProcess,
    signalSource: Pick<NodeJS.Process, "once" | "removeListener"> = process,
): Promise<void> {
    let stopping = false;
    const stop = (): void => {
        if (stopping) return;
        stopping = true;
        if (child.exitCode === null) child.kill();
    };
    signalSource.once("SIGINT", stop);
    signalSource.once("SIGTERM", stop);
    try {
        await new Promise<void>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", code => {
                if (stopping || code === 0) { resolve(); return; }
                reject(new Error(`llama.cpp exited with code ${code}`));
            });
        });
    } finally {
        signalSource.removeListener("SIGINT", stop);
        signalSource.removeListener("SIGTERM", stop);
    }
}

export function createDeploymentFingerprint(prepared: PreparedProcessLaunch, generatedAt = new Date().toISOString()) {
    const launchStatus = prepared.model.quantizationConsistent === false
        ? "BLOCKED_MODEL_QUANTIZATION_MISMATCH"
        : prepared.listener.state === "occupied"
            ? "BLOCKED_LISTENER_OCCUPIED"
            : prepared.listener.state === "unknown"
                ? "BLOCKED_LISTENER_IDENTITY_UNKNOWN"
                : "FINGERPRINT_ONLY_NOT_API_READY";
    return {
        schemaVersion: 1,
        generatedAt,
        fingerprintStatus: LOCAL_FINGERPRINT_STATUS,
        upstreamProvenanceStatus: UPSTREAM_PROVENANCE_STATUS,
        publisherArtifactMatchStatus: "NOT_ASSESSED_BY_GENERIC_FINGERPRINT",
        runtimeModelLoadedStatus: "RUNTIME_MODEL_LOADED_NOT_VERIFIED",
        operatorDeploymentApprovalStatus: "OPERATOR_DEPLOYMENT_NOT_APPROVED",
        explicitlyApproved: false,
        launchStatus,
        generationMethod: "Local streaming SHA-256 plus bounded GGUF header and tensor-directory inspection; no model load or HTTP request.",
        executable: { path: prepared.executablePath, sha256: prepared.executableSha256 },
        model: {
            path: prepared.modelPath,
            fileSizeBytes: prepared.model.fileSizeBytes,
            sha256: prepared.model.sha256,
            ggufVersion: prepared.model.version,
            architecture: prepared.model.metadata["general.architecture"] ?? null,
            name: prepared.model.metadata["general.name"] ?? null,
            sizeLabel: prepared.model.metadata["general.size_label"] ?? null,
            contextLength: prepared.model.metadata[`${String(prepared.model.metadata["general.architecture"])}.context_length`] ?? null,
            metadataFileType: prepared.model.metadata["general.file_type"] ?? null,
            filenameQuantization: prepared.model.filenameQuantization,
            metadataFileTypeQuantization: prepared.model.metadataFileTypeQuantization,
            tensorCount: prepared.model.tensorCount,
            tensorTypeIds: prepared.model.tensorTypeIds,
            tensorTypes: prepared.model.tensorTypes,
            unknownTensorTypes: prepared.model.unknownTensorTypes,
            observedTensorQuantizations: prepared.model.observedTensorQuantizations,
            quantizationConsistent: prepared.model.quantizationConsistent,
            provenanceNote: "This fingerprint identifies these local bytes. Publisher provenance is not inferred from a local hash unless separately recorded and verified.",
        },
        runtime: {
            alias: prepared.alias,
            host: prepared.host,
            port: prepared.port,
            args: prepared.args,
        },
    };
}

export function isLoopbackHost(host: string): boolean {
    const normalized = host.toLowerCase();
    return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}
