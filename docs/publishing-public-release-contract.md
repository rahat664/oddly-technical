# Public release contract

Public provider writes remain disabled in Harness. Operator approvals and release reservations are evidence only; they do not call provider write endpoints.

## YouTube

The API uses `videos.update` with the `status` part. Google documents `https://www.googleapis.com/auth/youtube.force-ssl` as an accepted scope. Because update replaces mutable properties represented by the selected part, a future executor must first fetch the exact video, validate its channel and PRIVATE visibility, construct the complete supported mutable status object, and preserve audience and other status settings while changing only `containsSyntheticMedia` to `true`. The pure request builder is intentionally not connected to a provider transport. Follow-up `videos.list` must positively return the exact video, channel, PRIVATE visibility, audience setting, and synthetic-media flag before any later release could be considered.

The current video's API disclosure field is absent. The owner's Studio report is stored separately and does not satisfy this API gate. Its AMBIGUOUS, non-publishable classification remains blocked; no release intent can turn that state into a publishable delivery.

## Facebook Reels

Meta's official Facebook API Postman collection documents the Reel flow as start, transfer, and finish, and shows `video_state` choices `DRAFT`, `SCHEDULED`, and `PUBLISHED` on the finish operation. That supports choosing `PUBLISHED` only at the initial finish of a newly uploaded Reel after explicit authorization. It does not establish a transition operation for an already-finished DRAFT Reel, so Harness does not repeat finish for the existing Reel. The collection does not establish the scheduled-time parameter contract for the configured integration; `SCHEDULED` remains unsupported until validated against the applicable current version documentation and account behavior.

## Shared release foundation

Release intents bind job, platform, destination, remote media, artifact hash, reviewed metadata, and content mode. The audit-backed reservation/outcome contract provides single-flight intent and terminal/ambiguous reconciliation records. No provider release adapter is registered, the public-policy setting remains disabled, and no unattended scheduler invokes this contract. The content-mode binding supports standalone Shorts, long-form documentaries, and repurposed Shorts without changing generation stages.

## References

- [YouTube videos.update](https://developers.google.com/youtube/v3/docs/videos/update)
- [YouTube OAuth scopes](https://developers.google.com/identity/protocols/oauth2/scopes#youtube)
- [Google OAuth incremental authorization](https://developers.google.com/identity/protocols/oauth2/web-server#incrementalAuth)
- [Meta Facebook API Postman collection](https://www.postman.com/meta/facebook/documentation/r56bjfd/facebook-api)
