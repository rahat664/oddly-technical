import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const PolicySchema = z
  .object({
    render_engine: z
      .object({
        hardware_acceleration: z
          .object({
            preferred_encoder: z.object({ ffmpeg_encoder: z.string() }),
            fallback_encoder: z.object({ ffmpeg_encoder: z.string() }),
          })
          ,
      })
      ,
    codec_strategy: z
      .object({
        final_distribution: z
          .object({
            video: z.object({ pixel_format: z.string() }),
            audio: z
              .object({
                channels: z.number().int(),
                sample_rate_hz: z.number().int(),
              })
              ,
            fast_start: z.object({ enabled: z.boolean() }),
          })
          ,
      })
      ,
    shorts_master: z
      .object({
        canvas: z
          .object({
            width: z.number().int(),
            height: z.number().int(),
            aspect_ratio: z.string(),
            safe_area_px: z.number().int().nonnegative(),
            top_safe_area_px: z.number().int().nonnegative(),
            side_safe_area_px: z.number().int().nonnegative(),
            bottom_ui_safe_area_px: z.number().int().nonnegative(),
          })
          ,
        frame_rate: z.object({ default_fps: z.number().int() }),
      })
        ,
    encoding: z
      .object({
        H264: z
          .object({
            software: z
              .object({
                preferred_preset: z.string(),
                preferred_CRF: z.number(),
              })
              ,
          })
          ,
      })
      ,
  })
  ;
export interface RenderPolicy {
  width: number;
  height: number;
  aspectRatio: "9:16";
  fps: 30;
  safeAreaPx: number;
  topSafeAreaPx: number;
  sideSafeAreaPx: number;
  bottomUiSafeAreaPx: number;
  preferredEncoder: string;
  fallbackEncoder: string;
  pixelFormat: string;
  audioChannels: number;
  audioSampleRateHz: number;
  audioBitrate: string;
  crf: number;
  preset: string;
  faststart: boolean;
  ffmpegTimeoutMs: number;
}
export function loadRenderPolicy(): RenderPolicy {
  const raw = PolicySchema.parse(
    parse(
      fs.readFileSync(
        path.resolve(process.cwd(), "config", "render-policy.yaml"),
        "utf8",
      ),
    ),
  );
  const policy: RenderPolicy = {
    width: raw.shorts_master.canvas.width,
    height: raw.shorts_master.canvas.height,
    aspectRatio: "9:16",
    fps: 30,
    safeAreaPx: raw.shorts_master.canvas.safe_area_px,
    topSafeAreaPx: raw.shorts_master.canvas.top_safe_area_px,
    sideSafeAreaPx: raw.shorts_master.canvas.side_safe_area_px,
    bottomUiSafeAreaPx: raw.shorts_master.canvas.bottom_ui_safe_area_px,
    preferredEncoder:
      raw.render_engine.hardware_acceleration.preferred_encoder.ffmpeg_encoder,
    fallbackEncoder:
      raw.render_engine.hardware_acceleration.fallback_encoder.ffmpeg_encoder,
    pixelFormat: raw.codec_strategy.final_distribution.video.pixel_format,
    audioChannels: raw.codec_strategy.final_distribution.audio.channels,
    audioSampleRateHz:
      raw.codec_strategy.final_distribution.audio.sample_rate_hz,
    audioBitrate: "192k",
    crf: raw.encoding.H264.software.preferred_CRF,
    preset: raw.encoding.H264.software.preferred_preset,
    faststart: raw.codec_strategy.final_distribution.fast_start.enabled,
    ffmpegTimeoutMs: 120_000,
  };
  if (
    policy.width !== 1080 ||
    policy.height !== 1920 ||
    policy.fps !== 30 ||
    policy.aspectRatio !== "9:16"
  )
    throw new Error(
      "Render policy conflicts with the validated short-video contract",
    );
  return policy;
}
