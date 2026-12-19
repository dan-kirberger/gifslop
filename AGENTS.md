# AGENTS.md — working on gifslop

gifslop is a self-hosted web app: browse a TV/movie library, scrub to a scene, cut a clip,
meme it up (timed captions, photo stickers that follow a face through the shot), export GIF/MP4.
It runs as a Docker container on an Unraid box and is used over a Tailscale tailnet, by a few
friends, from desktops and phones. An optional GPU worker (`gpu/`) on a gaming PC with an RTX
5090 does object following (SAM 2.1), speech-to-captions (Whisper) and background removal.

`README.md` is the user-facing overview, `PLAN.md` the design notes and phase history. Read the
relevant part of both before larger changes.

## Layout

```
server/gifslop/     FastAPI app (Python 3.12, uv). No database: JSON files in GIFSLOP_DATA_DIR.
  main.py           HTTP API + serves web/dist (index.html no-cache, hashed assets immutable)
  library.py        folder browsing, SxxEyy/title parsing
  search.py         background index of every show/movie/episode file (+ Kodi .nfo plots)
  media.py          ffprobe, HDR/Dolby Vision → SDR, thumbnail tiles, frames, proxies, shot cuts
  render.py         export: per-frame compositing (Pillow) → gifski / x264; export metadata
  gpu.py            client for the GPU worker (frames/audio out, jobs)
  assets.py         sticker library (versions grouped by `group`, kept source photos)
  who.py            identity without logins (Tailscale whois / serve headers / IP) + nicknames
  jobs.py, debug.py background jobs; request ring buffer + 🐞 snapshots
server/tests/       pytest (builds a throwaway media tree in conftest.py)
web/src/            React 18 + Vite + TypeScript, hash router (App.tsx)
  Editor.tsx        the clip editor (big): timing, captions, stickers, following, export
  Viewer.tsx        video/still + canvas overlay, sticker handles, "aim" box-picking mode
  layers.ts         sticker transform math: keyframes, following, nudges, smoothing (+ tests)
  captions.ts       caption layout (mirrors render.py)
gpu/worker.py       GPU worker (FastAPI): /track, /transcribe, /cutout; Docker, CUDA 12.8
tools/ui-check.mjs  headless-Chrome driver for checking the UI (see the ui-check skill)
unraid/gifslop.xml  Unraid template (Unraid 7 "Use Tailscale" + Serve on); CI publishes ghcr.io image
```

## Commands

```sh
# server
cd server && uv sync && uv run pytest -q && uv run ruff check gifslop tests ../gpu/worker.py
./dev.sh                       # dev server on :8000 (env: GIFSLOP_MEDIA_ROOT, …; see README)
# web
cd web && npm ci && npm run typecheck && npm test && npm run build   # build → web/dist, served by :8000
npm run dev                    # Vite on :5173 with /api proxied, for UI-only work
```

CI (`.github/workflows/ci.yml`) runs exactly these plus a Docker build. Keep it green.

Skills with step-by-step recipes live in `.claude/skills/` (any agent can read them):
`run-gifslop` (start/restart servers), `ui-check` (look at the UI headlessly),
`debug-report` (diagnose a user's 🐞 snapshot or complaint), `gpu-worker`.

## How the owner wants it built

- **Judged blind.** The owner tests by just using it, without reading instructions. Labels
  and hints must explain themselves; prefer showing state (outlines, hatching, chips) over docs.
- **Close enough, then tweak.** Automation (following, cut detection, timing) should get close
  and make manual correction easy and visible (re-pick, nudge, add an appearance). Don't chase
  perfect guesses.
- **State in the URL.** View state (t, in/out, panel, search query, filters) lives in the
  hash query so a refresh or a shared link lands in the same place. Edit routes rewrite their
  own query with `history.replaceState`.
- **Preview == export.** The browser canvas and `render.py` must draw the same thing.
  Followed stickers are baked to keyframes client-side (`bakeLayer` in Editor.tsx), so the
  server never needs tracking logic. Change `layers.ts`/`captions.ts` and `render.py` together.
- **Times snap to the frame grid** (`snapT`). Clip edges within 1.5 frames "magnet" to in/out.
- Simple, hacky-charming output beats realism (cut-out sticker look, not deepfakes).

## Gotchas

- Sticker model: a `Layer` is one *appearance*; appearances of the same sticker share
  `group`. A layer can hold several follows (`tracks`, each with `from`/`to`, its own
  `place` and `nudges`); `normalizeLayer` migrates the old single `track`. Clip drafts live
  in browser localStorage (`clip:<path>`); exports also store the editable `clip` server-side.
- Shot cuts come from proxy chunks and can be off the frame grid; fast motion (arms waving in
  front of the camera) can produce false cuts.
- The GPU worker is optional and remote: everything must degrade gracefully when
  `/api/status` says `gpu.ok=false`.
- `config.py` reads env once at import; tests set env in `conftest.py` before importing.
- Windows dev box: use `uv run python` (no bare `python`), Git Bash for `dev.sh`.

## Don't

- Don't touch real user data in `data/` (stickers are photos of real people; exports; users.json)
  beyond what a task needs. Delete only artifacts you created (test exports, test stickers).
- Don't commit secrets (`gpu/.env` holds the worker token) or anything under `data/`.
- Don't add a login system; identity comes from Tailscale (see `who.py`).
