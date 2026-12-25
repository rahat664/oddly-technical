import { openDatabase } from "../db/database.js";
import { decideResearchCandidate, type CandidateReviewDecision } from "../core/research-candidate-review.js";

function arg(name:string):string|undefined { const i=process.argv.indexOf(name); const value=i>=0 ? process.argv[i+1] : undefined; return value && !value.startsWith("--") ? value : undefined; }
const candidate=arg("--candidate"); const decision=arg("--decision") as CandidateReviewDecision|undefined; const note=arg("--note");
if(!candidate || !decision || !["approved","rejected"].includes(decision)) { console.error("Usage: research:candidate-decide -- --candidate <candidate-id> --decision <approved|rejected> [--note <note>]"); process.exitCode=1; }
else { const db=openDatabase(); try { const result=decideResearchCandidate(db,candidate,decision,note); console.log(`Research candidate ${result.decision}\nCandidate: ${result.candidateId}\nURL: ${result.normalizedUrl}\nResearch stage: ${result.researchStageRunId}\nDiscovery run: ${result.researchRunId}\nReview: ${result.reviewId}${result.seed ? `\nSeed: ${result.seed.id}` : ""}`); } catch(error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode=1; } finally { db.close(); } }
