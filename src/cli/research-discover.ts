import { openDatabase } from "../db/database.js";
import { discoverJobResearch } from "../core/discover-research.js";
import { loadDiscoveryConfig } from "../core/research-discovery-config.js";
import { ResearchStageRunBudgetLedger, hasResearchStageBudgetLedgerSchema } from "../db/research-stage-budget-ledger.js";

async function main() {
    const jobId=process.argv.slice(2).find(s=>s!=="--");
    if(!jobId)throw new Error("Usage: pnpm run research:discover -- <job-id>");
    const db=openDatabase(),controller=new AbortController(),stop=()=>controller.abort();
    process.on("SIGINT",stop);process.on("SIGTERM",stop);
    try {
        const config=loadDiscoveryConfig();
        if(!hasResearchStageBudgetLedgerSchema(db))throw new Error("Research budget ledger migration is required before discovery");
        const stage=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").all(jobId) as {id:string}[];
        if(stage.length!==1)throw new Error(stage.length===0?"No active research stage run":"Multiple active research stage runs");
        const budgetLedger=new ResearchStageRunBudgetLedger(db);budgetLedger.bindActiveStageRun(stage[0]!.id,jobId);
        const result=await discoverJobResearch(db,jobId,{config,stageRunBudgetLedger:budgetLedger,signal:controller.signal,progress:r=>{
            if(r.providerError)console.log(`Provider: ${r.providerError}`);
            console.log(`Round ${r.round}/${config.max_rounds}\nQueries: ${r.queries}\nCandidates discovered: ${r.candidates}\nDuplicates removed: ${r.duplicates}\nAllowed candidates: ${r.allowed}\nFetched: ${r.fetched}\nClaims extracted: ${r.claims}\nVerification: ${r.gatePassed?"PASS":"FAIL"}\nRemaining blockers: ${r.blockers.join(", ") || "none"}`);
        }});
        const local=result.localReview;
        const observations=Object.entries(local.targetedEvidenceCounts).map(([relation,count])=>`  ${relation}: ${count}`).join("\\n");
        const eligible=Object.entries(local.targetedEligibleEvidenceCounts).map(([relation,count])=>`  ${relation}: ${count}`).join("\\n");
        console.log(`Existing trusted sources reviewed: ${local.existingSourcesReviewed}\nTargeted re-extractions: ${local.targetedReextractions}\nClaims/support/counterevidence found: ${local.evidenceFound}\nTargeted evidence observations:\n${observations || "  none"}\nEligible targeted evidence after authority filter:\n${eligible || "  none"}\nSource authority:\n${local.targetedSourceAuthorities.map(value=>`  ${value}`).join("\\n") || "  none"}\nTargeted evidence relation: ${local.targetedEvidenceRelations.join(", ") || "none"}\nResolution created: ${local.resolutionsCreated}\nBlockers resolved locally: ${local.blockersResolvedLocally}\nExternal discovery required: ${local.externalDiscoveryRequired?"YES":"NO"}`);
        console.log(`Research gate: ${result.gate?.enoughEvidenceForScript?"PASS":"FAIL"}\nStop: ${result.stopReason}\nResearch run: ${result.runId}`);
    }finally{process.removeListener("SIGINT",stop);process.removeListener("SIGTERM",stop);db.close();}
}
main().catch((error:unknown)=>{console.error(error instanceof Error ? error.message : "Research discovery failed");process.exitCode=1;});
