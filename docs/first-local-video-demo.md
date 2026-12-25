# First local video demo

**NON-PRODUCTION TEST FIXTURE — NOT HUMAN APPROVED — NOT FOR PUBLISHING**

From `D:\OddlyTechnical\harness`, run:

```powershell
pnpm exec tsx src/cli/demo-first-video.ts --output-dir data/demo/first-video
```

This command reads the completed five-claim QR Code validation and source from the historical isolated database in read-only mode. It does not create a script attempt, change an approval, or write to any production database. All output stays under `data/demo`.

The demo uses the local Kokoro bridge for narration, local Whisper for transcription and phrase timing, the existing QR-style SVG/PNG renderer for scene frames and visible captions, and FFmpeg for the H.264/AAC MP4. The QR matrix is an illustration, not an encoded or scannable QR Code. `captions.srt` is also saved beside the MP4.

The command verifies the source and validation hashes, narration duration, voice transcription, encoded streams, full video decode, audio level, frame content, and distinct scene frames. It writes `qa-report.json` and `voice-qa.json`. If a downstream component fails, completed audio, transcription, and frames remain in the demo directory. A rerun can reuse verified audio and Whisper captions; use a new directory inside `data/demo` if the narration fixture changes.

Production voice, render, and publishing stages still require their normal persisted approvals and lineage. This command is only an isolated media demonstration.
