import fs from "node:fs";
import path from "node:path";

import YAML from "yaml";
import { z } from "zod";

import { CONFIG_FILES, type ConfigFileName } from "./files.js";

const RootConfigSchema = z
    .record(z.string(), z.unknown())
    .refine((value) => Object.keys(value).length > 0, {
        message: "Configuration file must not be empty",
    });

export type LoadedConfig = Record<string, unknown>;

export interface ConfigLoadResult {
    name: ConfigFileName;
    path: string;
    data: LoadedConfig;
}

export function getConfigDirectory(): string {
    return path.resolve(process.cwd(), "config");
}

export function loadConfigFile(name: ConfigFileName): ConfigLoadResult {
    const configPath = path.join(getConfigDirectory(), name);

    if (!fs.existsSync(configPath)) {
        throw new Error(`Missing config file: ${configPath}`);
    }

    const raw = fs.readFileSync(configPath, "utf8");

    let parsed: unknown;

    try {
        parsed = YAML.parse(raw);
    } catch (error) {
        const message =
            error instanceof Error ? error.message : "Unknown YAML parse error";

        throw new Error(`${name}: invalid YAML: ${message}`);
    }

    const validated = RootConfigSchema.safeParse(parsed);

    if (!validated.success) {
        const message = validated.error.issues
            .map((issue) => issue.message)
            .join("; ");

        throw new Error(`${name}: invalid root structure: ${message}`);
    }

    return {
        name,
        path: configPath,
        data: validated.data,
    };
}

export function loadAllConfigs(): ConfigLoadResult[] {
    return CONFIG_FILES.map(loadConfigFile);
}