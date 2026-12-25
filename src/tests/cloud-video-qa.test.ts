import {test} from "node:test";
import assert from "node:assert/strict";
import {inspectVideo} from "../cloud/video-qa.js";
const fixture={streams:[{codec_type:"video",codec_name:"h264",width:1080,height:1920,pix_fmt:"yuv420p",avg_frame_rate:"30/1",duration:"45"},{codec_type:"audio",codec_name:"aac",duration:"45"}],format:{duration:"45",size:"1000000"}};
test("valid media passes technical QA but cannot publish",()=>{const r=inspectVideo(fixture);assert.equal(r.passed,true);assert.equal(r.publishAllowed,false);});
test("reject wrong resolution missing audio and duration mismatch",()=>{assert.equal(inspectVideo({...fixture,streams:[{...fixture.streams[0],width:720},fixture.streams[1]]}).passed,false);assert.equal(inspectVideo({...fixture,streams:fixture.streams.slice(0,1)}).passed,false);assert.equal(inspectVideo({...fixture,streams:[fixture.streams[0],{...fixture.streams[1],duration:"40"}]}).passed,false);});
