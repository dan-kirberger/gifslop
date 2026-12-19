"""Debug snapshots: the browser posts its editor state, we add recent server activity and
save it under data/debug/ so a problem can be reproduced exactly (see App.tsx #/debug/<id>)."""

from __future__ import annotations

import collections
import json
import re
import threading
import time
import uuid

from fastapi import HTTPException

from . import gpu, jobs, media
from .config import config

_recent: collections.deque = collections.deque(maxlen=150)
_lock = threading.Lock()
_ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$")
_QUIET = ("/api/jobs/", "/api/media/tile", "/api/media/frame", "/api/assets/", "/api/status")


def record(method: str, path: str, query: str, status: int, ms: float, detail: str | None = None) -> None:
    if not path.startswith("/api/") or (status < 400 and path.startswith(_QUIET)):
        return
    with _lock:
        _recent.append({
            "at": time.strftime("%H:%M:%S"), "method": method, "path": path,
            "query": query[:300], "status": status, "ms": round(ms), **({"detail": detail[:500]} if detail else {}),
        })


def _dir():
    d = config.data_dir / "debug"
    d.mkdir(parents=True, exist_ok=True)
    return d


def save(client: dict) -> dict:
    snap_id = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:4]
    with _lock:
        recent = list(_recent)
    failed = [j.to_dict() for j in list(jobs._jobs.values())[-40:] if j.status == "error"]
    data = {
        "id": snap_id,
        "saved": time.strftime("%Y-%m-%d %H:%M:%S"),
        "client": client,
        "server": {
            "recent_requests": recent,
            "failed_jobs": [{k: v for k, v in j.items() if k != "result"} for j in failed],
            "gpu": gpu.health(),
            "vulkan": media.vulkan_available(),
        },
    }
    (_dir() / f"{snap_id}.json").write_text(json.dumps(data, indent=1), encoding="utf-8")
    return {"id": snap_id, "file": f"debug/{snap_id}.json"}


def load(snap_id: str) -> dict:
    f = _dir() / f"{snap_id}.json"
    if not _ID_RE.match(snap_id) or not f.exists():
        raise HTTPException(404, "no such snapshot")
    return json.loads(f.read_text(encoding="utf-8"))
