export type PublishingPlatform="youtube"|"facebook";
export type SelectableRevision={id:string;platform:PublishingPlatform;status:string;sourceArtifactId:string};
export type ReviewedSelection={platform:PublishingPlatform;revisionId:string;sourceArtifactId:string;byPlatform:Record<PublishingPlatform,string|null>};

/** Select only an immutable, server-reviewed revision; this is local UI state only. */
export function selectReviewedRevision(
  rows:SelectableRevision[],
  revisionId:string,
  previous:Record<PublishingPlatform,string|null>,
):ReviewedSelection {
  const revision=rows.find(row=>row.id===revisionId);
  if(!revision)throw new Error("metadata_revision_not_found");
  if(revision.status!=="reviewed")throw new Error("metadata_revision_not_reviewed");
  return {platform:revision.platform,revisionId:revision.id,sourceArtifactId:revision.sourceArtifactId,
    byPlatform:{...previous,[revision.platform]:revision.id}};
}
