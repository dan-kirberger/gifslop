"""Browsing the media folders: listing and name parsing. Search lives in search.py."""

import os
import re
from pathlib import Path

from fastapi import HTTPException

from .config import config

VIDEO_EXTS = {
    ".mkv", ".mp4", ".m4v", ".avi", ".mov", ".wmv", ".ts", ".m2ts", ".mpg", ".mpeg",
    ".webm", ".flv", ".divx", ".ogm", ".vob",
}

_EP_RE = re.compile(r"[Ss](\d{1,2})[ ._-]?[Ee](\d{1,3})")
_X_RE = re.compile(r"\b(\d{1,2})x(\d{2,3})\b")
_JUNK_RE = re.compile(
    r"\b(2160p|1080p|720p|480p|web[- .]?dl|webrip|bluray|remux|hdtv|x26[45]|h\.?26[45]|hevc|"
    r"ddp?5\.1|atmos|truehd|dts|aac|ac3|hdr10?|dv|nf|amzn|dsnp|hmax|uhd|multi|proper|repack|"
    r"internal|10bit|dubbed|subbed)\b.*$",
    re.I,
)


def natural_key(s: str):
    return [int(p) if p.isdigit() else p.lower() for p in re.split(r"(\d+)", s)]


def resolve(rel: str) -> Path:
    """Map a library-relative path (or `_uploads/<file>`) to an absolute path, refusing escapes."""
    from . import uploads

    if uploads.is_upload_path(rel):
        return uploads.resolve_upload(rel)
    root = config.media_root.resolve()
    p = (root / rel.lstrip("/\\")).resolve()
    if p != root and root not in p.parents:
        raise HTTPException(400, "path outside media root")
    if not p.exists():
        raise HTTPException(404, "not found")
    return p


def to_rel(p: Path) -> str:
    return p.resolve().relative_to(config.media_root.resolve()).as_posix()


def parse_name(filename: str) -> dict:
    """Pull season/episode/title out of a scene-ish or Sonarr-ish filename."""
    stem = Path(filename).stem
    out: dict = {"title": stem}
    m = _EP_RE.search(stem) or _X_RE.search(stem)
    if m:
        out["season"], out["episode"] = int(m.group(1)), int(m.group(2))
        after = stem[m.end():]
        # "Show - S04E01 - Kamp Krusty" -> "Kamp Krusty"
        if " " not in stem:  # scene-style dotted names; keep "Mr. Plow" intact otherwise
            after = after.replace(".", " ")
        after = _JUNK_RE.sub("", after).strip(" -_.")
        after = re.sub(r"^(?:19|20)\d{2}\b", "", after).strip(" -_.")  # scene names: S01E01.2024.2160p
        out["title"] = after or f"Episode {out['episode']}"
    else:
        out["title"] = _JUNK_RE.sub("", stem.replace(".", " ")).strip(" -_.") or stem
    return out


def libraries() -> list[dict]:
    root = config.media_root
    if config.libraries:
        names = [n for n in config.libraries if (root / n).is_dir()]
    else:
        names = sorted((e.name for e in os.scandir(root) if e.is_dir() and not e.name.startswith(".")), key=natural_key)
    return [{"name": n, "path": n} for n in names]


def browse(rel: str) -> dict:
    if not rel:
        return {"path": "", "dirs": libraries(), "files": []}
    p = resolve(rel)
    if not p.is_dir():
        raise HTTPException(400, "not a folder")
    dirs, files = [], []
    with os.scandir(p) as it:
        for e in it:
            if e.name.startswith("."):
                continue
            if e.is_dir():
                dirs.append({"name": e.name, "path": f"{rel}/{e.name}"})
            elif Path(e.name).suffix.lower() in VIDEO_EXTS:
                st = e.stat()
                files.append({"name": e.name, "path": f"{rel}/{e.name}", "size": st.st_size, **parse_name(e.name)})
    dirs.sort(key=lambda d: natural_key(d["name"]))
    files.sort(key=lambda f: (f.get("season", 0), f.get("episode", 0), natural_key(f["name"])))
    return {"path": rel, "dirs": dirs, "files": files}
