"""Sticker library: cut-out images (friends' faces, signs, …) kept for reuse."""

from __future__ import annotations

import io
import json
import re
import time
import uuid
from pathlib import Path

from fastapi import HTTPException
from PIL import Image, ImageOps

from .config import config

MAX_BYTES = 15 * 1024 * 1024
MAX_SIDE = 1024
_ID_RE = re.compile(r"^[0-9a-f]{12}$")
KINDS = ("face", "body", "free")
_haar_cascade = None
_haar_loaded = False


def _valid_kind(kind: str) -> str:
    if kind not in KINDS:
        raise HTTPException(400, f"kind must be one of: {', '.join(KINDS)}")
    return kind


def _valid_box(box: object) -> list[float]:
    if not isinstance(box, list) or len(box) != 4:
        raise HTTPException(400, "face_box must be [x0, y0, x1, y1]")
    try:
        vals = [round(max(0.0, min(1.0, float(v))), 4) for v in box]
    except (TypeError, ValueError):
        raise HTTPException(400, "face_box must contain numbers")
    if vals[2] <= vals[0] or vals[3] <= vals[1]:
        raise HTTPException(400, "face_box must have x1 > x0 and y1 > y0")
    return vals


def _yunet_path() -> Path | None:
    candidates = [
        Path(config.yunet_model) if config.yunet_model else None,
        config.data_dir / "models" / "face_detection_yunet_2023mar.onnx",
        Path(__file__).parent / "models" / "face_detection_yunet_2023mar.onnx",
    ]
    for p in candidates:
        if p and p.is_file():
            return p
    return None


def _get_haar():
    global _haar_cascade, _haar_loaded
    if _haar_loaded:
        return _haar_cascade
    _haar_loaded = True
    try:
        import cv2

        xml = Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml"
        if xml.is_file():
            clf = cv2.CascadeClassifier(str(xml))
            if not clf.empty():
                _haar_cascade = clf
    except Exception:
        _haar_cascade = None
    return _haar_cascade


def detect_face(im: Image.Image) -> list[float] | None:
    """Find the most prominent face inside a sticker image on the CPU.

    Returns [x0, y0, x1, y1] as fractions of the sticker image, or None if no face is found
    (or if OpenCV isn't available). Prefers OpenCV YuNet when its ONNX file is present and
    falls back to OpenCV's bundled Haar frontal-face cascade."""
    try:
        import cv2
        import numpy as np
    except ImportError:
        return None

    w, h = im.size
    if w < 24 or h < 24:
        return None

    try:
        # Composite transparent cutouts onto neutral grey and add a small border so tightly
        # cropped oval head stickers still give the detector context around the jaw/forehead.
        pad_x = max(8, int(round(w * 0.2)))
        pad_y = max(8, int(round(h * 0.2)))
        canvas = Image.new("RGB", (w + 2 * pad_x, h + 2 * pad_y), (128, 128, 128))
        rgba = im.convert("RGBA")
        canvas.paste(rgba, (pad_x, pad_y), rgba.getchannel("A"))

        cw, ch = canvas.size
        scale = min(1.0, 640.0 / max(cw, ch))
        if scale < 1.0:
            canvas = canvas.resize((max(1, int(round(cw * scale))), max(1, int(round(ch * scale)))), Image.LANCZOS)

        rgb = np.asarray(canvas, dtype=np.uint8)
        bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        bh, bw = bgr.shape[:2]

        best: tuple[float, float, float, float] | None = None

        yunet = _yunet_path()
        if yunet is not None and hasattr(cv2, "FaceDetectorYN"):
            det = cv2.FaceDetectorYN.create(str(yunet), "", (bw, bh), 0.6, 0.3, 10)
            _, faces = det.detect(bgr)
            if faces is not None and len(faces) > 0:
                # Pick highest-confidence face (tie-break by area)
                row = max(faces, key=lambda r: (float(r[-1]), float(r[2] * r[3])))
                best = (float(row[0]), float(row[1]), float(row[2]), float(row[3]))

        if best is None:
            clf = _get_haar()
            if clf is not None:
                gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
                gray = cv2.equalizeHist(gray)
                min_side = max(20, int(min(bw, bh) * 0.12))
                rects = clf.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=4, minSize=(min_side, min_side))
                if len(rects) > 0:
                    rx, ry, rw, rh = max(rects, key=lambda r: int(r[2]) * int(r[3]))
                    best = (float(rx), float(ry), float(rw), float(rh))

        if best is None:
            return None

        fx, fy, fw, fh = best
        # Map padded/scaled pixel coordinates back to [0, 1] fractions of the original sticker.
        x0 = max(0.0, min(1.0, (fx / scale - pad_x) / w))
        y0 = max(0.0, min(1.0, (fy / scale - pad_y) / h))
        x1 = max(0.0, min(1.0, ((fx + fw) / scale - pad_x) / w))
        y1 = max(0.0, min(1.0, ((fy + fh) / scale - pad_y) / h))
        if x1 - x0 < 0.05 or y1 - y0 < 0.05:
            return None
        return [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)]
    except Exception:
        return None


def guess_kind(face_box: list[float] | None) -> str:
    """Guess a new sticker's snapping kind: a face filling most of the image -> 'face'."""
    if not face_box:
        return "free"
    fw = face_box[2] - face_box[0]
    fh = face_box[3] - face_box[1]
    if fw * fh >= 0.20 or max(fw, fh) >= 0.45:
        return "face"
    return "free"


def _dir() -> Path:
    d = config.data_dir / "assets"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _check(asset_id: str) -> str:
    if not _ID_RE.match(asset_id):
        raise HTTPException(400, "bad asset id")
    return asset_id


def image_path(asset_id: str) -> Path:
    p = _dir() / f"{_check(asset_id)}.png"
    if not p.exists():
        raise HTTPException(404, "sticker not found")
    return p


def _open(raw: bytes) -> Image.Image:
    if len(raw) > MAX_BYTES:
        raise HTTPException(413, "image too large")
    try:
        im = Image.open(io.BytesIO(raw))
        im.load()
    except Exception:
        raise HTTPException(400, "not an image")
    return ImageOps.exif_transpose(im)


def _group_of(asset_id: str) -> str:
    f = _dir() / f"{_check(asset_id)}.json"
    if not f.exists():
        raise HTTPException(404, "sticker not found")
    return json.loads(f.read_text(encoding="utf-8")).get("group", asset_id)


def save(raw: bytes, name: str, group: str = "", variant: str = "", kind: str = "") -> dict:
    """A sticker image. Variations of the same photo share a `group` (the first one's id)."""
    if kind:
        _valid_kind(kind)
    if group:
        group = _group_of(group)  # accept any member's id
    im = _open(raw).convert("RGBA")
    im.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    bbox = im.getchannel("A").getbbox()  # trim fully transparent borders
    if bbox:
        im = im.crop(bbox)
    asset_id = uuid.uuid4().hex[:12]
    im.save(_dir() / f"{asset_id}.png", optimize=True)
    if group:  # variations share the group's name
        name = next((m["name"] for m in list_assets() if m["group"] == group), name)
    face_box = detect_face(im)
    resolved_kind = kind or guess_kind(face_box)
    meta = {
        "id": asset_id,
        "group": group or asset_id,
        "variant": variant.strip()[:60],
        "name": (name or "sticker").strip()[:60] or "sticker",
        "width": im.width,
        "height": im.height,
        "created": time.time(),
        "kind": resolved_kind,
        "face_box": face_box,
    }
    (_dir() / f"{asset_id}.json").write_text(json.dumps(meta), encoding="utf-8")
    return meta


def list_assets() -> list[dict]:
    items = []
    for f in _dir().glob("*.json"):
        try:
            meta = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if (_dir() / f"{meta['id']}.png").exists():
            meta.setdefault("group", meta["id"])
            meta.setdefault("variant", "")
            meta.setdefault("kind", "free")
            meta.setdefault("face_box", None)
            meta["sources"] = [k for k in SOURCES if (_dir() / f"{meta['group']}.{k}.png").exists()]
            items.append(meta)
    items.sort(key=lambda m: m["created"], reverse=True)
    return items


def rename(asset_id: str, name: str) -> dict:
    """Renames the whole group (all variations of the photo)."""
    return update(asset_id, name=name)


def update(
    asset_id: str,
    name: str | None = None,
    kind: str | None = None,
    face_box: list[float] | None = None,
    clear_face_box: bool = False,
) -> dict:
    """Update a sticker's name (whole group) and/or snapping kind / face_box (this variation)."""
    group = _group_of(asset_id)
    if kind is not None:
        _valid_kind(kind)
    valid_fb = _valid_box(face_box) if face_box is not None else None

    clean_name = name.strip()[:60] if name is not None else ""
    if clean_name:
        for m in list_assets():
            if m["group"] == group:
                f = _dir() / f"{m['id']}.json"
                meta = json.loads(f.read_text(encoding="utf-8"))
                meta["name"] = clean_name
                f.write_text(json.dumps(meta), encoding="utf-8")

    f = _dir() / f"{_check(asset_id)}.json"
    meta = json.loads(f.read_text(encoding="utf-8"))
    changed = False
    if kind is not None:
        meta["kind"] = kind
        changed = True
        # Legacy stickers upgraded to 'face' get on-demand CPU face detection for alignment.
        if kind == "face" and "face_box" not in meta and valid_fb is None and not clear_face_box:
            meta["face_box"] = detect_face(load(asset_id))
    if valid_fb is not None:
        meta["face_box"] = valid_fb
        changed = True
    elif clear_face_box:
        meta["face_box"] = None
        changed = True
    if changed:
        f.write_text(json.dumps(meta), encoding="utf-8")

    meta.setdefault("group", meta["id"])
    meta.setdefault("variant", "")
    meta.setdefault("kind", "free")
    meta.setdefault("face_box", None)
    meta["sources"] = [k for k in SOURCES if (_dir() / f"{meta['group']}.{k}.png").exists()]
    return meta


def delete(asset_id: str, whole_group: bool = False) -> None:
    group = _group_of(asset_id)
    members = [m["id"] for m in list_assets() if m["group"] == group]
    doomed = members if whole_group else [asset_id]
    for a in doomed:
        for ext in ("png", "json"):
            (_dir() / f"{_check(a)}.{ext}").unlink(missing_ok=True)
    if set(doomed) >= set(members):
        for k in SOURCES:
            (_dir() / f"{group}.{k}.png").unlink(missing_ok=True)


# The photo a sticker was made from ("photo") and its background-removed version ("cutout"),
# kept so more variations can be made later without re-uploading (or re-running the GPU).
SOURCES = ("photo", "cutout")
SOURCE_SIDE = 2048


def save_source(asset_id: str, kind: str, raw: bytes) -> None:
    if kind not in SOURCES:
        raise HTTPException(400, "kind must be photo or cutout")
    group = _group_of(asset_id)
    im = _open(raw)
    im = im.convert("RGBA" if kind == "cutout" or "A" in im.getbands() else "RGB")
    im.thumbnail((SOURCE_SIDE, SOURCE_SIDE), Image.LANCZOS)
    im.save(_dir() / f"{group}.{kind}.png", optimize=False, compress_level=6)


def source_path(asset_id: str, kind: str) -> Path:
    if kind not in SOURCES:
        raise HTTPException(400, "kind must be photo or cutout")
    p = _dir() / f"{_group_of(asset_id)}.{kind}.png"
    if not p.exists():
        raise HTTPException(404, "no source image kept for this sticker")
    return p


_cache: dict[str, Image.Image] = {}


def load(asset_id: str) -> Image.Image:
    if asset_id not in _cache:
        with Image.open(image_path(asset_id)) as im:
            _cache[asset_id] = im.convert("RGBA")
    return _cache[asset_id]
