import fs from "node:fs";
import { spawnSync } from "node:child_process";
import {
    checkLlmHealth,
} from "../providers/llm/client.js";

import {
    loadLlmRuntimeConfig,
} from "../providers/llm/runtime-config.js";
import { loadAllConfigs } from "../config/loader.js";
import { CONFIG_FILES } from "../config/files.js";
import { openDatabase } from "../db/database.js";
import { loadVoiceGenerationConfig } from "../core/voice-generation-config.js";
import { loadVoiceQaConfig } from "../core/voice-qa-config.js";

type Status = "PASS" | "WARN" | "FAIL";

interface CheckResult {
    name: string;
    status: Status;
    detail: string;
}

const results: CheckResult[] = [];

function addResult(
    name: string,
    status: Status,
    detail: string,
): void {
    results.push({
        name,
        status,
        detail,
    });
}

function checkCommand(
    name: string,
    command: string,
    args: string[],
): void {
    const result = spawnSync(command, args, {
        encoding: "utf8",
        shell: false,
        windowsHide: true,
    });

    if (result.error) {
        addResult(
            name,
            "FAIL",
            result.error.message,
        );

        return;
    }

    if (result.status !== 0) {
        const detail =
            result.stderr.trim() ||
            result.stdout.trim() ||
            `Exit code ${result.status}`;

        addResult(name, "FAIL", detail);
        return;
    }

    const output =
        result.stdout.trim() ||
        result.stderr.trim() ||
        "Available";

    addResult(
        name,
        "PASS",
        output.split(/\r?\n/)[0] ?? "Available",
    );
}
function checkPnpm(): void {
    const userAgent = process.env.npm_config_user_agent;

    const versionMatch = userAgent?.match(
        /(?:^|\s)pnpm\/([^\s]+)/,
    );

    if (versionMatch?.[1]) {
        addResult(
            "pnpm",
            "PASS",
            versionMatch[1],
        );

        return;
    }

    const npmExecPath = process.env.npm_execpath;

    if (
        npmExecPath &&
        fs.existsSync(npmExecPath)
    ) {
        checkCommand(
            "pnpm",
            process.execPath,
            [npmExecPath, "--version"],
        );

        return;
    }

    if (process.platform === "win32") {
        checkCommand(
            "pnpm",
            process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
            ["/d", "/s", "/c", "pnpm --version"],
        );

        return;
    }

    checkCommand(
        "pnpm",
        "pnpm",
        ["--version"],
    );
}


function checkPath(
    name: string,
    targetPath: string,
): void {
    if (fs.existsSync(targetPath)) {
        addResult(name, "PASS", targetPath);
    } else {
        addResult(name, "FAIL", `Missing: ${targetPath}`);
    }
}



async function checkLlmProvider():
    Promise<void> {
    const result =
        await checkLlmHealth({
            structuredOutputTest:
                true,
        });

    addResult(
        "LLM provider",
        result.healthy
            ? "PASS"
            : "FAIL",
        result.detail,
    );
}

function checkConfigs(): void {
    try {
        const configs = loadAllConfigs();

        addResult(
            "Config files",
            "PASS",
            `${configs.length}/${CONFIG_FILES.length} YAML files parsed successfully`,
        );
    } catch (error) {
        const message =
            error instanceof Error ? error.message : String(error);

        addResult(
            "Config files",
            "FAIL",
            message,
        );
    }
}

function checkDatabase(): void {
    try {
        const db = openDatabase();

        const row = db
            .prepare("SELECT sqlite_version() AS version")
            .get() as { version: string };

        db.close();

        addResult(
            "SQLite",
            "PASS",
            `SQLite ${row.version}`,
        );
    } catch (error) {
        const message =
            error instanceof Error ? error.message : String(error);

        addResult(
            "SQLite",
            "FAIL",
            message,
        );
    }
}

function printResults(): void {
    console.log("\nOddly Technical Harness Health\n");

    for (const result of results) {
        const prefix =
            result.status === "PASS"
                ? "[PASS]"
                : result.status === "WARN"
                    ? "[WARN]"
                    : "[FAIL]";

        console.log(
            `${prefix} ${result.name}: ${result.detail}`,
        );
    }

    const failed = results.filter(
        (result) => result.status === "FAIL",
    ).length;

    const warned = results.filter(
        (result) => result.status === "WARN",
    ).length;

    const passed = results.filter(
        (result) => result.status === "PASS",
    ).length;

    console.log("\nSummary");
    console.log(`Passed:   ${passed}`);
    console.log(`Warnings: ${warned}`);
    console.log(`Failed:   ${failed}`);

    if (failed > 0) {
        process.exitCode = 1;
    }
}

async function main(): Promise<void> {
    checkCommand(
        "Node.js",
        "node",
        ["--version"],
    );

    checkPnpm()

    checkCommand(
        "Git",
        "git",
        ["--version"],
    );

    checkCommand(
        "Python",
        "python",
        ["--version"],
    );

    checkCommand(
        "FFmpeg",
        "ffmpeg",
        ["-version"],
    );

    checkPath(
        "llama.cpp server",
        String.raw`C:\OddlyTechnicalAI\llama-b10516\llama-server.exe`,
    );

    checkPath(
        "Qwen model",
        String.raw`C:\OddlyTechnicalAI\models\Qwen3-4B\Qwen3-4B-Q4_K_M.gguf`,
    );

    const voiceConfig = loadVoiceGenerationConfig();
    checkPath("Kokoro Python", voiceConfig.pythonPath);
    checkPath("Kokoro bridge", voiceConfig.bridgePath);
    checkCommand("ffprobe", "ffprobe", ["-version"]);
    const voiceQaConfig = loadVoiceQaConfig();
    checkPath("Whisper CLI", voiceQaConfig.whisperCliPath);
    checkPath("Whisper model", voiceQaConfig.whisperModelPath);

    await checkLlmProvider();

    checkConfigs();
    checkDatabase();

    printResults();
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
