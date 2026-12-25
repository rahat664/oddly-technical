import readline from "node:readline/promises";
import Database from "better-sqlite3";
import { stdin,stdout } from "node:process";
import { getDatabasePath } from "../db/database.js";
import { hasResearchStageBudgetLedgerSchema,ResearchStageRunBudgetLedger,RESEARCH_BUDGET_POLICY_V2_TEMPLATE,createResearchBudgetPolicy,decideResearchBudgetPolicy,activateResearchBudgetPolicy,setResearchBudgetEmergencyPause } from "../db/research-stage-budget-ledger.js";
import { createOperatorSession,hasOperatorAuthSchema,resolveOperatorSession,revokeOperatorSession,assertActiveOperator } from "../operator/api/auth.js";

async function hidden(label:string){if(!stdin.isTTY||typeof stdin.setRawMode!=="function")throw new Error("Research policy governance requires an interactive local terminal");stdout.write(label);stdin.setEncoding("utf8");stdin.setRawMode(true);stdin.resume();return new Promise<string>((resolve,reject)=>{let value="";const finish=(error?:Error)=>{stdin.off("data",onData);stdin.setRawMode(false);stdout.write("\n");error?reject(error):resolve(value)};const onData=(chunk:string)=>{for(const c of chunk){if(c==="\u0003"){finish(new Error("Authentication cancelled"));return}if(c==="\r"||c==="\n"){finish();return}if(c==="\u007f"||c==="\b")value=value.slice(0,-1);else if(c>=" "&&value.length<1024)value+=c}};stdin.on("data",onData)})}
function option(args:string[],name:string,required=false){const index=args.indexOf(name);if(index<0){if(required)throw new Error(`Missing ${name}`);return undefined}const value=args[index+1];if(!value||value.startsWith("--"))throw new Error(`Missing value for ${name}`);return value}
async function main(){
 const [command,...args]=process.argv.slice(2);if(!command)throw new Error("Usage: research-budget-policy <status|create-v2|approve|activate|pause|resume|reconcile> [options]");
 const db=new Database(getDatabasePath());db.pragma("foreign_keys=ON");db.pragma("busy_timeout=5000");let token:string|undefined;
 try{
  if(!hasResearchStageBudgetLedgerSchema(db))throw new Error("Research budget ledger migration is required first");if(!hasOperatorAuthSchema(db))throw new Error("Operator administrator authentication is unavailable");
  const prompt=readline.createInterface({input:stdin,output:stdout});let username:string;try{username=await prompt.question("Local administrator username: ")}finally{prompt.close()};const password=await hidden("Local administrator password (hidden): ");
  const session=await createOperatorSession(db,username,password,"127.0.0.1");if(!session)throw new Error("Authentication failed");token=session.token;const actor=resolveOperatorSession(db,token);if(!actor||actor.role!=="admin")throw new Error("Authenticated administrator could not be verified");assertActiveOperator(db,actor);
  if(command==="status"){
   const runtime=db.prepare("SELECT active_policy_id,active_policy_version,active_definition_sha256,emergency_paused FROM research_budget_runtime WHERE id='local'").get() as any;
   const policies=db.prepare(`SELECT p.id,p.version,p.definition_sha256,p.definition_json,(SELECT e.event_type FROM research_budget_policy_events e WHERE e.policy_id=p.id AND e.policy_version=p.version ORDER BY e.created_at DESC,e.rowid DESC LIMIT 1) AS decision FROM research_budget_policies p ORDER BY p.version DESC`).all();
   const stages=db.prepare(`SELECT b.stage_run_id AS stageRunId,b.policy_id AS policyId,b.policy_version AS version,count(c.call_id) AS chargedCalls,sum(CASE WHEN c.operation='source_extraction' THEN 1 ELSE 0 END) AS extractionCalls FROM research_stage_budget_bindings b LEFT JOIN research_stage_budget_calls c ON c.stage_run_id=b.stage_run_id WHERE b.id=(SELECT b2.id FROM research_stage_budget_bindings b2 WHERE b2.stage_run_id=b.stage_run_id ORDER BY b2.rowid DESC LIMIT 1) GROUP BY b.stage_run_id`).all();
   const historicalUnreconciled=(db.prepare("SELECT count(*) AS n FROM research_budget_historical_unreconciled").get() as {n:number}).n;
   const quarantinedStageRuns=db.prepare("SELECT DISTINCT h.stage_run_id AS stageRunId,h.discovery_run_id AS discoveryRunId,h.snapshot_sha256 AS snapshotSha256,h.reason,s.job_id AS jobId,s.status AS stageRunStatus FROM research_budget_historical_unreconciled h JOIN stage_runs s ON s.id=h.stage_run_id WHERE h.reason='active_stage_run_usage_unreconciled' ORDER BY h.stage_run_id").all();
   console.log(JSON.stringify({runtime,policies,stageRuns:stages,historicalUnreconciledSnapshots:historicalUnreconciled,quarantinedStageRuns},null,2));return;
  }
  if(command==="create-v2"){const result=createResearchBudgetPolicy(db,actor,RESEARCH_BUDGET_POLICY_V2_TEMPLATE,option(args,"--rationale",true)!);console.log(JSON.stringify(result,null,2));return;}
  if(command==="approve"||command==="revoke"){
   const result=decideResearchBudgetPolicy(db,actor,{policyId:option(args,"--id",true)!,version:Number(option(args,"--version",true)),definitionSha256:option(args,"--sha256",true)!,decision:command==="approve"?"approved":"revoked",rationale:option(args,"--rationale",true)!});console.log(JSON.stringify(result,null,2));return;
  }
  if(command==="activate"||command==="rollback"){
   const policyId=option(args,"--id",true)!,version=Number(option(args,"--version",true)),definitionSha256=option(args,"--sha256",true)!,rationale=option(args,"--rationale",true)!;
   if(!Number.isInteger(version))throw new Error("Invalid policy version");const confirm=readline.createInterface({input:stdin,output:stdout});let answer:string;try{answer=await confirm.question(`Type exactly ACTIVATE RESEARCH BUDGET POLICY ${definitionSha256}: `)}finally{confirm.close()};if(answer!==`ACTIVATE RESEARCH BUDGET POLICY ${definitionSha256}`)throw new Error("Activation confirmation did not match");
   const current=db.prepare("SELECT active_policy_id,active_policy_version,active_definition_sha256 FROM research_budget_runtime WHERE id='local'").get() as any;
   const result=activateResearchBudgetPolicy(db,actor,{policyId,version,definitionSha256,expectedCurrentPolicyId:current.active_policy_id??null,expectedCurrentVersion:current.active_policy_version??null,expectedCurrentDefinitionSha256:current.active_definition_sha256??null,rationale});console.log(JSON.stringify(result,null,2));return;
  }
  if(command==="pause"||command==="resume"){console.log(JSON.stringify(setResearchBudgetEmergencyPause(db,actor,{paused:command==="pause",rationale:option(args,"--rationale",true)!}),null,2));return;}
  if(command==="reconcile"){
   const stageRunId=option(args,"--stage-run-id",true)!,policyId=option(args,"--id",true)!,version=Number(option(args,"--version",true)),definitionSha256=option(args,"--sha256",true)!,rationale=option(args,"--rationale",true)!;
   console.log(JSON.stringify(new ResearchStageRunBudgetLedger(db).reconcileStageRun(stageRunId,actor,{policyId,version,definitionSha256,rationale}),null,2));return;
  }
  throw new Error(`Unknown research budget policy command: ${command}`);
 }finally{if(token)revokeOperatorSession(db,token);db.close()}
}
main().catch(error=>{console.error(error instanceof Error?error.message:"Research budget policy operation failed");process.exitCode=1});
