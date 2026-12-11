"""Transcribe 16 kHz mono 16-bit PCM from stdin with mlx-whisper; print segments as JSON.

Usage: .venv/bin/python whisper_worker.py MODEL_REPO [LANGUAGE_CODE] < audio.pcm
"""
import json
import sys

import numpy as np
try:
    import mlx_whisper
except ImportError:   # Windows/Linux: faster-whisper
    mlx_whisper = None

repo = sys.argv[1]
lang = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None
audio = np.frombuffer(sys.stdin.buffer.read(), dtype=np.int16).astype(np.float32) / 32768.0
# condition_on_previous_text=False stops one bad passage from derailing the rest (common on low-resource languages)
if mlx_whisper:
    res = mlx_whisper.transcribe(audio, path_or_hf_repo=repo, language=lang, condition_on_previous_text=False, verbose=None)
else:
    from faster_whisper import WhisperModel
    name = repo.split('/')[-1].replace('-mlx', '').replace('whisper-', '')   # mlx-community/whisper-large-v3-mlx -> large-v3
    segs, _ = WhisperModel(name, compute_type='int8').transcribe(audio, language=lang, condition_on_previous_text=False)
    res = {'segments': [{'start': g.start, 'end': g.end, 'text': g.text} for g in segs]}
print(json.dumps([{"start": s["start"], "end": s["end"], "text": s["text"].strip()} for s in res["segments"] if s["text"].strip()]))
