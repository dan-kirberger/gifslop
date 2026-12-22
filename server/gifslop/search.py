"""Search across every show, movie and episode.

One background walk of the libraries indexes every video file by show, episode code and
episode title (Sonarr/Radarr style names carry those), so "kamp krusty" lands on the
episode directly. Kodi-style .nfo files next to the videos add plot summaries, so
"bart summer camp" finds it too. Plots are cached on disk by mtime, so re-reading the
(possibly network) drives only touches new files.
"""

import html
import json
import logging
import os
import re
import threading
import time
from pathlib import Path

from .config import config
from .library import VIDEO_EXTS, libraries, natural_key, parse_name

log = logging.getLogger("gifslop.search")

REFRESH = 600  # re-walk at most every 10 minutes, in the background
PLOTS_FILE = config.data_dir / "search-plots.json"
_SAMPLE_RE = re.compile(r"(^|[ ._-])sample([ ._-]|$)", re.I)

_lock = threading.Lock()
_ready = threading.Event()
_index: list[dict] = []
_built = 0.0
_building = False
_plots: dict[str, list] = {}  # nfo rel path -> [mtime, title, plot]


def norm(s: str) -> str:
    """Lowercase, '&' -> 'and', apostrophes dropped, other punctuation -> spaces."""
    s = s.lower().replace("&", " and ")
    s = re.sub(r"['’`]", "", s)
    return " " + " ".join(re.findall(r"[a-z0-9]+", s)) + " "


def _codes(season: int | None, episode: int | None) -> str:
    if season is None or episode is None:
        return ""
    return f"s{season:02d}e{episode:02d} s{season}e{episode} {season}x{episode:02d} season {season}"


# ---- building -------------------------------------------------------------------------

def _scan(lib: str) -> tuple[list[dict], dict[str, list[dict]], list[str]]:
    """Walk one library. Returns (title folders, videos per title folder, nfo paths)."""
    root = config.media_root / lib
    folders: list[dict] = []
    videos: dict[str, list[dict]] = {}
    nfos: list[str] = []

    def walk(d: Path, rel: str, title: str | None, depth: int):
        try:
            it = os.scandir(d)
        except OSError:
            return
        with it:
            for e in it:
                if e.name.startswith(".") or e.name.startswith("@"):
                    continue
                r = f"{rel}/{e.name}"
                try:
                    if e.is_dir():
                        if depth == 0:
                            folders.append({"kind": "folder", "name": e.name, "path": r, "library": lib})
                            walk(Path(e.path), r, r, 1)
                        elif depth < 4:
                            walk(Path(e.path), r, title, depth + 1)
                        continue
                    ext = Path(e.name).suffix.lower()
                    if ext == ".nfo":
                        nfos.append(r)
                    elif ext in VIDEO_EXTS and not _SAMPLE_RE.search(Path(e.name).stem):
                        videos.setdefault(title or lib, []).append(
                            {"name": e.name, "path": r, "size": e.stat().st_size}
                        )
                except OSError:
                    continue

    walk(root, lib, None, 0)
    return folders, videos, nfos


def _read_plot(rel: str) -> tuple[str, str]:
    """(title, plot) from a Kodi-style XML .nfo. Scene .nfo files (ASCII art) give ("", "")."""
    try:
        with open(config.media_root / rel, "rb") as f:
            raw = f.read(32768)
    except OSError:
        return "", ""
    text = raw.decode("utf-8", "replace")
    if "<plot>" not in text and "<title>" not in text:
        return "", ""

    def tag(name: str) -> str:
        m = re.search(rf"<{name}>(.*?)</{name}>", text, re.S)
        return html.unescape(m.group(1)).strip() if m else ""

    return tag("title"), tag("plot") or tag("outline")


def _load_plots():
    global _plots
    try:
        _plots = json.loads(PLOTS_FILE.read_text("utf-8"))
    except (OSError, ValueError):
        _plots = {}


def _save_plots():
    tmp = PLOTS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(_plots), "utf-8")
    tmp.replace(PLOTS_FILE)


def _entries(lib: str, folders, videos, nfos) -> list[dict]:
    movies = "movie" in lib.lower() or "film" in lib.lower()
    nfo_set = set(nfos)
    out: list[dict] = []

    def plot_for(rel_nfo: str) -> tuple[str, str]:
        p = _plots.get(rel_nfo)
        return (p[1], p[2]) if p else ("", "")

    for f in folders:
        vids = videos.get(f["path"], [])
        if not vids:
            continue
        show_plot = plot_for(f"{f['path']}/tvshow.nfo")[1]
        if movies and len(vids) == 1:
            # a movie folder with one file: open the movie itself
            v = vids[0]
            stem = v["path"].rsplit(".", 1)[0]
            nfo = next((n for n in (f"{stem}.nfo", f"{f['path']}/movie.nfo") if n in nfo_set), "")
            out.append({
                "kind": "movie", "path": v["path"], "name": v["name"], "size": v["size"],
                "title": f["name"], "show": "", "library": lib, "plot": plot_for(nfo)[1] if nfo else "",
            })
            continue
        out.append({**f, "kind": "show", "title": f["name"], "show": "", "count": len(vids), "plot": show_plot})
        for v in vids:
            p = parse_name(v["name"])
            stem = v["path"].rsplit(".", 1)[0]
            nfo_title, plot = plot_for(f"{stem}.nfo")
            title = p["title"]
            if nfo_title and (title.startswith("Episode ") or title == Path(v["name"]).stem):
                title = nfo_title
            out.append({
                "kind": "episode" if "season" in p else "video", "path": v["path"], "name": v["name"],
                "size": v["size"], "title": title, "show": f["name"], "library": lib,
                "season": p.get("season"), "episode": p.get("episode"), "plot": plot,
            })
    # loose files right in the library folder
    for v in videos.get(lib, []):
        p = parse_name(v["name"])
        out.append({"kind": "video", "path": v["path"], "name": v["name"], "size": v["size"],
                    "title": p["title"], "show": "", "library": lib, "plot": ""})

    for e in out:
        e["_title"] = norm(e["title"])
        e["_ctx"] = norm(f"{e['show']} {e['library']} {_codes(e.get('season'), e.get('episode'))}")
        e["_plot"] = norm(e["plot"]) if e["plot"] else ""
    return out


def _build():
    global _index, _built, _building
    t0 = time.time()
    try:
        if not _plots:
            _load_plots()
        scans = []
        for lib in libraries():
            scans.append((lib["path"], *_scan(lib["path"])))
        # fast pass: names only, so search works right away
        idx = [e for s in scans for e in _entries(*s)]
        with _lock:
            _index, _built = idx, time.time()
        _ready.set()
        t1 = time.time()

        # slow pass: read new/changed .nfo files for plots
        changed = 0
        for _lib, _, _, nfos in scans:
            for rel in nfos:
                try:
                    mt = os.stat(config.media_root / rel).st_mtime
                except OSError:
                    continue
                cur = _plots.get(rel)
                if cur and cur[0] == mt:
                    continue
                _plots[rel] = [mt, *_read_plot(rel)]
                changed += 1
                if changed % 500 == 0:
                    _save_plots()
        if changed:
            _save_plots()
            idx = [e for s in scans for e in _entries(*s)]
            with _lock:
                _index = idx
        log.info("search index: %d entries in %.1fs (+%d nfo read in %.1fs)",
                 len(idx), t1 - t0, changed, time.time() - t1)
    except Exception:  # noqa: BLE001 - never kill the server over the index
        log.exception("search index build failed")
        _ready.set()
    finally:
        _building = False


def refresh(force: bool = False):
    """Start a background re-walk if the index is stale (or force)."""
    global _building
    with _lock:
        if _building or (not force and time.time() - _built < REFRESH):
            return
        _building = True
    threading.Thread(target=_build, name="search-index", daemon=True).start()


# ---- querying -------------------------------------------------------------------------

def _snippet(plot: str, words: list[str]) -> str:
    low = plot.lower()
    pos = min((i for w in words if (i := low.find(w)) >= 0), default=0)
    a = max(0, pos - 50)
    a = plot.rfind(" ", 0, a) + 1 if a else 0
    s = plot[a:a + 140].strip()
    return ("…" if a else "") + s + ("…" if a + 140 < len(plot) else "")


def search_scored(q: str, limit: int = 40) -> list[tuple[float, dict]]:
    words = norm(q).split()
    if not words:
        return []
    refresh()
    _ready.wait(timeout=20)
    with _lock:
        idx = _index
    phrase = " " + " ".join(words) + " "
    hits = []
    for e in idx:
        score = 0.0
        plot_hit = False
        for w in words:
            k = " " + w
            if k in e["_title"]:
                score += 3
            elif k in e["_ctx"]:
                score += 2
            elif e["_plot"] and k in e["_plot"]:
                score += 0.5
                plot_hit = True
            else:
                break
        else:
            if e["_title"] == phrase:
                score += 6
            elif phrase.rstrip() in e["_title"]:
                score += 3
            if e["kind"] in ("show", "movie"):
                score += 1.5  # the show itself before its episodes
            hits.append((score, plot_hit, e))
    hits.sort(key=lambda h: (-h[0], natural_key(h[2]["show"] or h[2]["title"]),
                             h[2].get("season") or 0, h[2].get("episode") or 0))
    out: list[tuple[float, dict]] = []
    for score, plot_hit, e in hits[:limit]:
        r = {k: v for k, v in e.items() if not k.startswith("_") and k != "plot" and v is not None}
        if plot_hit:
            r["snippet"] = _snippet(e["plot"], words)
        out.append((score, r))
    return out


def search(q: str, limit: int = 40) -> list[dict]:
    return [r for _score, r in search_scored(q, limit)]
