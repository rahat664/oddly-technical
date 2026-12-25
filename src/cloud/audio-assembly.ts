export function chunkNarration(text:string,limit=200):string[]{
 if(!Number.isInteger(limit)||limit<1||limit>200||!text.trim()||text.length>4000)throw new Error("invalid_narration");
 const chunks:string[]=[];let current="";
 for(const word of text.trim().split(/\s+/u)){
 if(Array.from(word).length>limit)throw new Error("oversized_word");
 const next=current?current+" "+word:word;
 if(Array.from(next).length>limit){chunks.push(current);current=word;}else current=next;
 }
 if(current)chunks.push(current);return chunks;
}
export function assemblePcmWav(parts:readonly Uint8Array[]):Buffer{
 if(!parts.length||parts.length>40)throw new Error("invalid_audio_parts");
 const data:Buffer[]=[];let rate=0,total=0;
 for(const part of parts){const b=Buffer.from(part);
 if(b.length<44||b.toString("ascii",0,4)!=="RIFF"||b.toString("ascii",8,16)!=="WAVEfmt "||b.readUInt32LE(4)!==b.length-8||b.readUInt32LE(16)!==16||b.readUInt16LE(20)!==1||b.readUInt16LE(22)!==1||b.readUInt16LE(34)!==16||b.toString("ascii",36,40)!=="data"||b.readUInt32LE(40)!==b.length-44||(b.length-44)%2!==0||b.length===44)throw new Error("unsupported_pcm_wav");
 const r=b.readUInt32LE(24);if(r<8000||r>48000||b.readUInt32LE(28)!==r*2||b.readUInt16LE(32)!==2||(rate&&rate!==r))throw new Error("audio_format_mismatch");
 rate=r;total+=b.length-44;if(total>12000000)throw new Error("audio_size_limit");data.push(b.subarray(44));
 }
 const header=Buffer.from(parts[0]!).subarray(0,44);header.writeUInt32LE(total+36,4);header.writeUInt32LE(total,40);
 return Buffer.concat([header,...data]);
}
