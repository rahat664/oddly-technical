import fs from "node:fs";
import net from "node:net";
import { spawnSync } from "node:child_process";

import { loadAllConfigs } from "../config/loader.js";
import { openDatabase } from "../db/database.js";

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

async function checkTcpPort(
    name: string,
    host: string,
    port: number,
): Promise<void> {
    await new Promise<void>((resolve) => {
        const socket = net.createConnection({
            host,
            port,
        });

        const finish = (
            status: Status,
            detail: string,
        ): void => {
            socket.destroy();
            addResult(name, status, detail);
            resolve();
        };

        socket.setTimeout(1000);

        socket.once("connect", () => {
            finish(
                "PASS",
                `Listening on ${host}:${port}`,
            );
        });

        socket.once("timeout", () => {
            finish(
                "WARN",
                `Not responding on ${host}:${port}`,
            );
        });

        socket.once("error", () => {
            finish(
                "WARN",
                `Server not running on ${host}:${port}`,
            );
        });
    });
}

function checkConfigs(): void {
    try {
        const configs = loadAllConfigs();

        addResult(
            "Config files",
            "PASS",
            `${configs.length}/12 YAML files parsed successfully`,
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

    checkPath(
        "Kokoro Python",
        String.raw`C:\OddlyTechnicalAI\venvs\kokoro\Scripts\python.exe`,
    );

    checkPath(
        "Whisper CLI",
        String.raw`C:\OddlyTechnicalAI\whisper-v1.9.2\Release\whisper-cli.exe`,
    );

    checkPath(
        "Whisper model",
        String.raw`C:\OddlyTechnicalAI\models\whisper\ggml-base.en.bin`,
    );

    checkConfigs();
    checkDatabase();

    await checkTcpPort(
        "LLM server",
        "127.0.0.1",
        8080,
    );

    printResults();
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});