import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {z} from "zod";
const exec=promisify(execFile);
const uuid=z.string().uuid();
const stage=z.enum(["evidence","draft","media"]);
const checkpoint=z.object({stage,payload:z.unknown(),hash:z.string().regex(/^[a-f0-9]{64}$/),approved:z.boolean()}).strict();
export function recoveryDecision(input:unknown){
 const rows=z.array(checkpoint).max(3).parse(input);
 if(new Set(rows.map(r=>r.stage)).size!==rows.length)throw new Error("duplicate_checkpoint");
 for(const s of ["evidence","draft","media"] as const){
 const r=rows.find(x=>x.stage===s);
 if(!r)return {action:"execute" as const,stage:s};
 if(!r.approved)return {action:"hold" as const,stage:s};
 }
 return {action:"hold" as const,stage:"publishing_disabled" as const};
}
export class RuntimeState{
 constructor(private readonly job:string,private readonly owner:string){uuid.parse(job);uuid.parse(owner);}
 private async query(expression:string){
 if(process.env.PGSSLMODE!=="verify-full"||!process.env.PGSSLROOTCERT||!process.env.PGHOST||!process.env.PGUSER||!process.env.PGPASSWORD)throw new Error("secure_db_required");
 try{const {stdout}=await exec("psql",["-X","-w","-At","-v","ON_ERROR_STOP=1","-c","select "+expression],{timeout:15000,maxBuffer:1048576,env:{...process.env,PGCONNECT_TIMEOUT:"10"}});return stdout.trim();}catch{throw new Error("state_database_unavailable");}
 }
 private args(){return "'"+this.job+"'::uuid,'"+this.owner+"'::uuid";}
 async read(){const raw=await this.query("oddly_cloud.read_checkpoints("+this.args()+")");if(!raw)throw new Error("lease_denied");return z.array(checkpoint).max(3).parse(JSON.parse(raw));}
 async save(s:z.infer<typeof stage>,payload:unknown){stage.parse(s);const json=JSON.stringify(payload);if(!json||Buffer.byteLength(json)>262144)throw new Error("checkpoint_size");const hex=Buffer.from(json).toString("hex");const result=await this.query("oddly_cloud.save_checkpoint("+this.args()+",'"+s+"',convert_from(decode('"+hex+"','hex'),'UTF8')::jsonb)");if(!/^[a-f0-9]{64}$/.test(result))throw new Error("checkpoint_denied");return result;}
 async draftPart<T>(hash:string,part:string,produce:()=>Promise<T>):Promise<T>{
   z.string().regex(/^[a-f0-9]{64}$/).parse(hash);
   z.enum(["script","review","visuals","metadata"]).parse(part);
   const call=async(value:string)=>{
     const raw=await this.query("oddly_cloud.draft_part("+this.args()+",'"+hash+"','"+part+"',"+value+")");
     if(!raw)throw Error("draft_part_denied");
     return JSON.parse(raw) as T|null;
   };
   const prior=await call("NULL");
   if(prior!==null)return prior;
   const value=await produce();
   const bytes=Buffer.from(JSON.stringify(value));
   if(bytes.length>32768)throw Error("draft_part_size");
   const saved=await call("convert_from(decode('"+bytes.toString("hex")+"','hex'),'UTF8')::jsonb");
   if(saved===null)throw Error("draft_part_missing");
   return saved;
 }
 async reserveVoice(hash:string,digest:string){
   if(![hash,digest].every(v=>/^[a-f0-9]{64}$/.test(v)))return false;
   return await this.query("oddly_cloud.reserve_voice("+this.args()+",'"+hash+"','"+digest+"')")==="t";
 }
 async renew(){if(await this.query("oddly_cloud.renew_lease("+this.args()+")")!=="t")throw new Error("lease_denied");}
 async pause(){if(await this.query("oddly_cloud.finish_job("+this.args()+",'paused')")!=="t")throw new Error("pause_denied");}
}
