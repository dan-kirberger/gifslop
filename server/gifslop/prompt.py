"""Deterministic prompt-to-clip parser and planner (Phase 1).

Turns a plain-English instruction like
  "make a gif from 14:03 to 14:12 of Simpsons Kamp Krusty with subtitles"
into a transparent, inspectable plan that opens a draft in the Editor.
No LLM required — Phase 2 can target the same plan schema.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from . import frinkiac, gpu, library, media
from . import search as finder

PLAYABLE_KINDS = frozenset({"episode", "movie", "video"})

_QUOTED = r'(?:"([^"]+)"|\u201c([^\u201d]+)\u201d|(?<!\w)\'([^\']+)\'(?!\w))'
_CAPTION_RE = re.compile(
    rf"(?i)(?:\b(?:with|add|and)\s+)?(?:\ba\s+)?"
    rf"(?:(?P<pos>top|bottom)\s+)?"
    rf"(?:(?:captions?|subtitles?|text|title|label)\s*(?:saying|reading|:|=)?|"
    rf"(?:saying|reading))\s*{_QUOTED}"
)

_CLOCK = r"(?:\d{1,2}:\d{2}:\d{2}(?:\.\d+)?|\d{1,3}:\d{2}(?:\.\d+)?)"
_MS = r"\d+m\s*\d+(?:\.\d+)?s\b"
_SEC = r"\d+(?:\.\d+)?\s*(?:s|sec|secs|second|seconds)\b"
_TS = rf"(?:{_CLOCK}|{_MS}|{_SEC})"

_RANGE_RE = re.compile(
    rf"(?i)(?:\b(?:from|between)\s+)?(?P<a>{_TS})\s*(?:to|until|till|thru|through|and|[-\u2013\u2014])\s*(?P<b>{_TS})"
)
_BARE_SEC_RANGE_RE = re.compile(
    r"(?i)\b(?:from|between)\s+(?P<a>\d+(?:\.\d+)?)\s*(?:to|until|till|[-\u2013\u2014])\s*(?P<b>\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b"
)
_AT_FOR_RE = re.compile(
    rf"(?i)(?:\b(?:starting\s+at|starting\s+from|starting|from|at)\s+)?(?P<a>{_TS})\s+for\s+(?P<dur>\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b"
)
_ANCHOR_RE = re.compile(
    rf"(?i)\b(?:starting\s+at|starting\s+from|starting|at|from)\s+(?P<a>{_TS})"
)
_DUR_RE = re.compile(r"(?i)\b(?P<dur>\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b")

_ASPECT_RULES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)\b(?:in\s+|as\s+|cropped?\s+(?:to\s+)?)?(?:1:1|square)\b"), "1:1"),
    (re.compile(r"(?i)\b(?:in\s+|as\s+|for\s+|cropped?\s+(?:to\s+)?)?(?:9:16|vertical|youtube\s+shorts?|shorts|tiktok|reels?)\b"), "9:16"),
    (re.compile(r"(?i)\b(?:in\s+|as\s+|cropped?\s+(?:to\s+)?)?(?:16:9|widescreen)\b"), "16:9"),
    (re.compile(r"(?i)\b(?:in\s+|as\s+|cropped?\s+(?:to\s+)?)?4:3\b"), "4:3"),
]

_NO_SUBS_RE = re.compile(r"(?i)\b(?:without|no)\s+(?:auto[-\s]?)?(?:subtitles?|subs|captions?)\b")
_SUBS_RE = re.compile(
    r"(?i)\b(?:(?:with|add|include|and)\s+)?(?:auto[-\s]?(?:captions?|subtitles?|transcribe)|subtitles?|captions?|transcribe|transcribed)\b"
    r"|\b(?:with|add|include|and)\s+subs\b"
)

_FORMAT_RULES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)\b(?:as\s+(?:a\s+)?|into\s+(?:a\s+)?)?gifs?\b"), "gif"),
    (re.compile(r"(?i)\b(?:as\s+(?:an?\s+)?|into\s+(?:an?\s+)?)?(?:mp4s?|youtube)\b"), "mp4"),
    (re.compile(r"(?i)\b(?:make|create|cut|export|turn|render|grab)\s+(?:me\s+)?(?:a\s+)?video\b"), "mp4"),
]

_SEASON_EP_RE = re.compile(r"(?i)\b(?:season|s)\s*(\d{1,2})\s*(?:episode|ep|e)\s*(\d{1,2})\b")

_LEAD_CMD_RE = re.compile(
    r"(?i)^\s*(?:"
    r"(?:please|pls)\s+|"
    r"(?:make|create|cut|grab|clip|export|open|find|get|generate|turn|build|render|show|pull)\s+(?:me\s+)?(?:(?:a|an)\s+)?|"
    r"(?:(?:a|an)\s+)?(?:clip|scene|part|moment|segment)\s+|"
    r"(?:of|from|in|for|on)\s+"
    r")"
)
_TRAIL_FILLER_RE = re.compile(
    r"(?i)(?:\s+(?:of|from|in|for|on|with|and|as|into|please|pls|clip|scene|part))+\s*$"
)
_FALLBACK_STOP = frozenset({
    "the", "a", "an", "episode", "ep", "movie", "film", "scene", "part", "clip",
    "video", "show", "of", "from", "in", "on", "for", "with", "and",
})

_FRINKIAC_EXPLICIT_RE = re.compile(r"(?i)^\s*frinkiac\b[:\s-]*")
_FRINKIAC_LEAD_RE = re.compile(
    r"(?i)^\s*(?:frinkiac|quotes?|lines?)\b[:\s-]*"
    r"|^\s*(?:the\s+)?simpsons\b[:\s-]*"
    r"|^\s*(?:the\s+)?(?:scene|moment|quote|line|bit|gag|part)\s+(?:where|when|with|about|saying)\s+"
)
_FRINKIAC_TRAIL_RE = re.compile(r"(?i)(?:[:\s-]+(?:from\s+|in\s+|of\s+)?(?:the\s+)?simpsons|\s+frinkiac)\s*$")


def fmt_time(t: float) -> str:
    t = max(0.0, t)
    h = int(t // 3600)
    m = int((t % 3600) // 60)
    s = t % 60
    frac = abs(s - round(s)) > 1e-2
    ss = f"{s:05.2f}" if frac else f"{int(round(s)):02d}"
    if ss == "60":
        m += 1
        ss = "00"
        if m == 60:
            h += 1
            m = 0
    return f"{h}:{m:02d}:{ss}" if h else f"{m}:{ss}"


def parse_timestamp(raw: str) -> float | None:
    s = raw.strip().lower()
    if ":" in s:
        parts = s.split(":")
        try:
            if len(parts) == 2:
                return int(parts[0]) * 60 + float(parts[1])
            if len(parts) == 3:
                return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
        except ValueError:
            return None
        return None
    m = re.fullmatch(r"(\d+)m\s*(\d+(?:\.\d+)?)s?", s)
    if m:
        return int(m.group(1)) * 60 + float(m.group(2))
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)?", s)
    if m:
        return float(m.group(1))
    return None


def _blank(text: str, start: int, end: int) -> str:
    return text[:start] + " " + text[end:]


@dataclass
class ParsedPrompt:
    prompt: str
    query: str
    start: float | None = None
    end: float | None = None
    format: str | None = None
    aspect: str | None = None
    captions: list[dict] = field(default_factory=list)
    auto_captions: bool = False
    warnings: list[str] = field(default_factory=list)


def parse_prompt(prompt: str) -> ParsedPrompt:
    """Deterministically extract timestamps, captions, output preferences, and source query."""
    work = prompt.strip()
    captions: list[dict] = []
    warnings: list[str] = []
    start: float | None = None
    end: float | None = None
    fmt: str | None = None
    aspect: str | None = None
    auto_captions = False

    # 1. Explicit quoted captions (must run first so quoted text isn't parsed as commands)
    def _take_caption(m: re.Match[str]) -> str:
        text = (m.group(2) or m.group(3) or m.group(4) or "").strip()
        if text:
            pos = (m.group("pos") or "bottom").lower()
            captions.append({"text": text, "position": pos})
        return " "

    work = _CAPTION_RE.sub(_take_caption, work)

    # 2. Time range extraction
    m = _RANGE_RE.search(work)
    if m:
        a = parse_timestamp(m.group("a"))
        b = parse_timestamp(m.group("b"))
        work = _blank(work, m.start(), m.end())
        if a is not None and b is not None:
            if b <= a:
                warnings.append(f"End time ({fmt_time(b)}) must be after start time ({fmt_time(a)}).")
                start = a
            else:
                start, end = a, b
    else:
        m = _BARE_SEC_RANGE_RE.search(work)
        if m:
            a, b = float(m.group("a")), float(m.group("b"))
            work = _blank(work, m.start(), m.end())
            if b <= a:
                warnings.append(f"End time ({fmt_time(b)}) must be after start time ({fmt_time(a)}).")
                start = a
            else:
                start, end = a, b

    if start is None:
        m = _AT_FOR_RE.search(work)
        if m:
            a = parse_timestamp(m.group("a"))
            dur = float(m.group("dur"))
            work = _blank(work, m.start(), m.end())
            if a is not None:
                if dur <= 0:
                    warnings.append("Clip duration must be positive.")
                    start = a
                else:
                    start, end = a, a + dur

    if start is None:
        m_anchor = _ANCHOR_RE.search(work)
        if m_anchor:
            a = parse_timestamp(m_anchor.group("a"))
            without_anchor = _blank(work, m_anchor.start(), m_anchor.end())
            m_dur = _DUR_RE.search(without_anchor)
            if a is not None and m_dur:
                dur = float(m_dur.group("dur"))
                work = _blank(without_anchor, m_dur.start(), m_dur.end())
                if dur <= 0:
                    warnings.append("Clip duration must be positive.")
                    start = a
                else:
                    start, end = a, a + dur
            elif a is not None:
                # Defer single-timestamp consumption until after aspect ratios (so "9:16" isn't eaten)
                pass

    # 3. Aspect ratio / crop preference (before single-timestamp fallback so "9:16" stays an aspect)
    for pat, val in _ASPECT_RULES:
        m = pat.search(work)
        if m:
            aspect = val
            work = _blank(work, m.start(), m.end())
            break

    # 4. Single timestamp fallback (e.g. "open Kamp Krusty at 14:03")
    if start is None:
        m_anchor = _ANCHOR_RE.search(work)
        if m_anchor:
            a = parse_timestamp(m_anchor.group("a"))
            if a is not None:
                work = _blank(work, m_anchor.start(), m_anchor.end())
                start = a
                warnings.append(f"No end time specified — opened at {fmt_time(a)} so you can set the end point.")

    # 5. Subtitles / auto-caption intent (negations first)
    negated_subs = False
    if _NO_SUBS_RE.search(work):
        negated_subs = True
        work = _NO_SUBS_RE.sub(" ", work)
    if _SUBS_RE.search(work):
        if not negated_subs:
            auto_captions = True
        work = _SUBS_RE.sub(" ", work)

    # 6. Output format preference
    for pat, val in _FORMAT_RULES:
        m = pat.search(work)
        if m:
            fmt = val
            work = _blank(work, m.start(), m.end())
            break

    # 7. Clean remaining text into a library search query
    work = re.sub(r"[,;:]+", " ", work)
    work = re.sub(r"\s+", " ", work).strip(" -\u2013\u2014.")
    # Repeatedly peel leading command/connector words without eating titles like "A Few Good Men"
    for _ in range(3):
        cleaned = _LEAD_CMD_RE.sub("", work).strip(" -\u2013\u2014.")
        if cleaned == work:
            break
        work = cleaned
    work = _TRAIL_FILLER_RE.sub("", work).strip(" -\u2013\u2014.")
    work = re.sub(r"\s+", " ", work).strip()

    return ParsedPrompt(
        prompt=prompt.strip(),
        query=work,
        start=start,
        end=end,
        format=fmt,
        aspect=aspect,
        captions=captions,
        auto_captions=auto_captions,
        warnings=warnings,
    )


def _normalize_search_query(query: str) -> str:
    return _SEASON_EP_RE.sub(lambda m: f"s{int(m.group(1)):02d}e{int(m.group(2)):02d}", query)


def _fallback_query(query: str) -> str:
    words = [w for w in re.findall(r"[A-Za-z0-9']+", query) if w.lower() not in _FALLBACK_STOP]
    return " ".join(words)


def _frinkiac_query(query: str) -> str:
    """Strip show/scene boilerplate so the remaining phrase searches Frinkiac cleanly."""
    q = query.strip().strip('"\'\u201c\u201d\u2018\u2019').strip()
    for _ in range(3):
        nxt = _FRINKIAC_LEAD_RE.sub("", q).strip(" :-\u2013\u2014\"'\u201c\u201d")
        if nxt == q:
            break
        q = nxt
    q = _FRINKIAC_TRAIL_RE.sub("", q).strip(" :-\u2013\u2014\"'\u201c\u201d")
    q = re.sub(r"\s+", " ", q).strip()
    return q if len(q) >= 2 else ""


def _local_simpsons_episodes() -> dict[tuple[int, int], dict]:
    """Map (season, episode) -> indexed entry for Simpsons episodes present in the library."""
    finder.refresh()
    finder._ready.wait(timeout=20)
    with finder._lock:
        idx = list(finder._index)
    out: dict[tuple[int, int], dict] = {}
    for e in idx:
        if e.get("kind") != "episode":
            continue
        season, episode = e.get("season"), e.get("episode")
        if season is None or episode is None:
            continue
        show_norm = finder.norm(str(e.get("show") or ""))
        path_norm = finder.norm(str(e.get("path") or ""))
        if "simpson" not in show_norm and "simpson" not in path_norm:
            continue
        key = (int(season), int(episode))
        if key not in out:
            out[key] = {k: v for k, v in e.items() if not k.startswith("_") and k != "plot" and v is not None}
    return out


def _resolve_frinkiac(query: str) -> tuple[list[dict], list[str], str]:
    """Search Frinkiac for Simpsons quotes and match hits to local library episodes.

    Returns (candidates, warnings, cleaned_query).
    """
    if not frinkiac.enabled():
        return [], [], ""
    fq = _frinkiac_query(query)
    if not fq:
        return [], [], ""
    local_eps = _local_simpsons_episodes()
    if not local_eps:
        return [], [], ""

    try:
        res = frinkiac.search_moments(fq, limit=24)
    except frinkiac.FrinkiacError as e:
        return [], [f"Frinkiac quote search is unavailable right now ({e})."], fq

    matched: list[dict] = []
    for m in res.moments:
        local = local_eps.get((m.season, m.episode))
        if not local:
            continue
        cand = dict(local)
        cand["moment"] = m.to_dict()
        if m.quote:
            cand["snippet"] = m.quote
        matched.append(cand)
        if len(matched) >= 8:
            break

    if matched:
        return matched, [], fq

    if res.in_season_total > 0:
        seen_eps: list[str] = []
        for m in res.moments:
            label = f'{m.episode_key} "{m.title}"' if m.title else m.episode_key
            if label not in seen_eps:
                seen_eps.append(label)
            if len(seen_eps) >= 2:
                break
        examples = ", ".join(seen_eps)
        return (
            [],
            [f"Found Simpsons quotes on Frinkiac ({examples}), but those episodes aren't in your library."],
            fq,
        )

    if res.raw_total > 0:
        return (
            [],
            [f'No Simpsons quotes found in {frinkiac.seasons_label()} for "{fq}" (Frinkiac only matched other seasons).'],
            fq,
        )

    return [], [], fq


def resolve_source(query: str) -> tuple[dict | None, list[dict], bool]:
    """Resolve a query against the library search index.

    Returns (selected_source, candidates, ambiguous).
    """
    q = _normalize_search_query(query).strip()
    if not q:
        return None, [], False

    scored = finder.search_scored(q, limit=25)
    playable = [(s, h) for s, h in scored if h.get("kind") in PLAYABLE_KINDS]

    if not playable:
        fb = _fallback_query(q)
        if fb and fb.lower() != q.lower():
            scored = finder.search_scored(fb, limit=25)
            playable = [(s, h) for s, h in scored if h.get("kind") in PLAYABLE_KINDS]

    if not playable:
        return None, [], False

    if len(playable) == 1:
        hit = playable[0][1]
        return hit, [hit], False

    top_score, top_hit = playable[0]
    second_score = playable[1][0]

    # If a show folder itself scored at least as high as the best playable hit (e.g. "simpsons"),
    # the user named a show rather than a specific episode/movie — ask them to pick.
    show_scores = [s for s, h in scored if h.get("kind") == "show"]
    if show_scores and max(show_scores) >= top_score:
        return None, [h for _s, h in playable[:8]], True

    if top_score - second_score >= 3.0:
        return top_hit, [h for _s, h in playable[:6]], False

    return None, [h for _s, h in playable[:8]], True


def _source_for_path(path: str) -> dict:
    p = library.resolve(path)
    if not p.is_file():
        raise ValueError("not a playable file")
    norm_path = path.strip("/")
    # Reuse the search index entry if available so show/library/title match Browse
    finder.refresh()
    finder._ready.wait(timeout=5)
    with finder._lock:
        for e in finder._index:
            if e.get("path") == norm_path:
                return {k: v for k, v in e.items() if not k.startswith("_") and k != "plot" and v is not None}
    parsed = library.parse_name(p.name)
    parts = norm_path.split("/")
    return {
        "kind": "episode" if "season" in parsed else "video",
        "path": norm_path,
        "name": p.name,
        "title": parsed["title"],
        "show": parts[1] if len(parts) >= 3 else "",
        "library": parts[0] if parts else "",
        **({k: parsed[k] for k in ("season", "episode") if k in parsed}),
    }


def _snap(x: float, fps: float) -> float:
    return round(round(x * fps) / fps, 6)


def _build_summary(
    source: dict | None,
    start: float | None,
    end: float | None,
    fmt: str | None,
    aspect: str | None,
    captions: list[dict],
    auto_captions: bool,
    gpu_ok: bool,
) -> str:
    parts: list[str] = []
    if source:
        label = source.get("title") or source.get("name") or source.get("path", "")
        if source.get("season") is not None and source.get("episode") is not None:
            ep = f"S{int(source['season']):02d}E{int(source['episode']):02d}"
            parts.append(f"{ep} {label}")
        else:
            parts.append(label)
    if start is not None and end is not None:
        parts.append(f"{fmt_time(start)}\u2013{fmt_time(end)}")
    elif start is not None:
        parts.append(f"at {fmt_time(start)}")
    if fmt:
        parts.append(fmt.upper())
    if aspect and aspect != "source":
        parts.append(aspect)
    if captions:
        parts.append(f"{len(captions)} caption{'s' if len(captions) != 1 else ''}")
    if auto_captions:
        parts.append("auto-captions" if gpu_ok else "auto-captions (GPU offline)")
    return " \u00b7 ".join(parts)


def plan_prompt(prompt: str, path: str | None = None, moment: dict | None = None) -> dict:
    """Parse a user prompt, resolve the media file (or Frinkiac moment), snap timestamps, and check GPU."""
    parsed = parse_prompt(prompt)
    warnings = list(parsed.warnings)
    start = parsed.start
    end = parsed.end

    source: dict | None = None
    candidates: list[dict] = []
    ambiguous = False
    search_source = "library"
    frinkiac_query = ""

    if path:
        source = _source_for_path(path)
        candidates = [source]
        if moment and start is None:
            ep_key = str(moment.get("episode") or "").strip().upper()
            try:
                ts_ms = int(moment["timestamp_ms"])
            except (KeyError, TypeError, ValueError):
                raise ValueError("invalid moment timestamp_ms")
            if ts_ms < 0:
                raise ValueError("moment timestamp_ms must be non-negative")
            win_start, win_end, _quote = frinkiac.caption_window(ep_key, ts_ms)
            start, end = win_start, win_end
            search_source = "frinkiac"
            warnings.append(
                f"Matched via Frinkiac (~{fmt_time(ts_ms / 1000.0)}) \u2014 timestamps can be off by a few seconds depending on your video rip."
            )
    elif parsed.query:
        explicit_frinkiac = bool(_FRINKIAC_EXPLICIT_RE.match(parsed.query))
        if not (explicit_frinkiac and start is None):
            source, candidates, ambiguous = resolve_source(parsed.query)
        if not source and not ambiguous:
            if start is None:
                f_cands, f_warns, fq = _resolve_frinkiac(parsed.query)
                frinkiac_query = fq
                if f_cands:
                    candidates = f_cands
                    ambiguous = True
                    search_source = "frinkiac"
                elif f_warns:
                    warnings.extend(f_warns)
                else:
                    warnings.append(f'Couldn\'t find an episode or movie matching "{parsed.query}".')
            else:
                warnings.append(f'Couldn\'t find an episode or movie matching "{parsed.query}".')
    else:
        warnings.append("Mention a show, episode, or movie to open.")

    # Probe resolved source to snap timestamps to the frame grid and validate against duration
    if source:
        source = dict(source)
        try:
            info = media.probe(library.resolve(source["path"]))
            source["duration"] = info.duration
            source["fps"] = info.fps
            fps = info.fps or 24.0
            if start is not None:
                if start >= info.duration:
                    warnings.append(
                        f"Start time {fmt_time(start)} is past the end of this video ({fmt_time(info.duration)})."
                    )
                    start = None
                    end = None
                else:
                    start = _snap(max(0.0, start), fps)
                    if end is not None:
                        if end > info.duration:
                            warnings.append(
                                f"End time {fmt_time(end)} is past the end of this video ({fmt_time(info.duration)}); clamped to the end."
                            )
                            end = _snap(info.duration, fps)
                        else:
                            end = _snap(end, fps)
                        if end <= start:
                            end = _snap(min(info.duration, start + 1.0 / fps), fps)
        except (media.FFmpegError, OSError):
            pass

    if start is not None and end is not None:
        clip_len = end - start
        if clip_len > 60 and parsed.format == "gif":
            warnings.append(
                f"Clip is {int(round(clip_len))}s long \u2014 GIFs work best shorter (or switch to MP4)."
            )
        if clip_len > 180 and parsed.auto_captions:
            warnings.append("Auto-captions support up to 3 minutes at a time; trim the clip first.")
    elif parsed.auto_captions and search_source != "frinkiac":
        warnings.append("Auto-captions need a start and end time \u2014 set the clip range in the editor.")

    gpu_info = gpu.health()
    gpu_ok = bool(gpu_info.get("ok"))
    if parsed.auto_captions and not gpu_ok:
        if gpu_info.get("configured"):
            warnings.append("Subtitles requested, but the GPU worker is offline right now \u2014 opened without auto-captions.")
        else:
            warnings.append("Subtitles requested, but no GPU worker is configured \u2014 opened without auto-captions.")

    summary = _build_summary(
        source, start, end, parsed.format, parsed.aspect, parsed.captions, parsed.auto_captions, gpu_ok
    )

    result = {
        "prompt": parsed.prompt,
        "query": parsed.query,
        "source": source,
        "ambiguous": ambiguous,
        "candidates": candidates,
        "search_source": search_source,
        "start": start,
        "end": end,
        "format": parsed.format,
        "aspect": parsed.aspect,
        "captions": parsed.captions,
        "auto_captions": parsed.auto_captions,
        "gpu_ok": gpu_ok,
        "warnings": warnings,
        "summary": summary,
    }
    if frinkiac_query:
        result["frinkiac_query"] = frinkiac_query
    if search_source == "frinkiac":
        result["frinkiac_seasons"] = frinkiac.seasons_label()
    return result
