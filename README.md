<img src="assets/icon.svg" width="64" height="64" alt="">

# gifslop

[![CI](https://github.com/dan-kirberger/gifslop/actions/workflows/ci.yml/badge.svg)](https://github.com/dan-kirberger/gifslop/actions/workflows/ci.yml)

Pick an episode, scrub to a scene, grab the shot, slap a caption on it, export a GIF or a
YouTube-ready MP4. Runs as one Docker container next to your media; an optional GPU worker
on a gaming PC adds object tracking, auto-captions and background removal. See
[PLAN.md](PLAN.md) for the roadmap.

## Using it

1. **Library** → search (`/`) by show, movie or episode title ("kamp krusty", "simpsons
   s04e01", or words from the plot where Kodi-style `.nfo` files exist), browse folders, or
   **upload your own video or animated GIF** (drag-and-drop or pick a file to edit it just like a library episode).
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

CI publishes the image to `ghcr.io/dan-kirberger/gifslop` on every push to main (PRs only build
it), tagged `:latest`, a UTC date-time version like `:2026.12.19-1717`, and `:sha-<commit>`.
[unraid/gifslop.xml](unraid/gifslop.xml) is a ready-made Unraid template:

1. On the Unraid box (terminal or SSH):
   ```sh
   wget -O /boot/config/plugins/dockerMan/templates-user/my-gifslop.xml \
     https://raw.githubusercontent.com/dan-kirberger/gifslop/main/unraid/gifslop.xml
   ```
2. Docker tab → **Add Container** → Template: **gifslop**. Check the media share and
   libraries, fill in the GPU worker URL/token if you have one, **Apply**.
3. First start only: the container's log says *To authenticate, visit …* — open that link to
   add the `gifslop` device to your tailnet. (Then, in the Tailscale admin, *Disable key expiry*
   for it.)
4. Open **https://gifslop.&lt;your-tailnet&gt;.ts.net** (the container's WebUI menu entry).

The template turns on Unraid 7's **Use Tailscale** (with **Serve**): the container joins your
tailnet as its own device and Tailscale Serve gives it HTTPS — and tells gifslop who each visitor
is, so exports show their owner. Your tailnet needs MagicDNS and HTTPS certificates enabled.
The plain `http://<unraid>:8765` address still works on the LAN. People who use the container's
plain http tailnet address (`http://gifslop:8000`) can't be told apart, and the 👤 chip says so.

| Template setting | Default | |
| --- | --- | --- |
| Media | `/mnt/user/vault` → `/media` (read-only) | your media share |
| Libraries | `TV,Movies` | folders inside it to show |
| App data | `/mnt/user/appdata/gifslop` → `/data` | exports, stickers, caches, Tailscale state |
| Web UI port | `8765` → `8000` | LAN access |
| Intel iGPU | `/dev/dri` | speeds up HDR / Dolby Vision previews; remove if absent |
| GPU worker URL / token | — | see [GPU worker](#gpu-worker-optional) |

**Updating:** Unraid's Docker tab shows *apply update* when `:latest` has moved on. The
version (same date-time as the image tag) is next to the gifslop logo, hover it for the
commit; it's also the first line of the container log. After an update the app says
"updated from X → Y" once, with a *What changed* link to the commits in between. To pin or
roll back, set the template's Repository to a dated tag, e.g.
`ghcr.io/dan-kirberger/gifslop:2026.12.19-1717`.

Without the template: [docker-compose.yml](docker-compose.yml) (Compose Manager plugin) has the
same mounts; there, mount the host's `tailscaled.sock` to tell people apart instead.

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
| `GIFSLOP_GPU_URL` | — | GPU worker ([workhorse](https://github.com/dan-kirberger/workhorse)), e.g. `http://192.168.1.50:8770` |
| `GIFSLOP_GPU_TOKEN` | — | the worker's `WORKHORSE_TOKEN` |
| `GIFSLOP_FRINKIAC_URL` | `https://frinkiac.com` | Frinkiac API base for Simpsons quote search in the prompt bar (empty disables) |
| `GIFSLOP_FRINKIAC_SEASONS` | `2-9` | Simpsons seasons allowed in Frinkiac search results (e.g. `2-9`, `1-10`, `all`) |
| `GIFSLOP_MAX_UPLOAD_MB` | `250` | maximum file size (MB) for uploaded videos and GIFs |
| `GIFSLOP_TAILSCALE_SOCKET` | `/var/run/tailscale/tailscaled.sock` | Tailscale LocalAPI socket used to tell users apart (falls back to the `tailscale` CLI, then IPs) |

## GPU worker (optional)

Object tracking (SAM 2.1 masks plus optical flow for rotation), transcription (Whisper
large-v3-turbo) and background removal (BiRefNet) run on a PC with an NVIDIA GPU, using
[workhorse](https://github.com/dan-kirberger/workhorse), which lives in its own repo (see its
README for the desktop setup) and pauses itself while someone is gaming.

Then set `GIFSLOP_GPU_URL` (e.g. `http://192.168.1.50:8770`) and `GIFSLOP_GPU_TOKEN` (the
worker's `WORKHORSE_TOKEN`) on the app. If the PC is off or busy, the app still works; the GPU
buttons grey out or say why.

## Development (Windows rig)

Needs Python 3.12 + [uv](https://docs.astral.sh/uv/), Node 22, ffmpeg (full build), gifski.

```sh
cd web && npm install && npm run build   # or `npm run dev` on :5173 with /api proxied
cd server && ./dev.sh                    # API + built UI on :8000, media from V:\
```

`dev.sh` points `GIFSLOP_MEDIA_ROOT` at the mapped `V:` share and, if a workhorse checkout
sits next to this repo (`../workhorse/.env`), uses that GPU worker on `:8770`; override with env vars.

Tests and lint (CI runs the same, plus a Docker build):

```sh
cd server && uv run pytest -q && uv run ruff check gifslop tests
cd web && npm run typecheck && npm test
```

Working with a coding agent? See [AGENTS.md](AGENTS.md) and the recipes in
[`.claude/skills/`](.claude/skills) (run the app, check the UI headlessly with
`tools/ui-check.mjs`, diagnose 🐞 reports).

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
```

### Secret scanning (gitleaks)

This repo uses a tracked Git pre-commit hook (`.githooks/pre-commit`) to block accidental secret commits on Windows, macOS, and Linux, plus a CI check (`.github/workflows/gitleaks.yml`).

- Install `gitleaks`: `winget install Gitleaks.Gitleaks` (Windows), `brew install gitleaks` (macOS), or from [gitleaks releases](https://github.com/gitleaks/gitleaks/releases) (Linux).
- Enable hooks once per clone: `git config core.hooksPath .githooks`.
- Emergency bypass: `SKIP_GITLEAKS=1 git commit ...`.
