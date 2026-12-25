import { openDatabase } from "../db/database.js";
import { verifyJobResearch } from "../core/verify-research.js";

async function main(): Promise<void> {
    const jobId = process.argv[2];
    if (!jobId) throw new Error("Usage: pnpm research:verify <job-id>");
    const db = openDatabase();
    try {
        const result = await verifyJobResearch(db, jobId);
        console.log(JSON.stringify({ runId: result.runId, gate: result.gate,
            groups: result.groups.map((group) => ({ id: group.id, status: group.status, confidence: group.confidence,
                supportingSources: group.supportingSourceIds, contradictingSources: group.contradictingSourceIds,
                reasoning: group.reasoning })),
        }, null, 2));
        console.log(`Verification: ${Math.round(result.metrics.elapsed_ms.total_verification)} ms; LLM calls: ${result.metrics.total_llm_calls}; ` +
            `grouping: ${Math.round(result.metrics.elapsed_ms.grouping)} ms; contradictions: ${Math.round(result.metrics.elapsed_ms.contradiction_detection)} ms; incomplete: ${result.incomplete}`);
    } finally { db.close(); }
}
main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Research verification failed");
    process.exitCode = 1;
});
