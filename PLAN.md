# gifslop — plan

Pick an episode, scrub to a scene, cut a clip, slap stuff on it (captions, a friend's
cut-out head that follows Homer around, a replaced sign), export as a GIF or a
YouTube-ready MP4. Hacky sticker look is the goal, not realism.

## Architecture

Two pieces, talking over the tailnet:

```
┌──────────── Unraid: gifslop (Docker) ────────────┐          ┌──── Gaming rig: gifslop-gpu (Docker, RTX 5090) ────┐
│ React UI  (library, scrubber, layer editor)      │          │ FastAPI service                                    │
│ FastAPI API + SQLite                             │  HTTP    │  POST /segment   click/box/text → masks per frame  │
│ ffmpeg: probe, thumbnails, proxies, final render │ ───────► │  POST /track-points  corners for planar signs      │
│ job queue (DB-backed)                            │ tailnet  │  POST /cutout    photo → transparent PNG           │
│ /media  (read-only mount of the shares)          │          │  GET  /health                                      │
│ /data   (db, thumbnails, proxies, projects)      │          │ models: SAM 2.1/3, CoTracker, BiRefNet             │
└──────────────────────────────────────────────────┘          └────────────────────────────────────────────────────┘
```

- **App (Unraid)** does everything that doesn't need a real GPU. The Intel iGPU can be
  passed in (`/dev/dri`) for QSV-accelerated proxy transcodes — nice, not required.
- **GPU worker (desktop)** is a small stateless vision service, *not* an LLM server —
  llama.cpp/Ollama serve language models; what we need is segmentation/tracking
  models, which are plain PyTorch. Runs via Docker Desktop (WSL2 + NVIDIA). Receives
  only the clip's frames (a few MB), returns masks/transforms. If the rig is off or busy
  gaming, AI features show "GPU offline" and everything else keeps working. Optional
  later: a cloud fallback (fal.ai / Replicate host SAM 2) behind the same interface.
- Auth: none in-app; tailnet is the boundary. Worker gets a shared token anyway.

## Stack

- Backend: Python 3.12, FastAPI, SQLite (SQLModel), ffmpeg/ffprobe, PySceneDetect.
- Frontend: React + Vite + TypeScript, Konva for the canvas editor.
- Export: gifski for GIFs; ffmpeg (x264) for MP4.
- Worker: PyTorch (CUDA 12.8+ for Blackwell), SAM 2.1 / SAM 3, CoTracker3, BiRefNet.

## Key design decisions

**Video in the browser.** MKV/HEVC/old AVI won't play natively, so we never stream
originals:
- *Scrubbing*: per-episode thumbnail sprite sheets (e.g. 1 frame/sec, 240px), generated
  lazily on first open and cached. Hover/drag shows frames instantly.
- *Preview*: on-demand low-res H.264 proxy of a window (~±30s around the playhead),
  cached. Clip editing works on extracted frames at the clip's fps.
- *Final render* always reads the original file for full quality.

**Clips.** In/out points, snap-to-shot-boundary via PySceneDetect (tracking breaks across
cuts anyway). Max length capped (~15s) to keep GIFs sane.

**Project model (the editor).**
```
Project { source_file, in, out, fps, crop/aspect, layers[] }
Layer   { kind: text | image | sticker, asset, z, style,
          keyframes: { frame → {x, y, scale, rotation, opacity, corners?} } }
```
Tracking just *writes keyframes*. User can nudge any frame afterwards; interpolation
fills gaps. Same renderer for preview (canvas) and export (server-side compositing with
Pillow/OpenCV → frames → gifski/ffmpeg), so what you see is what you get.

**Tracking flavours.**
1. *Follow object* (faces/heads/characters): click or box the object on one frame → SAM
   propagates a mask through the clip → per-frame bbox centre, size, and principal angle
   → sticker transform. Jitter smoothing slider. Hacky wobble is a feature.
   *Must follow head nods/turns* (user goal): a bbox alone misses nodding, so also track a
   handful of points inside the mask (CoTracker) and fit a per-frame affine transform
   (position, scale, rotation, plus vertical squash on a nod). Same keyframe output.
2. *Pin to surface* (signs, screens, posters): pick 4 corners → CoTracker tracks them →
   per-frame homography → image/text warped onto the surface.
3. *Cut-out maker*: upload a photo of a friend → BiRefNet background removal → optional
   thick white outline for maximum sticker energy → saved to an asset library.

**Exports.**
- GIF: width presets (320/480/640), fps (10/15/20), gifski quality, size readout.
- MP4: 16:9 as-is, or 9:16 Shorts (crop window you can position, or blurred-fill bars),
  optional burned-in captions. Downloaded from the UI; YouTube upload stays manual
  (could add OAuth upload later).

**Subtitles.** Not needed now. Later: our own caption layer covers "embed our own";
dialogue search via existing subs or Whisper is a possible phase 5.

## Phases

1. ✅ **Library + clip + GIF (no AI).** Browse/search `/media`, thumbnail scrubber, proxy
   preview, in/out + shot select/snap, text captions, GIF/MP4 export, Docker image.
   Plex metadata (posters, titles) not done yet; filesystem browsing covers it for now.
2. ✅ **Layer editor.** Sticker library (upload/paste → oval/circle/square cut-out, outline),
   sticker layers with move/resize/rotate handles, optional keyframes (linear glide), timed
   captions with auto split (cuts + dialogue pauses), adjust-with-playhead mode. Exports now
   composite per frame in Python so preview == output.
3. ✅ **GPU worker + follow-object tracking + cut-out maker.** `gpu/` container on the 5090
   (Docker Desktop, torch cu128). *Follow*: the sticker's own footprint is the box prompt →
   SAM 2.1 masks through the shot under the playhead (never across cuts, where it latched
   onto other objects in testing) → centroid / √area / LK+affine rotation inside the mask,
   short dropouts filled, light smoothing. The client carries the sticker along
   (P = O + R·k·(P_ref − O_ref)), dragging edits the underlying placement, and export bakes
   it to keyframes split where the object is lost. Whisper large-v3-turbo fills timed
   captions; BiRefNet removes photo backgrounds with a die-cut outline. Models unload after
   10 idle minutes. ~3 s to track a 2 s shot warm.
   ✅ Box/click picker on the picture (the sticker jumps onto what was picked), a dashed
   outline of the followed object per frame, and an exact⟷smooth slider (the worker returns
   raw motion; the client smooths per layer). A sticker holds several follows (`layer.tracks`,
   each with its own placement and from/to window); a new one only takes over the stretch it
   covers, so A→B→A clips are followed shot by shot, and re-picks fix just the tail.
   Hidden stretches are hatched on the timeline. Per-frame nudges (`track.nudges`, blended
   with the pick's placement). Appearances: layers sharing `group` = one sticker shown at
   several separate times (one card, one timeline row; image/name/opacity shared).
   Editor side panel is tabbed. Not done: vertical squash on nods.
   ✅ Search: background index of every episode/movie file (show, SxxEyy, episode title from
   Sonarr/Radarr names, plots from Kodi .nfo files, cached in data/search-plots.json).
4. **Pin-to-surface** sign replacement. (9:16 polish dropped: not wanted.)
5. **Maybe later:** cloud fallback, dialogue search, object removal/inpainting
   (Wan VACE etc. on the 5090), direct YouTube upload.

## Media & library

- Thumbnail tiles: each keyframe is stream-copied out (parallel, tiny reads), then all 25
  are decoded + colour-converted in one ffmpeg pass. ~2s per tile for 4K Dolby Vision over
  SMB, <1s for SD. Reading the file linearly was 10-30s for 4K remuxes.
- Library lives on Unraid at `/mnt/user/vault/TV/<Show>/Season N/<release name>.SxxEyy….mkv`
  (Movies presumably alongside). Mostly scene-named, often 2160p HEVC/DV.
- Container mount: `/mnt/user/vault` → `/media` **read-only**. Config: `MEDIA_ROOT=/media`.
- Dev on the gaming rig: same code, `MEDIA_ROOT` pointed at the SMB share
  (`\\vault\vault` mapped to a drive letter).
- **Library source, two modes:**
  1. *Plex (preferred)*: Plex already runs on the box. With `PLEX_URL` + `PLEX_TOKEN` we
     pull shows/seasons/episodes, titles, posters and file paths from its API. Plex sees
     files under its own container path, so we apply a prefix map
     (`PLEX_PATH_PREFIX=/tv` → `/media/TV`).
  2. *Filesystem fallback*: walk `MEDIA_ROOT`, parse `SxxEyy` from names, group by folder.
- 4K HEVC/Dolby Vision sources: proxies and exports tone-map to SDR (zscale/tonemap, or
  libplacebo) so colours aren't washed out/purple. Decoding 4K is the slow part, so
  thumbnails/proxies are generated lazily and cached in `/data`.
