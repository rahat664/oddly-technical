export type VoiceProvider={name:string;synthesize(text:string,signal:AbortSignal):Promise<Uint8Array>};
export type VoiceAdmission=(provider:string,characters:number)=>Promise<boolean>;
export async function generateVoice(provider:VoiceProvider,narration:string,admit:VoiceAdmission,approval:{draftApproved:boolean;freeTierQualified:boolean}){
 if(!approval.draftApproved||!approval.freeTierQualified||!narration.trim()||narration.length>4000)throw new Error("voice_not_authorized");
 if(!(await admit(provider.name,narration.length)))throw new Error("voice_quota_unavailable");
 const bytes=Buffer.from(await provider.synthesize(narration,AbortSignal.timeout(30000)));
 if(bytes.length<44||bytes.length>12_000_000||bytes.toString("ascii",0,4)!=="RIFF"||bytes.toString("ascii",8,12)!=="WAVE"||bytes.readUInt32LE(4)!==bytes.length-8)throw new Error("invalid_voice_wav");
 return {bytes,status:"audio_requires_qa" as const,publishAllowed:false as const};
}
