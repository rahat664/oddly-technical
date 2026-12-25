import {z} from "zod";
const schema=z.object({streams:z.array(z.object({codec_type:z.string(),codec_name:z.string().optional(),width:z.number().optional(),height:z.number().optional(),pix_fmt:z.string().optional(),avg_frame_rate:z.string().optional(),duration:z.string().optional()})),format:z.object({duration:z.string(),size:z.string()})});
export function inspectVideo(value:unknown){
 const p=schema.parse(value);const v=p.streams.filter(s=>s.codec_type==="video");const a=p.streams.filter(s=>s.codec_type==="audio");const d=Number(p.format.duration),size=Number(p.format.size);
 const vd=Number(v[0]?.duration),ad=Number(a[0]?.duration);
 const passed=v.length===1&&a.length===1&&p.streams.length===2&&v[0]?.codec_name==="h264"&&v[0]?.width===1080&&v[0]?.height===1920&&v[0]?.pix_fmt==="yuv420p"&&v[0]?.avg_frame_rate==="30/1"&&a[0]?.codec_name==="aac"&&Number.isFinite(d)&&d>=45&&d<=60.1&&Number.isFinite(vd)&&Number.isFinite(ad)&&Math.abs(vd-ad)<=0.15&&Math.abs(vd-d)<=0.15&&Number.isFinite(size)&&size>0&&size<=100_000_000;
 return {passed,duration:d,size,publishAllowed:false as const};
}
