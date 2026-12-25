import { z } from "zod";

export const SceneMotionPolicySchema = z.enum(["none", "fade_in", "slide_in"]);
export type SceneMotionPolicy = z.infer<typeof SceneMotionPolicySchema>;

// Historical asset plans used these two natural-language spellings. Accept
// only these explicit aliases at persisted-data boundaries; new plans use the
// canonical values above.
export const StoredSceneMotionSchema = z.enum([
  "none",
  "fade_in",
  "slide_in",
  "fade in",
  "slide in",
  "fade-in",
  "slide-in",
]);

export function normalizeSceneMotionPolicy(value: string): SceneMotionPolicy {
  switch (value.trim().toLowerCase()) {
    case "none": return "none";
    case "fade_in":
    case "fade-in":
    case "fade in": return "fade_in";
    case "slide_in":
    case "slide-in":
    case "slide in": return "slide_in";
    default: throw new Error(`Unsupported render motion policy: ${value}`);
  }
}
