"""Simpsons quote/moment search via Frinkiac (https://frinkiac.com).

Used as an optional fallback in the prompt wizard when the user types a Simpsons
quote without an explicit episode or timestamp (e.g. "steamed hams gif with captions").
Defaults to Seasons 2-9 (configurable via GIFSLOP_FRINKIAC_SEASONS) and degrades
cleanly when disabled or unreachable.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

from .config import config

log = logging.getLogger("gifslop.frinkiac")

TIMEOUT = 5.0
CACHE_TTL = 600.0
CACHE_MAX = 256
CLUSTER_WINDOW_MS = 10_000
DEFAULT_BEFORE_SEC = 3.0
DEFAULT_AFTER_SEC = 4.0
MIN_WINDOW_SEC = 4.0
MAX_WINDOW_SEC = 14.0

_EP_RE = re.compile(r"^S(\d+)E(\d+)$", re.I)
_CACHE_LOCK = threading.Lock()
_CACHE: dict[tuple[str, str], tuple[float, object]] = {}


class FrinkiacError(RuntimeError):
    pass


@dataclass(frozen=True)
class FrinkiacMoment:
    episode_key: str
    season: int
    episode: int
    title: str
    timestamp_ms: int
    timestamp: float
    quote: str
    thumb_url: str

    def to_dict(self) -> dict:
        return {
            "episode": self.episode_key,
            "timestamp_ms": self.timestamp_ms,
            "timestamp": round(self.timestamp, 3),
            "quote": self.quote,
            "thumb_url": self.thumb_url,
        }


@dataclass(frozen=True)
class SearchResult:
    moments: list[FrinkiacMoment]
    raw_total: int
    in_season_total: int


def enabled() -> bool:
    return bool(config.frinkiac_url.strip())


def parse_seasons(spec: str) -> frozenset[int] | None:
    """Parse a season filter like '2-9' or '2,4,7-9' into a set of ints.

    Returns None when unfiltered ('', 'all', '*').
    """
    raw = spec.strip().lower()
    if not raw or raw in ("all", "*"):
        return None
    out: set[int] = set()
    for part in raw.split(","):
        tok = part.strip()
        if not tok:
            continue
        if "-" in tok:
            a_str, b_str = tok.split("-", 1)
            try:
                a, b = int(a_str.strip()), int(b_str.strip())
            except ValueError:
                continue
            lo, hi = (a, b) if a <= b else (b, a)
            if hi - lo <= 100:
                out.update(range(max(1, lo), hi + 1))
        else:
            try:
                n = int(tok)
            except ValueError:
                continue
            if n >= 1:
                out.add(n)
    return frozenset(out) if out else None


def seasons_label(spec: str | None = None) -> str:
    """Human-readable badge text for the active season range (e.g. 'S2–S9')."""
    raw = config.frinkiac_seasons if spec is None else spec
    seasons = parse_seasons(raw)
    if not seasons:
        return "All seasons"
    lo, hi = min(seasons), max(seasons)
    if seasons == frozenset(range(lo, hi + 1)):
        return f"S{lo}" if lo == hi else f"S{lo}\u2013S{hi}"
    return "S" + ",".join(str(s) for s in sorted(seasons))


def parse_episode_key(key: str) -> tuple[int, int] | None:
    m = _EP_RE.match((key or "").strip())
    if not m:
        return None
    return int(m.group(1)), int(m.group(2))


def clear_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()


def _get_json(route: str, params: dict[str, str | int]) -> object:
    base = config.frinkiac_url.rstrip("/")
    if not base:
        raise FrinkiacError("Frinkiac search is disabled")
    qs = urllib.parse.urlencode(params)
    cache_key = (route, qs)
    now = time.monotonic()
    with _CACHE_LOCK:
        cached = _CACHE.get(cache_key)
        if cached and now - cached[0] < CACHE_TTL:
            return cached[1]

    url = f"{base}{route}?{qs}"
    req = urllib.request.Request(
        url,
        method="GET",
        headers={"User-Agent": "gifslop/1.0 (+https://github.com/dan-kirberger/gifslop)", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        raise FrinkiacError(f"HTTP {e.code}") from None
    except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
        reason = getattr(e, "reason", e)
        raise FrinkiacError(str(reason)) from None
    except ValueError:
        raise FrinkiacError("invalid JSON response") from None

    with _CACHE_LOCK:
        if len(_CACHE) >= CACHE_MAX:
            # Drop oldest entry
            oldest = min(_CACHE.items(), key=lambda kv: kv[1][0])[0]
            _CACHE.pop(oldest, None)
        _CACHE[cache_key] = (now, data)
    return data


def _clean_quote(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").replace("\n", " ")).strip()


def thumb_url(episode_key: str, timestamp_ms: int) -> str:
    base = config.frinkiac_url.rstrip("/")
    return f"{base}/img/{episode_key}/{timestamp_ms}/medium.jpg"


def search_moments(
    query: str,
    *,
    seasons: frozenset[int] | None | object = ...,
    limit: int = 12,
) -> SearchResult:
    """Search Frinkiac for quotes, filter by season, and deduplicate nearby frames."""
    q = query.strip()
    if not q or not enabled():
        return SearchResult([], 0, 0)

    allowed = parse_seasons(config.frinkiac_seasons) if seasons is ... else seasons
    payload = _get_json("/api/search", {"q": q})
    if not isinstance(payload, list):
        return SearchResult([], 0, 0)

    raw_total = len(payload)
    in_season_total = 0
    clusters: list[FrinkiacMoment] = []

    for item in payload:
        if not isinstance(item, dict):
            continue
        ep_raw = str(item.get("Episode") or "").strip().upper()
        parsed_ep = parse_episode_key(ep_raw)
        if not parsed_ep:
            continue
        season, ep_num = parsed_ep
        if allowed is not None and season not in allowed:
            continue
        try:
            ts_ms = int(item["Timestamp"])
        except (KeyError, TypeError, ValueError):
            continue
        if ts_ms < 0:
            continue

        in_season_total += 1
        quote = _clean_quote(str(item.get("Content") or ""))
        title = _clean_quote(str(item.get("Title") or ""))
        ep_key = f"S{season:02d}E{ep_num:02d}"

        # Cluster consecutive frames from the same episode within CLUSTER_WINDOW_MS
        duplicate_idx = None
        for idx, existing in enumerate(clusters):
            if existing.season == season and existing.episode == ep_num and abs(ts_ms - existing.timestamp_ms) <= CLUSTER_WINDOW_MS:
                duplicate_idx = idx
                break
        if duplicate_idx is not None:
            existing = clusters[duplicate_idx]
            if not existing.quote and quote:
                clusters[duplicate_idx] = FrinkiacMoment(
                    episode_key=existing.episode_key,
                    season=existing.season,
                    episode=existing.episode,
                    title=existing.title or title,
                    timestamp_ms=existing.timestamp_ms,
                    timestamp=existing.timestamp,
                    quote=quote,
                    thumb_url=existing.thumb_url,
                )
            continue

        clusters.append(
            FrinkiacMoment(
                episode_key=ep_key,
                season=season,
                episode=ep_num,
                title=title,
                timestamp_ms=ts_ms,
                timestamp=ts_ms / 1000.0,
                quote=quote,
                thumb_url=thumb_url(ep_key, ts_ms),
            )
        )
        if len(clusters) >= limit:
            break

    return SearchResult(moments=clusters, raw_total=raw_total, in_season_total=in_season_total)


def caption_window(episode_key: str, timestamp_ms: int) -> tuple[float, float, str]:
    """Fetch surrounding subtitle timestamps for a Frinkiac moment.

    Returns (start_sec, end_sec, matched_quote). Falls back cleanly to a short
    window around timestamp_ms if /api/caption fails or has no subtitles.
    """
    ts_sec = max(0.0, timestamp_ms / 1000.0)
    fallback = (max(0.0, ts_sec - DEFAULT_BEFORE_SEC), ts_sec + DEFAULT_AFTER_SEC, "")
    if not enabled():
        return fallback

    try:
        payload = _get_json("/api/caption", {"e": episode_key.upper(), "t": int(timestamp_ms)})
    except FrinkiacError as e:
        log.debug("frinkiac caption lookup failed for %s@%d: %s", episode_key, timestamp_ms, e)
        return fallback

    if not isinstance(payload, dict):
        return fallback
    subs = payload.get("Subtitles")
    if not isinstance(subs, list) or not subs:
        return fallback

    valid: list[tuple[float, float, str]] = []
    for s in subs:
        if not isinstance(s, dict):
            continue
        try:
            a = float(s["StartTimestamp"]) / 1000.0
            b = float(s["EndTimestamp"]) / 1000.0
        except (KeyError, TypeError, ValueError):
            continue
        if b > a >= 0:
            valid.append((a, b, _clean_quote(str(s.get("Content") or ""))))

    if not valid:
        return fallback

    # Find the subtitle containing (or closest to) timestamp_ms
    best = min(
        valid,
        key=lambda r: 0.0 if r[0] <= ts_sec <= r[1] else min(abs(ts_sec - r[0]), abs(ts_sec - r[1])),
    )
    block_start = min(r[0] for r in valid)
    block_end = max(r[1] for r in valid)

    if block_end - block_start > MAX_WINDOW_SEC:
        # Focus tightly around the matched line when Frinkiac returns a wide span
        start = max(0.0, best[0] - 2.0)
        end = min(best[1] + 2.5, start + MAX_WINDOW_SEC)
    else:
        start = max(0.0, block_start)
        end = block_end

    if end - start < MIN_WINDOW_SEC:
        pad = (MIN_WINDOW_SEC - (end - start)) / 2.0
        start = max(0.0, start - pad)
        end = start + MIN_WINDOW_SEC

    return round(start, 3), round(end, 3), best[2]
