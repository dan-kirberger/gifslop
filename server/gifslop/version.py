"""Which build is running, and which one ran before it.

CI bakes GIFSLOP_VERSION (a UTC date-time, e.g. 2026.12.19-1717 — also the image tag),
GIFSLOP_COMMIT, GIFSLOP_BUILT and GIFSLOP_REPO into the Docker image. A dev checkout is "dev".
On startup we remember the version in data/version.json so the UI can say "updated from X".
"""

import json
import os
import time

from .config import config

VERSION = os.environ.get("GIFSLOP_VERSION") or "dev"
COMMIT = os.environ.get("GIFSLOP_COMMIT", "")
BUILT = os.environ.get("GIFSLOP_BUILT", "")
REPO = os.environ.get("GIFSLOP_REPO", "").rstrip("/")
_FILE = config.data_dir / "version.json"
_state: dict = {}


def note_startup() -> None:
    """Record this version; if it differs from the last run's, keep that as `previous`."""
    global _state
    try:
        old = json.loads(_FILE.read_text("utf-8"))
    except (OSError, ValueError):
        old = {}
    cur = old.get("current") or {}
    if cur.get("version") == VERSION and cur.get("commit") == COMMIT:
        _state = old
        return
    _state = {
        "current": {"version": VERSION, "commit": COMMIT},
        "previous": cur or None,
        "since": time.time(),
    }
    try:
        tmp = _FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(_state, indent=1), "utf-8")
        tmp.replace(_FILE)
    except OSError:
        pass


def info() -> dict:
    prev = _state.get("previous") or None
    changes = ""
    if REPO and COMMIT:
        changes = (f"{REPO}/compare/{prev['commit']}...{COMMIT}" if prev and prev.get("commit")
                   else f"{REPO}/commits/{COMMIT}")
    return {
        "version": VERSION,
        "commit": COMMIT[:7],
        "built": BUILT,
        "repo": REPO,
        "previous": prev and {"version": prev.get("version", ""), "commit": (prev.get("commit") or "")[:7]},
        "since": _state.get("since"),
        "changes": changes,
    }
