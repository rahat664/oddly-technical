import type { Artifact, FinalRender, Job, RenderAttempt, Stage } from "./api.js";

export function filterJobs(jobs: Job[], query: string): Job[] {
  const normalized=query.trim().toLocaleLowerCase();
  if(!normalized)return jobs;
  return jobs.filter(job=>[job.topic,job.brandId,job.status,job.currentStage??"",job.contentType].join(" ").toLocaleLowerCase().includes(normalized));
}
export function acceptedRenderAttempt(attempts: RenderAttempt[], finalRender: FinalRender|null): RenderAttempt|null {
  if(!finalRender?.resolved)return null;
  return attempts.find(attempt=>attempt.stageRunId===finalRender.renderStageRunId)??null;
}
/** Match retryCurrentStage's authoritative failed-run ordering: attempt DESC, then insertion rowid DESC. */
export function currentActionStageRun(stages: Stage[], jobStatus: string, currentStage: string|null): Stage|null {
  if (!currentStage) return null;
  const expectedStatus = jobStatus === "failed" ? "failed" : "running";
  return stages
    .filter(stage => stage.stage === currentStage && stage.status === expectedStatus)
    .sort((left, right) => right.attempt - left.attempt || right.rowid - left.rowid)[0] ?? null;
}
export function groupArtifacts(artifacts: Artifact[]): Record<string,Artifact[]> {
  return artifacts.reduce<Record<string,Artifact[]>>((groups,artifact)=>{(groups[artifact.stage]??=[]).push(artifact);return groups;},{});
}
