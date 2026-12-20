"""Client for the optional GPU worker (github.com/dan-kirberger/workhorse): object tracking, speech-to-text, cutouts.

The worker usually lives on another machine (a gaming PC), so it can be asleep or busy; every
call here fails with a readable GPUError instead of hanging the app."""

from __future__ import annotations

import io
import json
import math
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

from . import media
from .config import config
from .jobs import Job
from .library import resolve

TRACK_W = 640
MAX_TRACK_FRAMES = 900


class GPUError(RuntimeError):
    pass


def _call(method: str, route: str, body: bytes | None = None, params: dict | None = None,
          ctype: str = "application/octet-stream", timeout: float = 900) -> bytes:
    if not config.gpu_url:
        raise GPUError("no GPU worker configured (set GIFSLOP_GPU_URL)")
    url = config.gpu_url.rstrip("/") + route
    if params:
        url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v not in (None, "")})
    req = urllib.request.Request(url, data=body, method=method,
                                 headers={"X-Token": config.gpu_token, "Content-Type": ctype})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")
        busy = None
        try:
            err = json.loads(detail)
            detail, busy = err.get("detail", detail), err.get("busy")
        except (ValueError, AttributeError):
            pass
        if busy:  # paused / someone's gaming / no VRAM: the worker's message is already for people
            raise GPUError(str(detail)) from None
        raise GPUError(f"GPU worker: {detail}") from None
    except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
        reason = getattr(e, "reason", e)
        raise GPUError(f"GPU worker unreachable ({reason}). Is the PC with the GPU awake?") from None


_health: dict = {"at": 0.0, "value": None}
_health_lock = threading.Lock()


def health() -> dict:
    """Cached for a few seconds; never raises."""
    if not config.gpu_url:
        return {"configured": False, "ok": False}
    with _health_lock:
        if time.monotonic() - _health["at"] < 10 and _health["value"]:
            return _health["value"]
        try:
            h = json.loads(_call("GET", "/health", timeout=3))
            value = {"configured": True, "ok": bool(h.get("ok")), "gpu": h.get("gpu"), "loaded": h.get("loaded", []),
                     # workhorse: what it can do and whether it's paused/gaming right now
                     "capabilities": h.get("capabilities"), "state": h.get("state"), "version": h.get("version")}
        except GPUError as e:
            value = {"configured": True, "ok": False, "error": str(e)}
        _health.update(at=time.monotonic(), value=value)
        return value


# ------------------------------------------------------------------------------------ tracking


def track(path: str, start: float, end: float, ref_t: float, box: list[float] | None,
          point: list[float] | None, job: Job, raw: bool = False) -> dict:
    """Follow whatever is in `box` (or under `point`) at ref_t through [start, end].

    Coordinates are fractions of the full source frame. Returns per-frame centre, size
    (fraction of frame height) and rotation (degrees clockwise), sampled at `fps`."""
    src = resolve(path)
    info = media.probe(src)
    start = max(0.0, start)
    end = min(info.duration, end)
    dur = end - start
    if dur <= 0.05:
        raise ValueError("nothing to track")
    fps = min(24.0, info.fps or 24.0, MAX_TRACK_FRAMES / dur)
    w, h = media.size_for_width(info, TRACK_W)
    work = Path(tempfile.mkdtemp(prefix="gifslop-track-", dir=config.data_dir))
    try:
        job.stage = "grabbing frames"
        n_max = max(1, math.ceil(dur * fps))
        media.run([config.ffmpeg, "-v", "error", "-y", *media.input_args(info), "-ss", f"{start:.3f}",
                   "-t", f"{dur:.3f}", "-i", str(src), "-an", "-sn", "-dn",
                   "-vf", f"fps={fps},{media.scale_chain(info, w, h)}", "-frames:v", str(n_max),
                   "-q:v", "3", str(work / "%05d.jpg")])
        names = sorted(f.name for f in work.glob("*.jpg"))
        if not names:
            raise media.FFmpegError("no frames decoded")
        job.progress = 0.25
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as z:
            for n in names:
                z.write(work / n, n)
        ref = min(len(names) - 1, max(0, round((ref_t - start) * fps)))
        job.stage = "tracking on GPU"
        params = {"ref": ref, "fps": f"{fps:.4f}", "smooth": "false" if raw else "true"}
        if box:
            params["box"] = ",".join(f"{v:.5f}" for v in box)
        elif point:
            params["point"] = ",".join(f"{v:.5f}" for v in point)
        res = json.loads(_call("POST", "/track", buf.getvalue(), params, ctype="application/zip"))
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return {"start": start, "fps": fps, "ref_t": start + res["ref"] / fps, **res}


# ------------------------------------------------------------------------------------ speech


def transcribe(path: str, start: float, end: float, language: str = "") -> dict:
    src = resolve(path)
    info = media.probe(src)
    if not info.has_audio:
        raise ValueError("this video has no audio track")
    start = max(0.0, start)
    end = min(info.duration, end)
    wav = subprocess.run(
        [config.ffmpeg, "-v", "error", "-ss", f"{start:.3f}", "-t", f"{end - start:.3f}", "-i", str(src),
         "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"],
        capture_output=True, timeout=300,
    )
    if wav.returncode != 0 or len(wav.stdout) < 100:
        raise media.FFmpegError(wav.stderr.decode(errors="replace").strip()[-300:] or "audio decode failed")
    res = json.loads(_call("POST", "/transcribe", wav.stdout, {"language": language}, ctype="audio/wav"))
    segs = [{"start": round(start + s["start"], 3), "end": round(start + s["end"], 3), "text": s["text"]}
            for s in res["segments"]]
    return {"segments": segs}


# ------------------------------------------------------------------------------------ cutout


def cutout(image: bytes) -> bytes:
    return _call("POST", "/cutout", image, timeout=300)
