import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { finalizeResearchValidationCheckpoint } from "../../db/stages.js";

const db=new Database(workerData.dbPath,{fileMustExist:true,timeout:10_000});
try{
    parentPort?.postMessage({ok:true,result:finalizeResearchValidationCheckpoint(db,workerData.input)});
}catch(error){
    parentPort?.postMessage({ok:false,error:error instanceof Error?error.message:"worker_finalization_failed"});
}finally{db.close();}
