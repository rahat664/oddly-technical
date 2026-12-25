import fs from "node:fs";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { loadDiscoveryConfig } from "../core/research-discovery-config.js";
import { OPERATOR_API_BUILD_ID, OPERATOR_API_REQUIRED_CAPABILITIES } from "../operator/api/runtime-contract.js";

const llm=loadLlmRuntimeConfig();
const discovery=loadDiscoveryConfig();
process.stdout.write(JSON.stringify({
  llm:{host:llm.host,port:llm.port,modelAlias:llm.modelAlias,executablePath:llm.executablePath,executableAvailable:fs.existsSync(llm.executablePath),modelAvailable:fs.existsSync(llm.modelPath)},
  operator:{host:"127.0.0.1",apiPort:Number(process.env.OPERATOR_PORT??4310),webHost:"127.0.0.1",webPort:5173},
  apiContract:{buildId:OPERATOR_API_BUILD_ID,requiredCapabilities:OPERATOR_API_REQUIRED_CAPABILITIES},
  research:{provider:discovery.provider.kind,localSearxng:discovery.provider.kind==="searxng"&&new URL(discovery.provider.endpoint).hostname==="127.0.0.1",endpointOrigin:discovery.provider.kind==="searxng"?new URL(discovery.provider.endpoint).origin:null},
  scheduler:{started:false,publicExecution:false},
}));
