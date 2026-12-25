#!/usr/bin/env python3
import argparse, contextlib, json, importlib.metadata, pathlib, sys

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--text-file", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--voice", required=True)
    p.add_argument("--lang-code", required=True)
    p.add_argument("--speed", type=float, required=True)
    args = p.parse_args()
    try:
        with contextlib.redirect_stdout(sys.stderr):
            import numpy as np
            import soundfile as sf
            from kokoro import KPipeline
            text = pathlib.Path(args.text_file).read_text(encoding="utf-8")
            pipeline = KPipeline(lang_code=args.lang_code)
            chunks = []
            for _, _, audio in pipeline(text, voice=args.voice, speed=args.speed):
                if hasattr(audio, "detach"):
                    audio = audio.detach().cpu().numpy()
                chunks.append(np.asarray(audio).reshape(-1))
            if not chunks:
                raise RuntimeError("Kokoro produced no audio chunks")
            audio = np.concatenate(chunks)
            if audio.size == 0:
                raise RuntimeError("Kokoro produced empty audio")
            pathlib.Path(args.output).parent.mkdir(parents=True, exist_ok=True)
            sf.write(args.output, audio, 24000, subtype="PCM_16", format="WAV")
            package_version = importlib.metadata.version("kokoro")
            chunk_count = len(chunks)
        print("HARNESS_TTS_RESULT=" + json.dumps({"status":"ok", "packageVersion":package_version, "sampleRateHz":24000, "channels":1, "chunks":chunk_count}, separators=(",", ":")))
    except Exception as exc:
        print(f"Kokoro synthesis error: {exc}", file=sys.stderr)
        return 1
    return 0
if __name__ == "__main__":
    raise SystemExit(main())
