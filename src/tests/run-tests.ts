import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
    spawnSync,
} from "node:child_process";

function findTestFiles(
    directory: string,
): string[] {
    const results:
        string[] = [];

    for (
        const entry of
        fs.readdirSync(
            directory,
            {
                withFileTypes:
                    true,
            },
        )
        ) {
        const fullPath =
            path.join(
                directory,
                entry.name,
            );

        if (
            entry.isDirectory()
        ) {
            results.push(
                ...findTestFiles(
                    fullPath,
                ),
            );

            continue;
        }

        if (
            entry.isFile() &&
            entry.name.endsWith(
                ".test.ts",
            )
        ) {
            results.push(
                fullPath,
            );
        }
    }

    return results;
}

const testsDirectory =
    path.resolve(
        process.cwd(),
        "src",
        "tests",
    );

const discoveredTestFiles =
    findTestFiles(
        testsDirectory,
    ).sort();

const requestedTestFiles = (process.env.HARNESS_TEST_FILES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
const requestedTestBasenames = new Set(
    requestedTestFiles.map((value) => path.basename(value)),
);
const testFiles = requestedTestFiles.length
    ? discoveredTestFiles.filter((file) => requestedTestBasenames.has(path.basename(file)))
    : discoveredTestFiles;

const networkGuard = path.join(testsDirectory, "offline-network-guard.mjs");
const networkGuardUrl = pathToFileURL(networkGuard).href;

if (testFiles.length === 0 || (requestedTestFiles.length > 0 && testFiles.length !== requestedTestBasenames.size)) {
    console.error(
        requestedTestFiles.length
            ? `Requested test file selection matched ${testFiles.length}/${requestedTestBasenames.size} file(s).`
            : "No test files found.",
    );

    process.exitCode =
        1;
} else {
    console.log(
        `Running ${testFiles.length} test file(s)...`,
    );

    const result =
        spawnSync(
            process.execPath,
            [
                "--import",
                "tsx",
                "--import",
                networkGuardUrl,
                "--test",
                "--test-concurrency=1",
                ...testFiles,
            ],
            {
                stdio:
                    "inherit",

                env: {
                    ...process.env,
                    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${networkGuardUrl}`]
                        .filter(Boolean)
                        .join(" "),
                },

                windowsHide:
                    true,
            },
        );

    if (
        result.error
    ) {
        throw result.error;
    }

    process.exitCode =
        result.status ??
        1;
}
