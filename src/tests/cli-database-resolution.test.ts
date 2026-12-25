import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getDatabasePath } from "../db/database.js";

test("research pipeline CLIs use the canonical data database resolver",()=>{
    assert.equal(getDatabasePath(),path.resolve(process.cwd(),"data","harness.db"));
    for(const file of ["pipeline-research.ts","pipeline-research-validation.ts","research-discover.ts"]){
        const source=fs.readFileSync(path.resolve(process.cwd(),"src","cli",file),"utf8");
        assert.match(source,/openDatabase/);
        assert.doesNotMatch(source,/new Database\s*\(/);
        assert.doesNotMatch(source,/HARNESS_DB\s*\?\?\s*["']harness\.db/);
    }
});
