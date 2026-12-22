"""Final renders: clip + stickers + captions -> GIF (gifski) or MP4 (x264).

Frames are decoded by ffmpeg, composited one by one in Python (so animated stickers can
move/scale/rotate per frame exactly like the browser preview), then encoded."""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Literal

from PIL import Image, ImageDraw, ImageFont
from pydantic import BaseModel, Field

from . import assets, media, uploads
from .config import FONT_PATH, config
from .jobs import Job
from .library import parse_name, resolve

ASPECTS = {"1:1": 1.0, "9:16": 9 / 16, "16:9": 16 / 9, "4:3": 4 / 3}


class Caption(BaseModel):
    text: str
    x: float = 0.5  # centre, fraction of width
    y: float = 0.85  # centre, fraction of height
    size: float = 0.12  # font size, fraction of height
    color: str = "#ffffff"
    stroke: str = "#000000"
    uppercase: bool = True
    # Absolute source times (seconds). None = the whole clip.
    start: float | None = None
    end: float | None = None


class Keyframe(BaseModel):
    t: float  # absolute source seconds
    x: float = 0.5  # centre, fraction of output width
    y: float = 0.5  # centre, fraction of output height
    scale: float = 0.3  # sticker height, fraction of output height
    rotation: float = 0.0  # degrees, clockwise


class Layer(BaseModel):
    asset: str
    keyframes: list[Keyframe] = Field(min_length=1)
    animate: bool = False  # False: keyframes[0] applies for the whole clip
    flip: bool = False
    opacity: float = Field(1.0, ge=0, le=1)
    start: float | None = None  # absolute source seconds; None = whole clip
    end: float | None = None
    flips: list[float] = []  # moments where the sticker turns to face the other way


def flip_at(layer: Layer, t: float) -> bool:
    """Mirrors flipAt() in web/src/layers.ts."""
    return layer.flip ^ (sum(1 for f in layer.flips if f <= t) % 2 == 1)


def transform_at(layer: Layer, t: float) -> Keyframe:
    """Mirrors transformAt() in web/src/layers.ts."""
    kfs = layer.keyframes
    if not layer.animate or len(kfs) == 1:
        return kfs[0]
    kfs = sorted(kfs, key=lambda k: k.t)
    if t <= kfs[0].t:
        return kfs[0]
    if t >= kfs[-1].t:
        return kfs[-1]
    for a, b in zip(kfs, kfs[1:]):
        if a.t <= t <= b.t:
            f = (t - a.t) / (b.t - a.t) if b.t > a.t else 0.0
            def lerp(u: float, v: float, f: float = f) -> float:
                return u + (v - u) * f

            return Keyframe(t=t, x=lerp(a.x, b.x), y=lerp(a.y, b.y), scale=lerp(a.scale, b.scale),
                            rotation=lerp(a.rotation, b.rotation))
    return kfs[-1]


class ExportRequest(BaseModel):
    path: str
    start: float
    end: float
    format: Literal["gif", "mp4"] = "gif"
    width: int = Field(480, ge=64, le=3840)
    fps: float = Field(15, ge=1, le=60)  # gif only; mp4 keeps source fps
    aspect: Literal["source", "1:1", "9:16", "16:9", "4:3"] = "source"
    crop_pos: float = Field(0.5, ge=0, le=1)  # where the crop window sits (0 = left/top)
    captions: list[Caption] = []
    layers: list[Layer] = []
    quality: int = Field(90, ge=1, le=100)  # gifski quality
    name: str | None = None
    private: bool = False  # only the person who made it sees it
    # the editor's own state (in/out, captions, unbaked stickers incl. following) so
    # "Edit again" on any device reopens exactly this; opaque to the server
    clip: dict | None = None


# --------------------------------------------------------------------------- captions
# The browser preview (web/src/captions.ts) mirrors this layout; keep them in sync.

LINE_HEIGHT = 1.1
MAX_WIDTH = 0.92


def _wrap(text: str, font: ImageFont.FreeTypeFont, max_w: float) -> list[str]:
    lines: list[str] = []
    for para in text.split("\n"):
        cur = ""
        for word in para.split():
            trial = f"{cur} {word}".strip()
            if cur and font.getlength(trial) > max_w:
                lines.append(cur)
                cur = word
            else:
                cur = trial
        lines.append(cur)
    return lines


def caption_overlay(captions: list[Caption], w: int, h: int) -> Image.Image:
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    for c in captions:
        text = c.text.upper() if c.uppercase else c.text
        if not text.strip():
            continue
        px = max(8, round(c.size * h))
        font = ImageFont.truetype(str(FONT_PATH), px)
        stroke = max(1, round(px * 0.07))
        lines = _wrap(text, font, w * MAX_WIDTH)
        lh = px * LINE_HEIGHT
        for i, line in enumerate(lines):
            cy = c.y * h + (i - (len(lines) - 1) / 2) * lh
            draw.text((c.x * w, cy), line, font=font, fill=c.color, anchor="mm",
                      stroke_width=stroke, stroke_fill=c.stroke)
    return img


# --------------------------------------------------------------------------- geometry


def geometry(info: media.MediaInfo, width: int, aspect: str, pos: float) -> dict:
    """Scale size (sw, sh) and crop window (W, H, x, y) for the requested output."""
    d = info.dar
    a = d if aspect == "source" else ASPECTS[aspect]
    W = media.even(width)
    H = media.even(W / a)
    if a <= d:  # output narrower than source: fit height, crop sides
        sh, sw = H, max(W, media.even(H * d))
        x, y = round(pos * (sw - W)), 0
    else:  # output wider: fit width, crop top/bottom
        sw, sh = W, max(H, media.even(W / d))
        x, y = 0, round(pos * (sh - H))
    return {"sw": sw, "sh": sh, "W": W, "H": H, "x": x, "y": y}


# --------------------------------------------------------------------------- compositing


class Compositor:
    def __init__(self, req: ExportRequest, w: int, h: int):
        self.w, self.h = w, h
        self.layers = req.layers
        self._stickers: dict[tuple, Image.Image] = {}
        self.captions = []
        for c in req.captions:
            if not c.text.strip():
                continue
            img = caption_overlay([c], w, h)
            box = img.getbbox()
            if box:
                self.captions.append((c, img.crop(box), box[:2]))

    def _sticker(self, layer: Layer, kf: Keyframe, flip: bool) -> Image.Image:
        src = assets.load(layer.asset)
        th = max(2, round(kf.scale * self.h))
        tw = max(2, round(th * src.width / src.height))
        rot = round(kf.rotation, 1)
        key = (layer.asset, tw, th, rot, flip, round(layer.opacity, 2))
        im = self._stickers.get(key)
        if im is None:
            im = src.resize((tw, th), Image.LANCZOS)
            if flip:
                im = im.transpose(Image.FLIP_LEFT_RIGHT)
            if rot:
                im = im.rotate(-rot, resample=Image.BICUBIC, expand=True)
            if layer.opacity < 1:
                im.putalpha(im.getchannel("A").point(lambda a: round(a * layer.opacity)))
            if len(self._stickers) > 400:
                self._stickers.clear()
            self._stickers[key] = im
        return im

    def frame(self, base: Image.Image, t: float) -> Image.Image:
        for layer in self.layers:
            if layer.start is not None and layer.end is not None and not (layer.start <= t < layer.end):
                continue
            kf = transform_at(layer, t)
            im = self._sticker(layer, kf, flip_at(layer, t))
            base.paste(im, (round(kf.x * self.w - im.width / 2), round(kf.y * self.h - im.height / 2)), im)
        for c, img, pos in self.captions:
            if c.start is not None and c.end is not None and not (c.start <= t < c.end):
                continue
            base.paste(img, pos, img)
        return base


# --------------------------------------------------------------------------- render


def _tail(f) -> str:
    f.seek(0)
    return "\n".join(f.read().decode(errors="replace").strip().splitlines()[-8:])


def export(req: ExportRequest, job: Job, owner: dict | None = None) -> dict:
    src = resolve(req.path)
    info = media.probe(src)
    start = max(0.0, req.start)
    end = min(info.duration, req.end)
    dur = end - start
    if dur <= 0.05:
        raise ValueError("clip is empty")
    if dur > 120:
        raise ValueError("clip is longer than 2 minutes")
    for layer in req.layers:
        assets.image_path(layer.asset)  # fail early if a sticker was deleted

    g = geometry(info, req.width, req.aspect, req.crop_pos)
    W, H = g["W"], g["H"]
    fps = req.fps if req.format == "gif" else info.fps
    n_frames = max(1, round(dur * fps))
    export_id = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    out = config.exports_dir / f"{export_id}.{req.format}"
    work = Path(tempfile.mkdtemp(prefix="gifslop-", dir=config.data_dir))
    comp = Compositor(req, W, H)
    try:
        chain = (f"fps={fps},{media.scale_chain(info, g['sw'], g['sh'])},"
                 f"crop={W}:{H}:{g['x']}:{g['y']},format=rgb24")
        dec_err = open(work / "dec.log", "w+b")
        dec = subprocess.Popen(
            [config.ffmpeg, "-v", "error", *media.input_args(info), "-ss", f"{start:.3f}", "-t", f"{dur:.3f}",
             "-i", str(src), "-an", "-sn", "-dn", "-vf", chain, "-frames:v", str(n_frames),
             "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
            stdout=subprocess.PIPE, stderr=dec_err)
        enc = None
        frames_dir = work / "frames"
        if req.format == "mp4":
            enc_err = open(work / "enc.log", "w+b")
            enc = subprocess.Popen(
                [config.ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
                 "-r", f"{fps}", "-i", "pipe:0", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(src),
                 "-map", "0:v", "-map", "1:a:0?", "-shortest",
                 "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                 "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                 "-c:v", "libx264", "-preset", "medium", "-crf", "18",
                 "-c:a", "aac", "-b:a", "192k", "-ac", "2", "-movflags", "+faststart", str(out)],
                stdin=subprocess.PIPE, stderr=enc_err)
        else:
            frames_dir.mkdir()

        job.stage = "rendering"
        size = W * H * 3
        assert dec.stdout
        i = 0
        while True:
            buf = dec.stdout.read(size)
            if len(buf) < size:
                break
            frame = comp.frame(Image.frombuffer("RGB", (W, H), buf, "raw", "RGB", 0, 1).copy(), start + i / fps)
            if enc:
                assert enc.stdin
                enc.stdin.write(frame.tobytes())
            else:
                frame.save(frames_dir / f"{i:05d}.png", compress_level=1)
            i += 1
            job.progress = 0.9 * min(1.0, i / n_frames) if enc else 0.6 * min(1.0, i / n_frames)
        if dec.wait() != 0:
            raise media.FFmpegError(_tail(dec_err) or "decode failed")
        if i == 0:
            raise media.FFmpegError("no frames decoded")

        if enc:
            assert enc.stdin
            enc.stdin.close()
            job.stage = "finishing"
            if enc.wait() != 0:
                raise media.FFmpegError(_tail(enc_err) or "encode failed")
        else:
            job.stage = "encoding gif"
            names = sorted(f.name for f in frames_dir.iterdir())
            if config.gifski:
                _gifski(frames_dir, names, req, out)
            else:
                media.run([config.ffmpeg, "-v", "error", "-y", "-framerate", f"{fps}", "-i", str(frames_dir / "%05d.png"),
                           "-filter_complex", "split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a",
                           str(out)], slot=False)
    finally:
        for f in (locals().get("dec_err"), locals().get("enc_err")):
            if f:
                f.close()
        shutil.rmtree(work, ignore_errors=True)

    display = uploads.display_name(req.path, src.name)
    title = parse_name(display)
    label = title.get("title", Path(display).stem)
    if "season" in title:
        label = f"S{title['season']:02d}E{title['episode']:02d} {label}"
    meta = {
        "id": export_id,
        "file": out.name,
        "format": req.format,
        "name": req.name or f"{label} @ {int(start // 60)}:{int(start % 60):02d}",
        "source": req.path,
        "start": start,
        "end": end,
        "width": W,
        "height": H,
        "size": out.stat().st_size,
        "created": time.time(),
        "owner": {"id": owner["id"], "name": owner["name"]} if owner else None,
        "private": req.private,
        "request": req.model_dump(exclude={"clip"}),
        "clip": req.clip,
    }
    (config.exports_dir / f"{export_id}.json").write_text(json.dumps(meta), encoding="utf-8")
    return meta


def _gifski(frames: Path, names: list[str], req: ExportRequest, out: Path) -> None:
    # Run inside the frames dir with bare names so long clips don't hit command-line limits.
    proc = subprocess.run(
        [config.gifski, "--fps", f"{req.fps:g}", "--quality", str(req.quality), "-o", str(out.resolve()), *names],
        cwd=frames, capture_output=True, text=True,
    )
    if proc.returncode != 0:
        raise media.FFmpegError(proc.stderr.strip()[-500:] or "gifski failed")


def load_export(export_id: str) -> dict | None:
    f = config.exports_dir / f"{export_id}.json"
    if not f.is_file() or f.parent != config.exports_dir:
        return None
    try:
        meta = json.loads(f.read_text())
    except (OSError, ValueError):
        return None
    return meta if (config.exports_dir / meta["file"]).exists() else None


def save_export_meta(meta: dict) -> None:
    (config.exports_dir / f"{meta['id']}.json").write_text(json.dumps(meta), encoding="utf-8")


def can_see(meta: dict, user_id: str) -> bool:
    owner = (meta.get("owner") or {}).get("id")
    return not meta.get("private") or owner is None or owner == user_id


def clip_of(meta: dict) -> dict:
    """Editor state to reopen an export. Older exports only kept the render request:
    rebuild what we can (times, captions, stickers as baked keyframes)."""
    if meta.get("clip"):
        return meta["clip"]
    req = meta.get("request") or {}
    from .assets import list_assets  # local import: assets imports nothing from here, but keep render light

    names = {a["id"]: a["name"] for a in list_assets()}
    layers = []
    for i, layer in enumerate(req.get("layers") or []):
        layers.append({**layer, "id": f"x{i}{meta['id'][-4:]}", "name": names.get(layer.get("asset"), "sticker")})
    caps = [{**c, "id": c.get("id") or f"c{i}{meta['id'][-4:]}"} for i, c in enumerate(req.get("captions") or [])]
    return {"inT": meta["start"], "outT": meta["end"], "t": meta["start"], "captions": caps, "layers": layers}


def list_exports(user_id: str | None = None) -> list[dict]:
    """Newest first, without the bulky request/clip; private ones only for their owner."""
    items = []
    for f in config.exports_dir.glob("*.json"):
        try:
            meta = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        if not (config.exports_dir / meta["file"]).exists():
            continue
        if user_id is not None and not can_see(meta, user_id):
            continue
        light = {k: v for k, v in meta.items() if k not in ("request", "clip")}
        light["mine"] = user_id is not None and (meta.get("owner") or {}).get("id") == user_id
        items.append(light)
    items.sort(key=lambda m: m["created"], reverse=True)
    return items


def delete_export(export_id: str) -> None:
    for f in config.exports_dir.glob(f"{export_id}.*"):
        if f.stem == export_id:
            f.unlink(missing_ok=True)
