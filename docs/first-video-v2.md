# First local video visual upgrade

Rebuild the upgraded, non-production QR Code Short locally from the checked-in demo inputs:

```powershell
pnpm exec tsx src/cli/upgrade-first-video.ts
```

The command reads, but does not overwrite, `data/demo/first-video/first-video.mp4`, its existing narration WAV, Whisper timing captions, and the not-approved fixture marker. It writes the upgraded MP4, six scene illustrations, normalized narration copy, styled captions, contact sheet, storyboard, and QA report under `data/demo/first-video-v2/`.

All diagrams are locally generated schematics. The QR-like matrix is deliberately illustrative and is not a scannable code or a scan-success demonstration. The four level labels are L, M, Q, and H; the visual gives no percentages or comparative guarantees. The Reed–Solomon panel shows only the source-supported idea of code added to original data.

The render uses FFmpeg two-pass loudness normalization targeting -16 LUFS integrated and -1.5 dB true peak, subtle per-scene camera motion, a damage highlight, sequential level-card highlights, short dissolves, and Whisper-timed mobile captions. The script runs full FFmpeg decode, stream/duration checks, representative-frame diversity checks, and integrated loudness/true-peak measurement before writing `qa-report.json`.

This remains a NON-PRODUCTION TEST FIXTURE, NOT HUMAN APPROVED, and NOT FOR PUBLISHING. It does not create or modify a production job, approval, or database.
