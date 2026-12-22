"""Everything that touches video: probing, colour pipeline, thumbnails, frames, proxies, shots."""

from __future__ import annotations

import hashlib
import io
import json
import math
import os
import re
import subprocess
import tempfile
import threading
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from pathlib import Path

from PIL import Image

from .config import config

TILE_COLS = 5
TILE_ROWS = 5
THUMB_W = 240
PROXY_MAX_W = 854

# Limits how many ffmpeg processes the interactive endpoints run at once.
_ffmpeg_slots = threading.BoundedSemaphore(config.workers)
_key_locks: dict[str, threading.Lock] = defaultdict(threading.Lock)
_key_locks_guard = threading.Lock()


def _lock_for(key: str) -> threading.Lock:
    with _key_locks_guard:
        return _key_locks[key]


class FFmpegError(RuntimeError):
    pass


def run(cmd: list[str], *, slot: bool = True) -> subprocess.CompletedProcess:
    if slot:
        with _ffmpeg_slots:
            proc = subprocess.run(cmd, capture_output=True)
    else:
        proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        tail = proc.stderr.decode(errors="replace").strip().splitlines()[-8:]
        raise FFmpegError("\n".join(tail) or f"exit {proc.returncode}")
    return proc


def even(x: float) -> int:
    return max(2, int(round(x / 2)) * 2)


def _frac(s: str | None) -> float:
    if not s or s in ("0/0", "N/A"):
        return 0.0
    if "/" in s:
        a, b = s.split("/", 1)
        try:
            return float(a) / float(b) if float(b) else 0.0
        except ValueError:
            return 0.0
    try:
        return float(s)
    except ValueError:
        return 0.0


# --------------------------------------------------------------------------- probe


@dataclass
class MediaInfo:
    key: str
    duration: float
    fps: float
    width: int
    height: int
    dar: float  # display aspect ratio (w/h), accounts for anamorphic SAR
    codec: str
    hdr: bool
    dv_profile: int | None
    interlaced: bool
    has_audio: bool
    tonemap: str  # none | libplacebo | zscale

    def to_dict(self) -> dict:
        return asdict(self)


def file_key(p: Path) -> str:
    st = p.stat()
    return hashlib.sha1(f"{p.as_posix()}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:16]


_probe_cache: dict[str, MediaInfo] = {}

_TIME_RE = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")


def drop_probe_cache(key: str) -> None:
    _probe_cache.pop(key, None)


def _gif_timing(p: Path) -> tuple[float, float]:
    """Read total duration (seconds) and average fps of an animated GIF via Pillow."""
    try:
        with Image.open(p) as im:
            n = getattr(im, "n_frames", 1)
            if n <= 1:
                return 0.0, 0.0
            total_ms = 0.0
            for i in range(n):
                im.seek(i)
                d = im.info.get("duration", 100)
                total_ms += d if d and d > 0 else 100
            dur = total_ms / 1000.0
            return dur, (n / dur if dur > 0 else 0.0)
    except Exception:
        return 0.0, 0.0


def _decode_duration(p: Path) -> float:
    """Fallback duration for streams lacking container duration (e.g. MediaRecorder WebM)."""
    try:
        proc = subprocess.run(
            [config.ffmpeg, "-hide_banner", "-v", "info", "-i", str(p), "-f", "null", "-"],
            capture_output=True,
            timeout=30,
        )
        matches = _TIME_RE.findall(proc.stderr.decode(errors="replace"))
        if not matches:
            return 0.0
        h, m, s = matches[-1]
        return int(h) * 3600 + int(m) * 60 + float(s)
    except Exception:
        return 0.0


def probe(p: Path) -> MediaInfo:
    key = file_key(p)
    if key in _probe_cache:
        return _probe_cache[key]
    cached = config.cache_dir / key / "probe.json"
    if cached.exists():
        info = MediaInfo(**json.loads(cached.read_text()))
        _probe_cache[key] = info
        return info

    out = run(
        [config.ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(p)],
        slot=False,
    ).stdout
    data = json.loads(out)
    streams = data.get("streams", [])
    video = next(
        (s for s in streams if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")),
        None,
    )
    if video is None:
        raise FFmpegError("no video stream")
    codec = video.get("codec_name", "?")
    w, h = int(video["width"]), int(video["height"])
    sar = _frac(video.get("sample_aspect_ratio")) or 1.0
    fps = _frac(video.get("avg_frame_rate")) or _frac(video.get("r_frame_rate")) or 24.0
    if not 1 <= fps <= 240:
        fps = _frac(video.get("r_frame_rate")) or 24.0
    duration = float(data.get("format", {}).get("duration") or video.get("duration") or 0)
    if codec == "gif":
        if duration <= 0:
            duration, gif_fps = _gif_timing(p)
            if gif_fps > 0:
                fps = gif_fps
        elif fps > 50 or not 1 <= fps <= 60:
            # GIF timebase is 1/100s; ffprobe sometimes reports 100fps for variable-delay GIFs.
            nb = int(video.get("nb_frames") or 0)
            if nb > 1:
                fps = max(1.0, min(60.0, nb / duration))
            else:
                _, gif_fps = _gif_timing(p)
                if gif_fps > 0:
                    fps = max(1.0, min(60.0, gif_fps))
    elif duration <= 0 and codec not in ("png", "mjpeg", "webp", "bmp", "tiff"):
        duration = _decode_duration(p)
    dv = None
    for sd in video.get("side_data_list", []) or []:
        if "dv_profile" in sd:
            dv = int(sd["dv_profile"])
    hdr = video.get("color_transfer") in ("smpte2084", "arib-std-b67") or dv is not None
    info = MediaInfo(
        key=key,
        duration=duration,
        fps=round(fps, 3),
        width=w,
        height=h,
        dar=(w * sar) / h,
        codec=codec,
        hdr=hdr,
        dv_profile=dv,
        interlaced=video.get("field_order") in ("tt", "bb", "tb", "bt"),
        has_audio=any(s.get("codec_type") == "audio" for s in streams),
        tonemap=_tonemap_mode(hdr),
    )
    cached.parent.mkdir(parents=True, exist_ok=True)
    cached.write_text(json.dumps(info.to_dict()))
    _probe_cache[key] = info
    return info


# --------------------------------------------------------------------------- colour pipeline

_vulkan: bool | None = None


def vulkan_available() -> bool:
    """libplacebo needs a Vulkan device (any GPU, or Mesa's software lavapipe)."""
    global _vulkan
    if _vulkan is None:
        try:
            run(
                [config.ffmpeg, "-v", "error", "-init_hw_device", "vulkan", "-f", "lavfi",
                 "-i", "color=c=black:s=64x64:d=0.04", "-vf", "libplacebo", "-f", "null", "-"],
                slot=False,
            )
            _vulkan = True
        except (FFmpegError, OSError):
            _vulkan = False
    return _vulkan


def _tonemap_mode(hdr: bool) -> str:
    if not hdr or config.tonemap == "none":
        return "none"
    if config.tonemap in ("libplacebo", "zscale"):
        return config.tonemap
    return "libplacebo" if vulkan_available() else "zscale"


def input_args(info: MediaInfo) -> list[str]:
    args: list[str] = []
    if info.tonemap == "libplacebo":
        args += ["-init_hw_device", "vulkan"]
    if config.hwaccel:
        args += ["-hwaccel", config.hwaccel]
    return args


def scale_chain(info: MediaInfo, w: int, h: int) -> str:
    """Filter chain: source -> SDR bt709 yuv420p at exactly w x h, square pixels."""
    parts = []
    if info.interlaced:
        parts.append("bwdif=0")
    if info.tonemap != "none" and info.width > 2.5 * w:
        # Tonemapping 4K is the slow part; shrink first (2x target keeps it sharp).
        parts.append(f"scale={even(w * 2)}:{even(h * 2)}:flags=fast_bilinear")
    if info.tonemap == "libplacebo":
        parts.append(
            f"libplacebo=w={w}:h={h}:frame_mixer=none:colorspace=bt709:color_primaries=bt709:color_trc=bt709:"
            "range=tv:tonemapping=auto:apply_dolbyvision=1:format=yuv420p"
        )
    elif info.tonemap == "zscale":
        parts.append(
            "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
            f"zscale=t=bt709:m=bt709:r=tv,format=yuv420p,scale={w}:{h}:flags=bicubic"
        )
    else:
        parts.append(f"scale={w}:{h}:flags=bicubic,format=yuv420p")
    parts.append("setsar=1")
    return ",".join(parts)


def size_for_width(info: MediaInfo, w: int) -> tuple[int, int]:
    return even(w), even(w / info.dar)


# --------------------------------------------------------------------------- thumbnails


def thumb_layout(info: MediaInfo) -> dict:
    base = 0.5 if info.duration <= 25 else 2.0
    interval = max(base, math.ceil(info.duration / 500 * 2) / 2)  # ~500 thumbs max, 0.5s steps
    count = max(1, math.ceil(info.duration / interval))
    tw, th = size_for_width(info, THUMB_W)
    per = TILE_COLS * TILE_ROWS
    return {
        "interval": interval,
        "count": count,
        "cols": TILE_COLS,
        "rows": TILE_ROWS,
        "perTile": per,
        "tiles": math.ceil(count / per),
        "thumbW": tw,
        "thumbH": th,
    }


def _cache_file(info: MediaInfo, name: str) -> Path:
    d = config.cache_dir / info.key
    d.mkdir(parents=True, exist_ok=True)
    return d / name


def _atomic(out: Path, produce) -> Path:
    """Run produce(tmp_path) once per output file, even with concurrent requests."""
    if out.exists():
        return out
    with _lock_for(str(out)):
        if out.exists():
            return out
        tmp = out.with_name(f".tmp-{out.name}")
        produce(tmp)
        os.replace(tmp, out)
    return out


_thumb_pool = ThreadPoolExecutor(max_workers=max(2, config.workers * 2), thread_name_prefix="thumb")


def _grab_keyframe(p: Path, t: float, dst: Path) -> bool:
    """Stream-copy the keyframe at/before t into a tiny file: no decode, minimal reads."""
    try:
        run([config.ffmpeg, "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", str(p), "-map", "0:v:0",
             "-frames:v", "1", "-c", "copy", str(dst)], slot=False)
        return dst.exists() and dst.stat().st_size > 0
    except Exception:
        return False


def _thumb(p: Path, info: MediaInfo, t: float, w: int, h: int) -> Image.Image:
    """Fallback: decode one thumb directly."""
    try:
        # GIFs use delta frames where skipping non-keyframes drops everything after frame 0.
        skip = [] if info.codec == "gif" else ["-skip_frame", "nokey"]
        out = run([config.ffmpeg, "-v", "error", *input_args(info), "-ss", f"{t:.3f}", *skip,
                   "-i", str(p), "-frames:v", "1", "-an", "-sn", "-dn", "-vf", scale_chain(info, w, h),
                   "-f", "image2pipe", "-c:v", "png", "-"], slot=False).stdout
        return Image.open(io.BytesIO(out)).convert("RGB")
    except Exception:
        return Image.new("RGB", (w, h), (16, 16, 16))


def _thumbs_batched(p: Path, info: MediaInfo, times: list[float], w: int, h: int) -> list[Image.Image] | None:
    """Copy each keyframe out in parallel, then decode + colour-convert them all in ONE ffmpeg.

    One process means one Vulkan/libplacebo init and keeps Dolby Vision metadata intact.
    Returns None if the container/codec doesn't survive the copy, so callers can fall back.
    """
    with tempfile.TemporaryDirectory(prefix="tile-", dir=config.cache_dir) as d:
        work = Path(d)
        ok = list(_thumb_pool.map(lambda jt: _grab_keyframe(p, jt[1], work / f"{jt[0]:03d}.mkv"),
                                  enumerate(times)))
        good = [j for j, flag in enumerate(ok) if flag]
        if not good:
            return None
        lst = work / "list.txt"
        lst.write_text("ffconcat version 1.0\n" + "".join(
            f"file '{(work / f'{j:03d}.mkv').as_posix()}'\n" for j in good))
        try:
            run([config.ffmpeg, "-v", "error", "-y", *input_args(info), "-f", "concat", "-safe", "0",
                 "-i", str(lst), "-an", "-sn", "-dn", "-vf", f"setpts=N/TB,{scale_chain(info, w, h)}",
                 "-fps_mode", "passthrough", str(work / "o_%03d.png")], slot=False)
        except FFmpegError:
            return None
        outs = sorted(work.glob("o_*.png"))
        if len(outs) != len(good):
            return None
        blank = Image.new("RGB", (w, h), (16, 16, 16))
        images = [blank] * len(times)
        for j, f in zip(good, outs):
            with Image.open(f) as im:
                images[j] = im.convert("RGB")
        return images


def tile(p: Path, info: MediaInfo, k: int) -> Path:
    lay = thumb_layout(info)
    per, interval, tw, th = lay["perTile"], lay["interval"], lay["thumbW"], lay["thumbH"]
    first = k * per
    times = [(first + j) * interval for j in range(min(per, lay["count"] - first))]
    out = _cache_file(info, f"tile_{interval}_{k}.jpg")

    def produce(tmp: Path):
        with _ffmpeg_slots:
            thumbs = None if info.codec == "gif" else _thumbs_batched(p, info, times, tw, th)
            if thumbs is None:
                thumbs = list(_thumb_pool.map(lambda t: _thumb(p, info, t, tw, th), times))
        sheet = Image.new("RGB", (tw * TILE_COLS, th * TILE_ROWS), (0, 0, 0))
        for j, im in enumerate(thumbs):
            sheet.paste(im, ((j % TILE_COLS) * tw, (j // TILE_COLS) * th))
        sheet.save(tmp, "JPEG", quality=80)

    return _atomic(out, produce)


def frame(p: Path, info: MediaInfo, t: float, w: int) -> Path:
    t = min(max(0.0, t), max(0.0, info.duration - 0.05))
    w, h = size_for_width(info, min(w, 1920))
    out = _cache_file(info, f"frame_{int(t * 1000)}_{w}.jpg")

    def produce(tmp: Path):
        run([config.ffmpeg, "-v", "error", "-y", *input_args(info), "-ss", f"{t:.3f}", "-i", str(p),
             "-frames:v", "1", "-an", "-sn", "-dn", "-vf", scale_chain(info, w, h), "-q:v", "3",
             "-f", "image2", str(tmp)])

    return _atomic(out, produce)


# --------------------------------------------------------------------------- proxies & shots


def proxy(p: Path, info: MediaInfo, start: float, dur: float) -> Path:
    start = max(0.0, start)
    dur = max(0.2, min(dur, info.duration - start))
    w, h = size_for_width(info, min(PROXY_MAX_W, info.height * info.dar))
    out = _cache_file(info, f"proxy_{int(start * 1000)}_{int(dur * 1000)}.mp4")

    def produce(tmp: Path):
        run([config.ffmpeg, "-v", "error", "-y", *input_args(info), "-ss", f"{start:.3f}", "-i", str(p),
             "-t", f"{dur:.3f}", "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
             "-vf", scale_chain(info, w, h),
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "25", "-g", "12", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", str(tmp)])

    return _atomic(out, produce)


_PTS_RE = re.compile(r"pts_time:([0-9.]+)")


def shots(p: Path, info: MediaInfo, start: float, dur: float, threshold: float = 0.2) -> list[float]:
    """Shot-cut times (absolute seconds) within [start, start+dur], detected on the cheap proxy."""
    px = proxy(p, info, start, dur)
    out = _cache_file(info, f"shots_{threshold}_{int(start * 1000)}_{int(dur * 1000)}.json")

    def produce(tmp: Path):
        proc = run([config.ffmpeg, "-hide_banner", "-i", str(px), "-an",
                    "-vf", f"scale=160:-2,select='gt(scene,{threshold})',showinfo", "-f", "null", "-"])
        times: list[float] = []
        for m in _PTS_RE.findall(proc.stderr.decode(errors="replace")):
            t = round(start + float(m), 3)
            if t > start + 0.05 and (not times or t - times[-1] > 0.4):
                times.append(t)
        tmp.write_text(json.dumps(times))

    return json.loads(_atomic(out, produce).read_text())


_SIL_START = re.compile(r"silence_start: (-?[0-9.]+)")
_SIL_END = re.compile(r"silence_end: (-?[0-9.]+)")


def pauses(p: Path, info: MediaInfo, start: float, end: float) -> list[list[float]]:
    """Quiet gaps (absolute [from, to]) in [start, end]: usually the breaks between lines of dialogue."""
    if not info.has_audio:
        return []
    out = _cache_file(info, f"pauses_v1_{int(start * 1000)}_{int(end * 1000)}.json")

    def produce(tmp: Path):
        proc = run([config.ffmpeg, "-hide_banner", "-ss", f"{start:.3f}", "-t", f"{end - start:.3f}", "-i", str(p),
                    "-vn", "-sn", "-dn", "-map", "0:a:0", "-af", "silencedetect=noise=-30dB:d=0.25",
                    "-f", "null", "-"])
        log = proc.stderr.decode(errors="replace")
        starts = [float(x) for x in _SIL_START.findall(log)]
        ends = [float(x) for x in _SIL_END.findall(log)]
        gaps = []
        for i, a in enumerate(starts):
            b = ends[i] if i < len(ends) else end - start
            gaps.append([round(start + max(0.0, a), 3), round(start + b, 3)])
        tmp.write_text(json.dumps(gaps))

    return json.loads(_atomic(out, produce).read_text())


def segments(p: Path, info: MediaInfo, start: float, end: float, min_len: float = 0.8) -> dict:
    """Suggest caption windows for a clip: split at camera cuts and at pauses between lines."""
    cuts: list[float] = []
    c = math.floor(start / 30) * 30  # same 30s chunks the preview player uses, so proxies are reused
    while c < end:
        cuts += shots(p, info, c, min(30.0, info.duration - c))
        c += 30
    cuts = sorted(x for x in set(cuts) if start + 0.1 < x < end - 0.1)
    gaps = [g for g in pauses(p, info, start, end) if g[1] - g[0] >= 0.3]
    # a quiet gap that touches the clip edge isn't a boundary
    mids = [round((a + b) / 2, 3) for a, b in gaps if a > start + 0.1 and b < end - 0.1]
    # Cuts are hard boundaries; pauses only add a split where no cut is nearby.
    kept: list[float] = []
    for b in cuts + mids:
        if b - start >= min_len and end - b >= min_len and all(abs(b - k) >= min_len for k in kept):
            kept.append(b)
    kept.sort()
    edges = [start, *kept, end]
    return {
        "cuts": cuts,
        "pauses": gaps,
        "segments": [[round(a, 3), round(b, 3)] for a, b in zip(edges, edges[1:])],
    }


# --------------------------------------------------------------------------- cache housekeeping


def prune_cache(max_gb: float) -> None:
    """Drop least-recently-modified per-file cache dirs until under max_gb."""
    dirs = []
    total = 0
    for d in config.cache_dir.iterdir():
        if not d.is_dir():
            continue
        size = sum(f.stat().st_size for f in d.iterdir() if f.is_file())
        dirs.append((d.stat().st_mtime, size, d))
        total += size
    limit = max_gb * 1024**3
    for _, size, d in sorted(dirs):
        if total <= limit:
            break
        for f in d.iterdir():
            f.unlink(missing_ok=True)
        d.rmdir()
        total -= size
