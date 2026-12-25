import { runQrEvidenceExpansion, QR_EVIDENCE_FAILED_RECOVERY_RUN } from "../core/qr-evidence-expansion-execution.js";
import { PHASE_4C4H_AUTHORIZED_BINDING, AUTHORIZED_ISOLATED_DATABASE, AUTHORIZED_ISOLATED_ARTIFACT_ROOT } from "../core/phase-4c4h-bound-execution.js";
import { PHASE_4C4H_LEDGER_PATH } from "../core/research-phase-ledger.js";

function parse(args:string[]) {
    const values:Record<string,string>={};let confirmed=false;
    const allowed=new Set(["--phase-id","--attempt-id","--job-id","--failed-stage-run-id","--database-path","--artifact-root","--ledger-path"]);
    for(let i=0;i<args.length;i++){
        const flag=args[i]!;
        if(flag==="--confirm-live-research"){if(confirmed)throw new Error("duplicate_confirmation_flag");confirmed=true;continue;}
        const [key,inline]=flag.split("=",2);if(!allowed.has(key!))throw new Error(`unknown_argument:${key}`);
        const value=inline??args[++i];if(!value||value.startsWith("--")||values[key!])throw new Error("qr_evidence_expansion_arguments_invalid");values[key!]=value;
    }
    if(!confirmed)throw new Error("explicit_live_research_confirmation_required");
    for(const flag of allowed)if(!values[flag])throw new Error(`missing_argument:${flag}`);
    const binding={phaseId:values["--phase-id"]!,attemptId:values["--attempt-id"]!,jobId:values["--job-id"]!,failedStageRunId:values["--failed-stage-run-id"]!,
        databasePath:values["--database-path"]!,artifactRoot:values["--artifact-root"]!,ledgerPath:values["--ledger-path"]!};
    if(binding.phaseId!==PHASE_4C4H_AUTHORIZED_BINDING.phaseId||binding.attemptId!==PHASE_4C4H_AUTHORIZED_BINDING.attemptId||
        binding.jobId!==PHASE_4C4H_AUTHORIZED_BINDING.jobId||binding.failedStageRunId!==QR_EVIDENCE_FAILED_RECOVERY_RUN||
        binding.databasePath.toLowerCase()!==AUTHORIZED_ISOLATED_DATABASE.toLowerCase()||binding.artifactRoot.toLowerCase()!==AUTHORIZED_ISOLATED_ARTIFACT_ROOT.toLowerCase()||
        binding.ledgerPath.toLowerCase()!==PHASE_4C4H_LEDGER_PATH.toLowerCase())throw new Error("qr_evidence_expansion_binding_mismatch");
    return binding;
}

try {
    const result=await runQrEvidenceExpansion(parse(process.argv.slice(2)));
    console.log(JSON.stringify(result,null,2));
    if(result.research.status!=="completed"||result.validation?.status!=="completed")process.exitCode=1;
} catch(error) {
    console.error(error instanceof Error?error.message:"qr_evidence_expansion_failed");
    process.exitCode=1;
}
