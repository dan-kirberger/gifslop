<img src="assets/icon.svg" width="64" height="64" alt="">

# gifslop

[![CI](https://github.com/dan-kirberger/gifslop/actions/workflows/ci.yml/badge.svg)](https://github.com/dan-kirberger/gifslop/actions/workflows/ci.yml)

Pick an episode, scrub to a scene, grab the shot, slap a caption on it, export a GIF or a
YouTube-ready MP4. Runs as one Docker container next to your media; an optional GPU worker
on a gaming PC adds object tracking, auto-captions and background removal. See
[PLAN.md](PLAN.md) for the roadmap.

## Using it

1. **Library** → search (`/`) by show, movie or episode title ("kamp krusty", "simpsons
   s04e01", or words from the plot where Kodi-style `.nfo` files exist), or browse folders.
2. **Scrub**: drag the thumbnail strip, scroll to zoom, Shift+scroll to pan.
3. **Clip**: press `S` to select the whole shot under the playhead, or set `I` / `O`.
   Drag the yellow handles to trim (they snap to shot cuts).
4. **Preview**: `Space` plays from the playhead, `L` loops the clip.
   The side panel has tabs (Captions / Stickers / Export, kept in the URL as `panel=`);
   clicking something on the picture switches to its tab. On phones the picture stays pinned
   at the top while you scroll the panel.
5. **Captions**: + Top / + Bottom, type, drag them on the picture. *Auto-caption what's said*
   (GPU) transcribes the clip into timed captions; *Split into empty lines* makes one timed
   caption per line of dialogue for you to fill in. ✎ next to any time grabs it to the playhead.
6. **Stickers**: make cut-outs from photos (kept in the Stickers library; *Remove background*
   needs the GPU), drop them on the clip, drag/resize/rotate. Pause where the face or sign is visible, hit
   *Stick it to something…* (GPU) and drag a box around it (or click it): the sticker jumps
   onto it and follows it, nods and tilts included, hiding while it's off screen. A dashed
   *following this* outline shows what it rides on; the *exact ⟷ smooth* slider trades
   twitchiness for glide. Drag a followed sticker on any frame to **nudge** it there; it
   blends between nudges (◆ on the timeline). Where it's hidden (lost, or not followed there)
   its timeline bar is hatched; *Pick it again from here* redoes the follow from that frame on.
   When the character leaves and comes back, scrub to the return and hit **＋ again here**: one
   sticker, several appearances (chips on its card, one timeline row), each with its own
   placement and following. Or tick *Moves during the clip* to
   keyframe by hand. *⇋ Flip* mirrors it; *Turn around from here* flips it from the playhead on
   (when the character turns). Each photo can have several **versions** (oval face, whole
   picture, background removed…): *＋ version* in the library, switch between them per sticker.
7. **Export**: GIF (gifski) or MP4 with audio; Original / 1:1 / 9:16 Shorts crops.
   Everything lands in **Exports**.

**People, no logins.** gifslop recognises whoever is using it from Tailscale: the tailnet
login behind the caller's 100.x address (Tailscale's whois, via the mounted
`tailscaled.sock` or the `tailscale` CLI), or the `Tailscale-User-*` headers if you put
`tailscale serve` in front. Off-tailnet (LAN) callers are known by IP. The 👤 chip (top right)
shows who you are and lets you pick a nickname (`data/users.json`). Exports record who made
them; *Exports* has Everyone's / Mine, and 🔒 private exports are only listed (and served) to
their owner. Each export keeps the editable clip (times, captions, stickers incl. following),
so **✎ Edit again** reopens it exactly, on any device.

Something weird? **🐞 Report a problem** (top right) saves a snapshot of the clip, what's on
screen and recent errors to `data/debug/<id>.json` and copies the id; opening
`#/debug/<id>` loads that exact state back into the editor.

| Key | Action |
| --- | --- |
| `Space` | play / pause |
| `←` `→` | step one frame (Shift: one second) |
| `I` `O` | set in / out |
| `S` | select shot |
| `L` | loop clip |
| `[` `]` | jump to in / out |

## Deploy on Unraid

Build the image (on the Unraid box, or build elsewhere and push to a registry):

```sh
docker build -t gifslop:latest .
```

Then use [docker-compose.yml](docker-compose.yml) with the Compose Manager plugin, or create a
container in the Unraid UI with:

| Setting | Value |
| --- | --- |
| Port | host `8765` → container `8000` |
| Path | `/mnt/user/vault` → `/media` (**read-only**) |
| Path | `/mnt/user/appdata/gifslop` → `/data` |
| Device | `/dev/dri` (Intel iGPU, speeds up HDR / Dolby Vision previews) |
| Variable | `GIFSLOP_LIBRARIES=TV,Movies` |
| Extra params | `--user 99:100` |

Open `http://<unraid>:8765` (or via its Tailscale name).

### Configuration

| Variable | Default | |
| --- | --- | --- |
| `GIFSLOP_MEDIA_ROOT` | `/media` | root of the media mount |
| `GIFSLOP_LIBRARIES` | all top-level folders | comma-separated folders to show |
| `GIFSLOP_DATA_DIR` | `/data` | cache + exports |
| `GIFSLOP_CACHE_GB` | `20` | cache size cap (pruned at startup) |
| `GIFSLOP_TONEMAP` | `auto` | `auto`/`libplacebo`/`zscale`/`none` for HDR sources |
| `GIFSLOP_HWACCEL` | — | ffmpeg `-hwaccel` value, e.g. `qsv` |
| `GIFSLOP_WORKERS` | `4` | concurrent ffmpeg jobs for previews |
| `GIFSLOP_GPU_URL` | — | GPU worker, e.g. `http://gaming-pc:8770` (Tailscale name works) |
| `GIFSLOP_GPU_TOKEN` | — | must match the worker's token |
| `GIFSLOP_TAILSCALE_SOCKET` | `/var/run/tailscale/tailscaled.sock` | Tailscale LocalAPI socket used to tell users apart (falls back to the `tailscale` CLI, then IPs) |

## GPU worker (optional)

Tracking, transcription (Whisper large-v3-turbo) and background removal (BiRefNet) run on a
PC with an NVIDIA GPU via [gpu/](gpu/). Object tracking is SAM 2.1 masks plus optical flow
inside the mask for rotation. With Docker Desktop and the NVIDIA driver installed:

```sh
cd gpu
echo "GIFSLOP_GPU_TOKEN=$(openssl rand -hex 24)" > .env
docker compose up -d --build        # serves :8770, first use downloads ~5 GB of models
```

Then set `GIFSLOP_GPU_URL` / `GIFSLOP_GPU_TOKEN` on the app. Models unload after 10 idle
minutes (`GIFSLOP_GPU_IDLE`), so the VRAM is free for games. If the PC is off, the app
still works; the GPU buttons just grey out. Windows may need an inbound firewall rule for
TCP 8770 if the app runs on another machine.

## Development (Windows rig)

Needs Python 3.12 + [uv](https://docs.astral.sh/uv/), Node 22, ffmpeg (full build), gifski.

```sh
cd web && npm install && npm run build   # or `npm run dev` on :5173 with /api proxied
cd server && ./dev.sh                    # API + built UI on :8000, media from V:\
```

`dev.sh` points `GIFSLOP_MEDIA_ROOT` at the mapped `V:` share and, if `gpu/.env` exists,
uses the local GPU worker on `:8770`; override with env vars.

Tests and lint (CI runs the same, plus a Docker build):

```sh
cd server && uv run pytest -q && uv run ruff check gifslop tests ../gpu/worker.py
cd web && npm run typecheck && npm test
```

Working with a coding agent? See [AGENTS.md](AGENTS.md) and the recipes in
[`.claude/skills/`](.claude/skills) (run the app, check the UI headlessly with
`tools/ui-check.mjs`, diagnose 🐞 reports, the GPU worker).

### Layout

```
server/gifslop/   FastAPI app
  library.py      folder browsing, SxxEyy parsing
  search.py       background index of every show/movie/episode (+ .nfo plots) for search
  who.py          who's calling: Tailscale whois / serve headers / IP, nicknames
  media.py        ffprobe, HDR/DV → SDR, thumbnail tiles, frames, preview proxies, shot cuts
  render.py       exports (captions via Pillow, gifski / x264)
  gpu.py          client for the GPU worker (frame/audio extraction, tracking jobs)
web/src/          React UI (Viewer, Timeline, Editor, Exports)
  layers.ts       sticker transforms incl. tracked motion (export bakes it to keyframes)
gpu/worker.py     GPU worker: /track (SAM 2.1 + LK), /transcribe (Whisper), /cutout (BiRefNet)
```
