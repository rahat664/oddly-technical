import { openDatabase } from "../db/database.js";
import { createJob } from "../db/jobs.js";
import { ContentTypeSchema } from "../core/job.js";

function getArg(
    name: string,
): string | undefined {
    const index = process.argv.indexOf(name);

    if (index === -1) {
        return undefined;
    }

    return process.argv[index + 1];
}

function main(): void {
    const typeArg = getArg("--type");
    const topicArg = getArg("--topic");

    if (!typeArg) {
        console.error(
            "Missing required argument: --type",
        );

        process.exitCode = 1;
        return;
    }

    if (!topicArg) {
        console.error(
            "Missing required argument: --topic",
        );

        process.exitCode = 1;
        return;
    }

    const parsedType =
        ContentTypeSchema.safeParse(typeArg);

    if (!parsedType.success) {
        console.error(
            'Invalid --type. Use "short" or "long_form".',
        );

        process.exitCode = 1;
        return;
    }

    const db = openDatabase();

    try {
        const job = createJob(db, {
            brandId: "oddly-technical",
            contentType: parsedType.data,
            topic: topicArg,
        });

        console.log(
            "\nOddly Technical Job Created\n",
        );

        console.log(`ID: ${job.id}`);
        console.log(
            `Brand: ${job.brand_id}`,
        );
        console.log(
            `Type: ${job.content_type}`,
        );
        console.log(
            `Status: ${job.status}`,
        );
        console.log(
            `Topic: ${job.topic}`,
        );
        console.log(
            `Created: ${job.created_at}`,
        );
    } finally {
        db.close();
    }
}

main();