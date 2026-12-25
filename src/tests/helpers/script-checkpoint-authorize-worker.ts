import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { authorizeScriptGenerationFromValidationCheckpoint } from "../../db/stages.js";

const db = new Database(workerData.dbPath, { timeout: 10_000 });
try { parentPort?.postMessage({ok:true,result:authorizeScriptGenerationFromValidationCheckpoint(db,workerData.input)}); }
catch (error) { parentPort?.postMessage({ok:false,error:error instanceof Error?error.message:"checkpoint_transition_failed"}); }
finally { db.close(); }
