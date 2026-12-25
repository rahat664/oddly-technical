import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateVerificationRecoveryBinding, VERIFICATION_RECOVERY_STAGE_RUN } from "../core/phase-4c4h-verification-recovery-runner.js";

function fixture(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"phase-verification-recovery-"));
    const isolated=path.join(root,"data","phase-runs","phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df");
    const ledgers=path.join(root,"data","phase-ledgers");
    fs.mkdirSync(path.join(isolated,"artifacts"),{recursive:true});fs.mkdirSync(ledgers,{recursive:true});
    const binding={phaseId:"4C.4H",attemptId:"4a42dbdb-121f-4944-8208-86f58c7ba2df",jobId:"2f41f11c-bb62-479e-8d82-6f587ce18c94",stageRunId:VERIFICATION_RECOVERY_STAGE_RUN,
        databasePath:path.join(isolated,"harness.sqlite"),artifactRoot:path.join(isolated,"artifacts"),ledgerPath:path.join(ledgers,"phase-4c4h.sqlite")};
    fs.writeFileSync(binding.databasePath,"");fs.writeFileSync(binding.ledgerPath,"");
    return {root,binding,cleanup:()=>fs.rmSync(root,{recursive:true,force:true})};
}

test("verification recovery accepts only its exact isolated checkpoint paths and identities",()=>{
    const f=fixture();try{
        assert.doesNotThrow(()=>validateVerificationRecoveryBinding(f.binding,f.root));
        assert.throws(()=>validateVerificationRecoveryBinding({...f.binding,stageRunId:"fbbc286f-05d6-494d-ac5a-5667613dacfa"},f.root),/identity_mismatch/);
        assert.throws(()=>validateVerificationRecoveryBinding({...f.binding,databasePath:path.join(f.root,"data","harness.db")},f.root),/path_mismatch/);
        const outside=path.join(f.root,"outside");fs.mkdirSync(outside);
        const link=path.join(path.dirname(f.binding.artifactRoot),"escape");fs.symlinkSync(outside,link,process.platform==="win32"?"junction":"dir");
        assert.throws(()=>validateVerificationRecoveryBinding({...f.binding,artifactRoot:link},f.root),/path_mismatch|realpath_mismatch/);
    }finally{f.cleanup();}
});
