const escapeXml=(s:string)=>s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]!));
export function renderScene(scene:{kind:"diagram"|"kinetic_text"|"abstract_geometry";caption:string}):string{
 if(!scene.caption.trim()||Array.from(scene.caption).length>80||/[\u0000-\u001f]/u.test(scene.caption))throw new Error("invalid_caption");
 const lines:string[]=[];let line="";
 for(const word of scene.caption.split(/\s+/)){if(Array.from(word).length>24)throw new Error("caption_word_too_long");if(Array.from(line+" "+word).length>24&&line){lines.push(line);line=word;}else line=line?line+" "+word:word;}if(line)lines.push(line);
 const art=scene.kind==="diagram"?'<g fill="none" stroke="#38bdf8" stroke-width="12"><rect x="390" y="360" width="300" height="160" rx="24"/><path d="M540 520V680M240 680H840M240 680V800M840 680V800"/><rect x="100" y="800" width="280" height="160" rx="24"/><rect x="700" y="800" width="280" height="160" rx="24"/></g>':scene.kind==="abstract_geometry"?'<g fill="none" stroke="#818cf8" stroke-width="10"><circle cx="540" cy="650" r="280"/><circle cx="540" cy="650" r="190"/><path d="M540 350L840 900H240Z"/></g>':'<path d="M180 800H900" stroke="#38bdf8" stroke-width="16"/>';
 return '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920" viewBox="0 0 1080 1920"><rect width="1080" height="1920" fill="#101c30"/>'+art+'<g fill="white" font-family="sans-serif" font-size="58" text-anchor="middle">'+lines.map((l,i)=>'<text x="540" y="'+(1200+i*78)+'">'+escapeXml(l)+'</text>').join("")+'</g></svg>';
}
