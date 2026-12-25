import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const require=createRequire(path.join(root,'package.json'));
const tsxCli=require.resolve('tsx/cli');
const viteCli=path.resolve(path.dirname(require.resolve('vite')),'../..','bin/vite.js');
const stateRoot=()=>path.join(process.env.LOCALAPPDATA??process.env.TEMP??root,'OddlyTechnical','Harness','DesktopLauncher');
const logPath=()=>path.join(stateRoot(),'startup.jsonl');
const MAX_LOG=1_000_000;
function rotateLog(){try{if(fs.statSync(logPath()).size<MAX_LOG)return;for(let i=3;i>=1;i--){const from=i===1?logPath():`${logPath()}.${i-1}`,to=`${logPath()}.${i}`;if(fs.existsSync(to))fs.unlinkSync(to);if(fs.existsSync(from))fs.renameSync(from,to);}}catch{}}
function log(event,details={}){const safe=Object.fromEntries(Object.entries(details).filter(([key])=>!/token|secret|password|credential|keymaterial|authorization/i.test(key)));const row=JSON.stringify({at:new Date().toISOString(),event,...safe,publicExecution:'DISABLED',scheduler:'NOT_STARTED'});try{fs.mkdirSync(stateRoot(),{recursive:true});rotateLog();fs.appendFileSync(logPath(),`${row}\n`,'utf8');}catch{}process.stdout.write(`${row}\n`);}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function classifyListener({listening,owned,healthy,stale=false}){if(!listening)return'launch';if(!owned)return'blocked_unrelated_listener';if(stale)return'blocked_stale_owned_listener';if(!healthy)return'blocked_unhealthy_owned_listener';return'reuse';}
export function buildLaunchPlan(services){return Object.entries(services).map(([name,state])=>({name,action:classifyListener(state)}));}
export function validateShortcutPaths({repositoryRoot,scriptPath,desktopPath}){const rootPath=path.resolve(repositoryRoot),script=path.resolve(scriptPath),desktop=path.resolve(desktopPath);const rel=path.relative(rootPath,script);if(!rel||rel.startsWith('..')||path.isAbsolute(rel))throw new Error('shortcut_target_outside_repository');if(!path.isAbsolute(desktop))throw new Error('desktop_path_not_absolute');return{target:script,desktop};}
function powershellJson(command){const result=spawnSync(process.env.SystemRoot?path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'):'powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{encoding:'utf8',windowsHide:true,timeout:10000});if(result.status!==0)throw new Error('listener_inspection_failed');const text=(result.stdout??'').trim();if(!text)return[];const value=JSON.parse(text);return Array.isArray(value)?value:[value];}
function listeners(port){const command=`$rows=@(Get-NetTCPConnection -State Listen -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | ForEach-Object { $p=Get-CimInstance Win32_Process -Filter (\"ProcessId=$($_.OwningProcess)\") -ErrorAction SilentlyContinue; [pscustomobject]@{pid=$_.OwningProcess;address=$_.LocalAddress;exe=$p.ExecutablePath;cmd=$p.CommandLine} }); ConvertTo-Json -InputObject $rows -Compress`;return powershellJson(command);}
function pathHasRoot(value){return typeof value==='string'&&value.toLowerCase().includes(root.toLowerCase());}
function listenerOwned(name,items,config){if(!items.length)return false;return items.every(item=>{
  if(name==='llm'){const expected=String(config.llm.executablePath).toLowerCase().replaceAll('/','\\');return typeof item.cmd==='string'&&item.cmd.toLowerCase().replaceAll('/','\\').includes(expected);}
  if(name==='api'&&typeof item.cmd==='string'&&item.cmd.toLowerCase().includes('src/operator/api/server.ts'))return true;
  if(name==='web'&&typeof item.cmd==='string'&&item.cmd.toLowerCase().includes('vite')&&item.cmd.includes(String(config.operator.webPort)))return true;
  return pathHasRoot(item.cmd)||pathHasRoot(item.exe);
});}
async function http(url,timeoutMs=1800){try{const response=await fetch(url,{signal:AbortSignal.timeout(timeoutMs),redirect:'manual'});return response;}catch{return null;}}
export function apiRuntimeCompatible(body,contract){return Boolean(body?.ok===true&&body.buildId===contract?.buildId&&Array.isArray(body.capabilities)&&contract.requiredCapabilities.every(value=>body.capabilities.includes(value))&&body.shutdown==='current-user-pipe-ready');}
async function apiContractStatus(config){const r=await http(`http://127.0.0.1:${config.operator.apiPort}/api/health`);if(!r?.ok)return{healthy:false,stale:false};try{const body=await r.json();const healthy=apiRuntimeCompatible(body,config.apiContract);return{healthy,stale:body.ok===true&&!healthy,buildId:typeof body.buildId==='string'?body.buildId:null};}catch{return{healthy:false,stale:true,buildId:null};}}
async function serviceHealth(name,config){
  if(name==='api')return(await apiContractStatus(config)).healthy;
  if(name==='web'){const r=await http(`http://127.0.0.1:${config.operator.webPort}/`);if(!r?.ok)return false;const body=await r.text();return body.includes('id="root"')&&body.includes('Oddly Technical');}
  if(name==='llm'){const r=await http(`http://${config.llm.host}:${config.llm.port}/v1/models`);if(!r?.ok)return false;try{return(await r.json()).data?.some(model=>model.id===config.llm.modelAlias)===true;}catch{return false;}}
  return false;
}
function loadConfig(){const result=spawnSync(process.execPath,[tsxCli,'src/cli/harness-desktop-config.ts'],{cwd:root,encoding:'utf8',windowsHide:true,timeout:30000,env:process.env});if(result.status!==0)throw new Error('launcher_configuration_invalid');try{return JSON.parse(result.stdout.trim());}catch{throw new Error('launcher_configuration_output_invalid');}}
function startDetached(args,name){const child=spawn(process.execPath,args,{cwd:root,detached:true,windowsHide:true,stdio:'ignore',env:{...process.env}});if(!child.pid)throw new Error(`${name}_process_start_failed`);child.unref();log('service_start_requested',{service:name,pid:child.pid});return child.pid;}
async function waitReady(name,config,timeoutMs){const until=Date.now()+timeoutMs;while(Date.now()<until){const items=listeners(name==='api'?config.operator.apiPort:name==='web'?config.operator.webPort:config.llm.port);if(items.length&&listenerOwned(name,items,config)&&await serviceHealth(name,config)){log('service_ready',{service:name,pid:items[0].pid});return items[0].pid;}await delay(1000);}throw new Error(`${name}_readiness_timeout`);}
async function ensure(name,port,config,command){let owners=listeners(port);const owned=listenerOwned(name,owners,config);let health=owners.length?await serviceHealth(name,config):false;const apiStatus=name==='api'&&owners.length&&owned?await apiContractStatus(config):null;let action=classifyListener({listening:owners.length>0,owned,healthy:health,stale:apiStatus?.stale===true});if(action==='reuse'){log('service_reused',{service:name,pid:owners[0].pid});return{pid:owners[0].pid,started:false};}if(action.startsWith('blocked')){if(apiStatus?.stale)log('stale_api_requires_controlled_replacement',{pid:owners[0]?.pid,runtimeBuildId:apiStatus.buildId,expectedBuildId:config.apiContract.buildId,action:'use_current_user_shutdown_pipe_when_available; legacy instance requires separate operator authorization'});throw new Error(`${name}_${action}`);}startDetached(command,name);return{pid:await waitReady(name,config,name==='llm'?180000:60000),started:true};}
async function localSearchHealth(config){if(config.research.provider!=='searxng'||!config.research.localSearxng)return{configured:false,healthy:null};const url=config.research.endpointOrigin;if(!url)return{configured:true,healthy:false};const response=await http(url,2000);return{configured:true,healthy:Boolean(response)};}
function acquireStartupLock(){const file=path.join(stateRoot(),'startup.lock');fs.mkdirSync(stateRoot(),{recursive:true});for(let pass=0;pass<2;pass++){try{const fd=fs.openSync(file,'wx');fs.writeFileSync(fd,JSON.stringify({pid:process.pid,at:new Date().toISOString()}));fs.closeSync(fd);return file;}catch(error){if(error?.code!=='EEXIST')throw error;let prior;try{prior=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new Error('startup_lock_unreadable_manual_review_required');}let alive=false;try{process.kill(prior.pid,0);alive=true;}catch{}if(alive)throw new Error('harness_startup_already_in_progress');fs.unlinkSync(file);}}throw new Error('harness_startup_lock_failed');}
async function main(){if(process.platform!=='win32')throw new Error('desktop_launcher_requires_windows');const lock=acquireStartupLock();try{const config=loadConfig();if(!fs.existsSync(tsxCli)||!fs.existsSync(viteCli))throw new Error('repository_launch_dependencies_missing');if(!Number.isInteger(config.operator.apiPort)||!Number.isInteger(config.llm.port))throw new Error('launcher_port_configuration_invalid');
  if(!config.llm.executableAvailable)throw new Error('configured_llm_executable_missing');if(!config.llm.modelAvailable)throw new Error('configured_llm_model_missing');
  const llm=await ensure('llm',config.llm.port,config,[tsxCli,'src/cli/llm-start.ts']);
  const api=await ensure('api',config.operator.apiPort,config,[tsxCli,'src/operator/api/server.ts']);
  const web=await ensure('web',config.operator.webPort,config,[viteCli,'--host','127.0.0.1','--port',String(config.operator.webPort)]);
  const search=await localSearchHealth(config);if(search.configured&&!search.healthy)log('dependency_unavailable',{dependency:'local_research_search',reason:'configured_searxng_not_ready'});
  if(api.started&&!process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY)log('optional_provider_credentials_unavailable',{reason:'publishing_key_not_in_current_user_environment',dashboardUnaffected:true});
  const manifest={at:new Date().toISOString(),repositoryRoot:root,processes:{llm,api,web},ports:{llm:config.llm.port,api:config.operator.apiPort,web:config.operator.webPort},scheduler:'NOT_STARTED',publicExecution:'DISABLED'};
  fs.mkdirSync(stateRoot(),{recursive:true});fs.writeFileSync(path.join(stateRoot(),'last-start.json'),JSON.stringify(manifest,null,2),'utf8');log('harness_ready',{apiPid:api.pid,webPid:web.pid,llmPid:llm.pid,researchSearch:search.healthy?'ready':search.configured?'unavailable':'not_configured'});
  process.stdout.write(JSON.stringify({ok:true,dashboard:`http://127.0.0.1:${config.operator.webPort}`,logPath:logPath(),searchWarning:search.configured&&!search.healthy}));
  }finally{try{fs.unlinkSync(lock);}catch{}}
}
if(process.argv.includes('--self-test')){
  const assert=(condition,code)=>{if(!condition)throw new Error(code);};
  assert(classifyListener({listening:false,owned:false,healthy:false})==='launch','first_launch_plan_failed');
  assert(classifyListener({listening:true,owned:true,healthy:true})==='reuse','second_launch_reuse_failed');
  const plan=buildLaunchPlan({api:{listening:true,owned:true,healthy:true},web:{listening:false,owned:false,healthy:false},llm:{listening:true,owned:true,healthy:true}});assert(plan.filter(item=>item.action==='launch').length===1,'partial_start_plan_failed');
  assert(classifyListener({listening:true,owned:false,healthy:false})==='blocked_unrelated_listener','unrelated_listener_must_block');
  assert(classifyListener({listening:true,owned:true,healthy:false})==='blocked_unhealthy_owned_listener','unhealthy_owned_listener_must_block');
  assert(classifyListener({listening:true,owned:true,healthy:false,stale:true})==='blocked_stale_owned_listener','stale_owned_api_must_block');
  const contract={buildId:'runtime-v1',requiredCapabilities:['route-v1','shutdown-v1']};assert(apiRuntimeCompatible({ok:true,buildId:'runtime-v1',capabilities:['route-v1','shutdown-v1'],shutdown:'current-user-pipe-ready'},contract),'current_api_contract_must_pass');assert(!apiRuntimeCompatible({ok:true},contract),'legacy_health_must_not_pass_as_current');assert(!apiRuntimeCompatible({ok:true,buildId:'runtime-v1',capabilities:['route-v1'],shutdown:'current-user-pipe-ready'},contract),'missing_route_capability_must_fail');
  assert(validateShortcutPaths({repositoryRoot:root,scriptPath:path.join(root,'scripts','start-harness.ps1'),desktopPath:path.join(root,'Desktop')}).target.endsWith('start-harness.ps1'),'shortcut_target_check_failed');
  let rejected=false;try{validateShortcutPaths({repositoryRoot:root,scriptPath:path.resolve(root,'..','outside.ps1'),desktopPath:path.join(root,'Desktop')});}catch{rejected=true;}assert(rejected,'outside_shortcut_target_must_reject');
  process.stdout.write('desktop_launcher_self_test=PASS\n');
}else main().catch(error=>{const reason=error instanceof Error?error.message:'launcher_failed';log('harness_start_blocked',{reason});process.stdout.write(JSON.stringify({ok:false,reason,logPath:logPath()}));process.exitCode=1;});
