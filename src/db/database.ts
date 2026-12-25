import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { initializeSchema } from "./schema.js";

export function getDatabasePath(): string {
    return process.env.HARNESS_DATABASE_PATH
        ? path.resolve(process.env.HARNESS_DATABASE_PATH)
        : path.resolve(process.cwd(), "data", "harness.db");
}

export function openDatabase(): Database.Database {
    const databasePath = getDatabasePath();

    fs.mkdirSync(
        path.dirname(databasePath),
        {
            recursive: true,
        },
    );

    const db = new Database(databasePath);

    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    db.pragma("synchronous = NORMAL");

    initializeSchema(db);

    return db;
}
