import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';

test('publishing vault uses DACL-only APIs and fails closed under a restricted Windows user',{skip:process.platform!=='win32',timeout:60_000},()=>{
    const executable=path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const result=spawnSync(executable,['-NoProfile','-NonInteractive','-File','scripts/test-publishing-vault-acl.ps1'],{cwd:process.cwd(),encoding:'utf8',windowsHide:true,timeout:55_000});
    assert.equal(result.status,0,`${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout,/vault_acl_checks=10/);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`,/acl-test-placeholder-not-real-credentials/);
});

test('recovery preserves existing app credentials and the scheduler loads the DPAPI vault for the worker identity',()=>{
    const recovery=fs.readFileSync(path.resolve('scripts/recover-publishing.ps1'),'utf8');
    const vault=fs.readFileSync(path.resolve('scripts/publishing-vault.ps1'),'utf8');
    const worker=fs.readFileSync(path.resolve('scripts/run-publishing-scheduler.ps1'),'utf8');
    assert.match(recovery,/ConfigureYouTube\s+-SkipExisting/u);
    assert.match(recovery,/ConfigureFacebook\s+-SkipExisting/u);
    assert.match(vault,/Existing YouTube app configuration preserved/u);
    assert.match(vault,/Existing Facebook app configuration preserved/u);
    assert.match(worker,/publishing-vault\.ps1/u);
    assert.match(worker,/-Action Load/u);
});
