import {test} from "node:test";
import assert from "node:assert/strict";
import {chunkNarration,assemblePcmWav} from "../cloud/audio-assembly.js";
import {renderScene} from "../cloud/svg-renderer.js";
import {videoRenderArgs} from "../cloud/video-editor.js";
function wav(){const b=Buffer.alloc(48);b.write("RIFF");b.writeUInt32LE(40,4);b.write("WAVEfmt ",8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(24000,24);b.writeUInt32LE(48000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write("data",36);b.writeUInt32LE(4,40);return b;}
test("chunks preserve words and character budget",()=>{const s="Example words ".repeat(30).trim();const c=chunkNarration(s);assert.equal(c.join(" "),s);assert.ok(c.every(x=>x.length<=200));});
test("assemble compatible PCM and reject malformed audio",()=>{const b=assemblePcmWav([wav(),wav()]);assert.equal(b.length,52);assert.equal(b.readUInt32LE(40),8);assert.throws(()=>assemblePcmWav([Buffer.alloc(44)]));});
test("SVG escapes untrusted caption",()=>{const s=renderScene({kind:"diagram",caption:"<script> & test"});assert.ok(s.includes("&lt;script&gt;"));assert.ok(!s.includes("<script>"));});
test("video timeline enforces duration and fixed output",()=>{const a=videoRenderArgs(3,[15,15,15]);assert.equal(a.at(-1),"short.mp4");assert.throws(()=>videoRenderArgs(3,[1,1,1]));});
