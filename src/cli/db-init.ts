import {
    getDatabasePath,
    openDatabase,
} from "../db/database.js";

import { SCHEMA_VERSION } from "../db/schema.js";

interface TableRow {
    name: string;
}

function main(): void {
    const db = openDatabase();

    try {
        const sqliteVersion = db
            .prepare(
                "SELECT sqlite_version() AS version",
            )
            .get() as {
            version: string;
        };

        const tables = db
            .prepare(`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
        ORDER BY name
      `)
            .all() as TableRow[];

        const integrity = db
            .prepare("PRAGMA integrity_check")
            .get() as {
            integrity_check: string;
        };

        console.log(
            "\nOddly Technical Database\n",
        );

        console.log(
            `Path: ${getDatabasePath()}`,
        );

        console.log(
            `SQLite: ${sqliteVersion.version}`,
        );

        console.log(
            `Schema version: ${SCHEMA_VERSION}`,
        );

        console.log(
            `Integrity: ${integrity.integrity_check}`,
        );

        console.log("\nTables:");

        for (const table of tables) {
            console.log(`  ${table.name}`);
        }

        if (
            integrity.integrity_check !== "ok"
        ) {
            process.exitCode = 1;
        }
    } finally {
        db.close();
    }
}

main();