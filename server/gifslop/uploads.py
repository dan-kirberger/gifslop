"""User-uploaded videos and animated GIFs stored in GIFSLOP_DATA_DIR/uploads/."""

from __future__ import annotations

import json
import os
import re
import shutil
import time
import uuid
from pathlib import Path

from fastapi import HTTPException, Request
from starlette.concurrency import run_in_threadpool

from . import media
from .config import config

PREFIX = "_uploads"
_ID_RE = re.compile(r"^[0-9a-f]{12}$")
_FILE_RE = re.compile(r"^([0-9a-f]{12})(\.[a-z0-9]{1,8})$")

# Accepted extensions (superset of library video extensions, plus animated GIF).
UPLOAD_EXTS = {
    ".mkv", ".mp4", ".m4v", ".avi", ".mov", ".wmv", ".ts", ".m2ts", ".mpg", ".mpeg",
    ".webm", ".flv", ".divx", ".ogm", ".vob", ".gif", ".ogv", ".3gp",
}

_CTYPE_EXT = {
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-matroska": ".mkv",
    "video/x-msvideo": ".avi",
    "video/ogg": ".ogv",
    "video/mpeg": ".mpeg",
    "video/3gpp": ".3gp",
}


def _dir() -> Path:
    d = config.uploads_dir
    d.mkdir(parents=True, exist_ok=True)
    return d


def is_upload_path(rel: str) -> bool:
    clean = rel.lstrip("/\\")
    return clean == PREFIX or clean.startswith(f"{PREFIX}/") or clean.startswith(f"{PREFIX}\\")


def resolve_upload(rel: str) -> Path:
    """Resolve `_uploads/<id>.<ext>` to a real file inside uploads_dir, refusing escapes."""
    clean = rel.lstrip("/\\").replace("\\", "/")
    parts = clean.split("/")
    if len(parts) != 2 or parts[0] != PREFIX:
        raise HTTPException(400, "invalid upload path")
    name = parts[1]
    if not _FILE_RE.match(name):
        raise HTTPException(400, "invalid upload path")
    root = _dir().resolve()
    p = (root / name).resolve()
    if p.parent != root:
        raise HTTPException(400, "invalid upload path")
    if not p.is_file():
        raise HTTPException(404, "upload not found")
    return p


def _meta_path(upload_id: str) -> Path:
    if not _ID_RE.match(upload_id):
        raise HTTPException(400, "bad upload id")
    return _dir() / f"{upload_id}.json"


def load_upload(upload_id: str) -> dict | None:
    f = _meta_path(upload_id)
    if not f.is_file():
        return None
    try:
        meta = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not (_dir() / meta.get("file", "")).is_file():
        return None
    return meta


def meta_for_path(rel: str) -> dict | None:
    if not is_upload_path(rel):
        return None
    clean = rel.lstrip("/\\").replace("\\", "/")
    parts = clean.split("/")
    if len(parts) != 2:
        return None
    m = _FILE_RE.match(parts[1])
    if not m:
        return None
    return load_upload(m.group(1))


def display_name(rel: str, fallback: str) -> str:
    meta = meta_for_path(rel)
    return meta["name"] if meta and meta.get("name") else fallback


def _sanitize_name(filename: str, fallback_ext: str) -> tuple[str, str]:
    raw = (filename or "").replace("\\", "/").split("/")[-1]
    raw = "".join(ch for ch in raw if ch >= " " and ch not in '<>:"|?*').strip()
    if not raw:
        raw = f"upload{fallback_ext}"
    ext = Path(raw).suffix.lower()
    if ext not in UPLOAD_EXTS:
        if fallback_ext in UPLOAD_EXTS:
            ext = fallback_ext
            if not Path(raw).suffix:
                raw = f"{raw}{ext}"
        else:
            raise HTTPException(
                400,
                f"unsupported file type '{ext or 'unknown'}' — upload a video (MP4, MOV, WebM, MKV…) or animated GIF",
            )
    return raw[:140], ext


def _finalize(tmp: Path, upload_id: str, ext: str, name: str, size: int, owner: dict | None) -> dict:
    try:
        info = media.probe(tmp)
    except media.FFmpegError as e:
        tmp.unlink(missing_ok=True)
        raise HTTPException(422, f"can't read video or GIF: {e}")

    tmp_key = info.key
    media.drop_probe_cache(tmp_key)
    shutil.rmtree(config.cache_dir / tmp_key, ignore_errors=True)

    if info.duration < 0.05:
        tmp.unlink(missing_ok=True)
        raise HTTPException(422, "file must be a playable video or animated GIF (at least 2 frames)")

    dest = _dir() / f"{upload_id}{ext}"
    os.replace(tmp, dest)
    # Probe the final destination so its probe.json is cached under the final path's file_key.
    try:
        info = media.probe(dest)
    except media.FFmpegError as e:
        dest.unlink(missing_ok=True)
        raise HTTPException(422, f"can't read video or GIF: {e}")

    from .library import parse_name

    parsed = parse_name(name)
    meta = {
        "id": upload_id,
        "file": dest.name,
        "path": f"{PREFIX}/{dest.name}",
        "name": name,
        "title": parsed.get("title") or Path(name).stem,
        "size": size,
        "duration": info.duration,
        "width": info.width,
        "height": info.height,
        "fps": info.fps,
        "codec": info.codec,
        "has_audio": info.has_audio,
        "created": time.time(),
        "owner": {"id": owner["id"], "name": owner["name"]} if owner else None,
    }
    _meta_path(upload_id).write_text(json.dumps(meta), encoding="utf-8")
    return {**meta, "mine": True}


async def save_request(request: Request, filename: str, owner: dict | None) -> dict:
    """Stream raw video/GIF bytes from `request` to disk, probe with ffprobe, and store metadata."""
    ctype = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    fallback_ext = _CTYPE_EXT.get(ctype, "")
    clean_name, ext = _sanitize_name(filename, fallback_ext)
    max_bytes = config.max_upload_mb * 1024 * 1024

    upload_id = uuid.uuid4().hex[:12]
    tmp = _dir() / f".tmp-{upload_id}{ext}"
    total = 0
    try:
        with open(tmp, "wb") as f:
            async for chunk in request.stream():
                if not chunk:
                    continue
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(413, f"file is larger than the {config.max_upload_mb} MB limit")
                f.write(chunk)
        if total == 0:
            raise HTTPException(400, "empty upload")
    except Exception:
        tmp.unlink(missing_ok=True)
        raise

    return await run_in_threadpool(_finalize, tmp, upload_id, ext, clean_name, total, owner)


def list_uploads(user_id: str | None = None) -> list[dict]:
    items = []
    for f in _dir().glob("*.json"):
        try:
            meta = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not (_dir() / meta.get("file", "")).is_file():
            continue
        items.append({
            **meta,
            "mine": user_id is not None and (meta.get("owner") or {}).get("id") == user_id,
        })
    items.sort(key=lambda m: m.get("created", 0), reverse=True)
    return items


def delete_upload(upload_id: str) -> None:
    meta = load_upload(upload_id)
    if not meta:
        raise HTTPException(404, "upload not found")
    media_file = _dir() / meta["file"]
    # Clean up cached thumbnails/proxies for this file before removing it.
    try:
        if media_file.is_file():
            key = media.file_key(media_file)
            media.drop_probe_cache(key)
            shutil.rmtree(config.cache_dir / key, ignore_errors=True)
    except OSError:
        pass
    media_file.unlink(missing_ok=True)
    _meta_path(upload_id).unlink(missing_ok=True)
