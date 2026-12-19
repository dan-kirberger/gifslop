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


def save(raw: bytes, name: str, group: str = "", variant: str = "") -> dict:
    """A sticker image. Variations of the same photo share a `group` (the first one's id)."""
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
    meta = {
        "id": asset_id,
        "group": group or asset_id,
        "variant": variant.strip()[:60],
        "name": (name or "sticker").strip()[:60] or "sticker",
        "width": im.width,
        "height": im.height,
        "created": time.time(),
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
            meta["sources"] = [k for k in SOURCES if (_dir() / f"{meta['group']}.{k}.png").exists()]
            items.append(meta)
    items.sort(key=lambda m: m["created"], reverse=True)
    return items


def rename(asset_id: str, name: str) -> dict:
    """Renames the whole group (all variations of the photo)."""
    group = _group_of(asset_id)
    name = name.strip()[:60]
    out = {}
    for m in list_assets():
        if m["group"] == group and name:
            f = _dir() / f"{m['id']}.json"
            meta = json.loads(f.read_text(encoding="utf-8"))
            meta["name"] = name
            f.write_text(json.dumps(meta), encoding="utf-8")
            if m["id"] == asset_id:
                out = meta
    return out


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
