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
        if e.code == 404 and route == "/detect":
            raise GPUError("GPU worker doesn't support region detection yet") from None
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


# ------------------------------------------------------------------------------------ regions (detect)


REGION_W = 960
_REGIONS_CACHE_MAX = 256
_regions_cache: dict[tuple[str, int], dict] = {}
_regions_locks: dict[tuple[str, int], threading.Lock] = {}
_regions_guard = threading.Lock()


def clear_regions_cache() -> None:
    """Clear the in-memory region detection cache (for tests)."""
    with _regions_guard:
        _regions_cache.clear()
        _regions_locks.clear()


def _regions_lock(key: tuple[str, int]) -> threading.Lock:
    with _regions_guard:
        lock = _regions_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _regions_locks[key] = lock
        return lock


def _norm_regions(raw: object) -> list[dict]:
    out: list[dict] = []
    if not isinstance(raw, list):
        return out
    for item in raw:
        if not isinstance(item, dict):
            continue
        box = item.get("box")
        if not isinstance(box, list) or len(box) != 4:
            continue
        try:
            coords = [round(max(0.0, min(1.0, float(v))), 5) for v in box]
        except (TypeError, ValueError):
            continue
        if coords[2] <= coords[0] or coords[3] <= coords[1]:
            continue
        try:
            score = round(float(item.get("score", 1.0)), 4)
        except (TypeError, ValueError):
            score = 1.0
        out.append({"box": coords, "score": score})
    return out


def detect(image: bytes) -> dict:
    """Detect faces and people in one frame image via workhorse POST /detect."""
    res = json.loads(_call("POST", "/detect", image, ctype="image/jpeg", timeout=15))
    return {"faces": _norm_regions(res.get("faces")), "people": _norm_regions(res.get("people"))}


def _load_mock_regions(path: str, t: float) -> dict | None:
    if not config.regions_mock:
        return None
    p = Path(config.regions_mock)
    if not p.is_file():
        return None
    data = json.loads(p.read_text(encoding="utf-8"))
    return {"ok": True, "t": t, "faces": _norm_regions(data.get("faces")), "people": _norm_regions(data.get("people"))}


def regions(path: str, t: float) -> dict:
    """Detected face & person regions at frame (path, t), cached per frame.

    Degrades gracefully (ok=False + human-readable reason) when workhorse is unconfigured,
    offline, paused, gaming, or doesn't support /detect yet. Failed calls are never cached."""
    src = resolve(path)
    info = media.probe(src)
    fps = info.fps or 24.0
    t_clamped = min(max(0.0, t), max(0.0, info.duration - 0.05))
    tf = round(t_clamped * fps) / fps
    t_ms = int(round(tf * 1000))

    mocked = _load_mock_regions(path, tf)
    if mocked is not None and not config.gpu_url:
        return mocked

    if not config.gpu_url:
        return {"ok": False, "t": tf, "faces": [], "people": [], "reason": "No GPU worker configured"}

    key = (info.key, t_ms)
    with _regions_guard:
        hit = _regions_cache.get(key)
        if hit is not None:
            return hit

    cache_file = config.cache_dir / info.key / f"regions_v1_{t_ms}.json"
    with _regions_lock(key):
        with _regions_guard:
            hit = _regions_cache.get(key)
            if hit is not None:
                return hit

        if cache_file.exists():
            try:
                saved = json.loads(cache_file.read_text(encoding="utf-8"))
                result = {"ok": True, "t": tf, "faces": _norm_regions(saved.get("faces")), "people": _norm_regions(saved.get("people"))}
                with _regions_guard:
                    if len(_regions_cache) >= _REGIONS_CACHE_MAX:
                        _regions_cache.pop(next(iter(_regions_cache)))
                    _regions_cache[key] = result
                return result
            except (OSError, ValueError):
                pass

        try:
            jpg = media.frame(src, info, tf, REGION_W).read_bytes()
            detected = detect(jpg)
        except (GPUError, media.FFmpegError, OSError) as e:
            return {"ok": False, "t": tf, "faces": [], "people": [], "reason": str(e)}

        cache_file.parent.mkdir(parents=True, exist_ok=True)
        cache_file.write_text(json.dumps(detected), encoding="utf-8")
        result = {"ok": True, "t": tf, **detected}
        with _regions_guard:
            if len(_regions_cache) >= _REGIONS_CACHE_MAX:
                _regions_cache.pop(next(iter(_regions_cache)))
            _regions_cache[key] = result
        return result
