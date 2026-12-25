import path from "node:path";
import Database from "better-sqlite3";
import { CLAIM_ADJUDICATION_DECISIONS, getClaimAdjudicationPackage, recordClaimAdjudication } from "../core/research-claim-adjudication.js";

const args=process.argv.slice(2);
const arg=(name:string)=>{const i=args.indexOf(name);return i>=0?args[i+1]:undefined;};
const required=(name:string)=>{const v=arg(name);if(!v)throw new Error(`Missing ${name}`);return v;};
try{
    const databasePath=path.resolve(required("--database-path"));
    const expected=path.resolve(process.cwd(),"data","phase-runs","phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df","harness.sqlite");
    if(databasePath.toLowerCase()!==expected.toLowerCase())throw new Error("Claim review is bound to the authorized isolated database");
    const decision=arg("--decision");
    const db=new Database(databasePath,{readonly:!decision,fileMustExist:true});
    try{
        if(db.pragma("user_version",{simple:true})!==14)throw new Error("Claim review database schema mismatch");
        const jobId=required("--job-id"),groupId=required("--group-id"),verificationRunId=required("--verification-run-id");
        if(!decision){console.log(JSON.stringify(getClaimAdjudicationPackage(db,jobId,groupId,verificationRunId),null,2));}
        else{
            if(!(CLAIM_ADJUDICATION_DECISIONS as readonly string[]).includes(decision))throw new Error("Unsupported claim-review decision");
            if(!args.includes("--confirm-review"))throw new Error("A human must inspect the package and pass --confirm-review");
            const corrected=decision==="submit_corrected_candidate"?{sourceId:required("--corrected-source-id"),claimText:required("--corrected-claim"),evidenceText:required("--corrected-evidence")}:undefined;
            const result=recordClaimAdjudication(db,{jobId,groupId,verificationRunId,reviewerId:required("--reviewer-id"),decision:decision as typeof CLAIM_ADJUDICATION_DECISIONS[number],rationale:required("--rationale"),...(corrected?{corrected}:{})});
            console.log(JSON.stringify(result,null,2));
        }
    }finally{db.close();}
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
