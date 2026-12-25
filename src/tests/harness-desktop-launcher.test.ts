import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";

test("Windows desktop launcher plans first, second, partial and unrelated-listener starts safely",()=>{
 const script=path.resolve("scripts/harness-desktop-launcher.mjs");
 const result=spawnSync(process.execPath,[script,"--self-test"],{encoding:"utf8",timeout:10000});
 assert.equal(result.status,0,result.stderr||result.stdout);
 assert.match(result.stdout,/desktop_launcher_self_test=PASS/u);
});

test("desktop launcher config is derived from repository runtime and never returns secrets",()=>{
 const require=createRequire(path.join(process.cwd(),"package.json"));const tsxCli=require.resolve("tsx/cli");
 const result=spawnSync(process.execPath,[tsxCli,"src/cli/harness-desktop-config.ts"],{encoding:"utf8",timeout:30000,cwd:process.cwd()});
 assert.equal(result.status,0,result.stderr||"desktop config command failed");
 const config=JSON.parse(result.stdout);
 assert.equal(config.operator.apiPort,Number(process.env.OPERATOR_PORT??4310));
 assert.equal(config.operator.webPort,5173);
 assert.ok(Number.isInteger(config.llm.port));
 assert.equal(config.scheduler.started,false);assert.equal(config.scheduler.publicExecution,false);
 assert.equal(Object.keys(config).some(key=>/secret|token|password/i.test(key)),false);
});
