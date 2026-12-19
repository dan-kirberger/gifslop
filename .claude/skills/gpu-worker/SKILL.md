---
name: gpu-worker
description: Build, restart, health-check and smoke-test the gifslop GPU worker (SAM 2.1 following, Whisper captions, BiRefNet cutouts) in gpu/. Use when changing gpu/worker.py or gpu.py, or when GPU features fail.
---

# GPU worker

Runs on the GPU PC in Docker Desktop with `--gpus all` (`gpu/docker-compose.yml`, port
**8770**, token in `gpu/.env` → `GIFSLOP_GPU_TOKEN`). Base image is PyTorch with CUDA 12.8
(needed for RTX 50-series, compute capability 12.0). Models download into the
`gifslop-models` volume on first use (~5 GB) and unload after 10 idle minutes.

## Rebuild / restart

```sh
cd gpu && docker compose up -d --build > build.log 2>&1; tail -5 build.log
curl -s localhost:8770/health     # ok, gpu name, vram, loaded models, auth
```

Only `worker.py` changes → the rebuild is quick (cached layers). The app server reaches it via
`GIFSLOP_GPU_URL`; `/api/status` → `gpu.ok` tells whether the app can see it.

## Smoke-test following through the app

```sh
P="TV/The Simpsons/Season 4/The Simpsons - S04E01 - Kamp Krusty.avi"
curl -s -XPOST localhost:8000/api/track -H 'content-type: application/json' \
  -d "{\"path\":\"$P\",\"start\":139.937,\"end\":142.105,\"ref_t\":140.5,\"point\":[0.5,0.35],\"raw\":true}"
# then poll /api/jobs/<id> until status is done; check coverage, frames[].ok, frames[].b
```

First call ~20–40 s (model load), later ~3 s for a 2 s shot. Transcribe: `POST /api/transcribe`
`{path,start,end}`; cutout: `POST /api/cutout` with an image body.

## Notes

- `/track` returns per-frame centre/size/rotation (+ bbox `b`) of the largest mask blob; with
  `smooth=false` (the app sends `raw: true`) smoothing happens client-side (`trackFrames`).
- `ok` = mask area ≥ ~12 % of the reference frame's; short dropouts (≤0.3 s) are filled.
- CI only compiles `worker.py` (no CUDA there).
