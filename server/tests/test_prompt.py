import time

import pytest
from fastapi.testclient import TestClient

from gifslop import gpu, media, prompt, search
from gifslop.main import app

client = TestClient(app)


@pytest.fixture(scope="module", autouse=True)
def built_index():
    search.refresh(force=True)
    assert search._ready.wait(20)
    deadline = time.time() + 20
    while search._building and time.time() < deadline:
        time.sleep(0.05)


# ---- pure parser tests -----------------------------------------------------------------


def test_parse_canonical_gif_with_subtitles():
    p = prompt.parse_prompt("make a gif from 14:03 to 14:12 of Simpsons Kamp Krusty with subtitles")
    assert p.query == "Simpsons Kamp Krusty"
    assert p.start == 843.0
    assert p.end == 852.0
    assert p.format == "gif"
    assert p.aspect is None
    assert p.auto_captions is True
    assert p.captions == []
    assert p.warnings == []


def test_parse_time_formats():
    p1 = prompt.parse_prompt("clip 0:30 to 0:38 of S04E01 with captions")
    assert (p1.start, p1.end, p1.query, p1.auto_captions) == (30.0, 38.0, "S04E01", True)

    p2 = prompt.parse_prompt("14:03–14:12 Kamp Krusty")
    assert (p2.start, p2.end, p2.query) == (843.0, 852.0, "Kamp Krusty")

    p3 = prompt.parse_prompt("mp4 1:02:15-1:02:24 of Archer Mole Hunt")
    assert (p3.start, p3.end, p3.format, p3.query) == (3735.0, 3744.0, "mp4", "Archer Mole Hunt")

    p4 = prompt.parse_prompt("at 14:03 for 8s of Kamp Krusty")
    assert (p4.start, p4.end, p4.query) == (843.0, 851.0, "Kamp Krusty")

    p5 = prompt.parse_prompt("make a 10s gif starting at 1:30 of Mole Hunt")
    assert (p5.start, p5.end, p5.format, p5.query) == (90.0, 100.0, "gif", "Mole Hunt")

    p6 = prompt.parse_prompt("from 30 to 38 seconds of Kamp Krusty")
    assert (p6.start, p6.end, p6.query) == (30.0, 38.0, "Kamp Krusty")

    p7 = prompt.parse_prompt("14m03s to 14m12.5s Kamp Krusty")
    assert (p7.start, p7.end, p7.query) == (843.0, 852.5, "Kamp Krusty")


def test_parse_single_timestamp_and_reversed_range():
    p_single = prompt.parse_prompt("open Kamp Krusty at 14:03")
    assert p_single.start == 843.0
    assert p_single.end is None
    assert any("No end time" in w for w in p_single.warnings)

    p_rev = prompt.parse_prompt("from 14:12 to 14:03 of Kamp Krusty")
    assert p_rev.start == 852.0
    assert p_rev.end is None
    assert any("after start" in w for w in p_rev.warnings)


def test_parse_explicit_captions_and_positions():
    p = prompt.parse_prompt('make a gif 0:10-0:15 of Kamp Krusty saying "don\'t have a cow"')
    assert p.captions == [{"text": "don't have a cow", "position": "bottom"}]
    assert p.auto_captions is False
    assert p.query == "Kamp Krusty"

    p2 = prompt.parse_prompt('clip 0:05 to 0:12 of Mole Hunt with top caption "PHRASING" and bottom caption "BOOM"')
    assert p2.captions == [
        {"text": "PHRASING", "position": "top"},
        {"text": "BOOM", "position": "bottom"},
    ]
    assert p2.auto_captions is False
    assert p2.query == "Mole Hunt"

    p3 = prompt.parse_prompt("clip 0:05-0:10 of Kamp Krusty with caption 'from 9 to 5'")
    assert p3.captions == [{"text": "from 9 to 5", "position": "bottom"}]
    assert (p3.start, p3.end) == (5.0, 10.0)


def test_parse_subtitles_negation():
    p = prompt.parse_prompt("make a gif 0:10-0:15 of Kamp Krusty without subtitles")
    assert p.auto_captions is False
    assert p.query == "Kamp Krusty"


def test_parse_aspects_and_9_16_timestamp_disambiguation():
    p_sq = prompt.parse_prompt("make a square gif at 0:10 for 6s of Kamp Krusty")
    assert (p_sq.format, p_sq.aspect, p_sq.start, p_sq.end) == ("gif", "1:1", 10.0, 16.0)

    p_shorts = prompt.parse_prompt("shorts mp4 9:16 to 9:24 of Kamp Krusty")
    assert (p_shorts.format, p_shorts.aspect, p_shorts.start, p_shorts.end) == ("mp4", "9:16", 556.0, 564.0)

    p_ratio = prompt.parse_prompt("make a 9:16 video from 0:10 to 0:18 of Kamp Krusty")
    assert (p_ratio.format, p_ratio.aspect, p_ratio.start, p_ratio.end) == ("mp4", "9:16", 10.0, 18.0)

    p_wide = prompt.parse_prompt("16:9 mp4 0:05-0:10 of A Few Good Men")
    assert (p_wide.format, p_wide.aspect, p_wide.query) == ("mp4", "16:9", "A Few Good Men")


# ---- source resolution & planning tests ------------------------------------------------


def test_plan_resolves_episode_and_warns_gpu_offline():
    plan = prompt.plan_prompt("make a gif from 14:03 to 14:12 of Simpsons Kamp Krusty with subtitles")
    assert plan["ambiguous"] is False
    assert plan["source"] is not None
    assert plan["source"]["title"] == "Kamp Krusty"
    assert plan["source"]["path"].endswith("Kamp Krusty.mkv")
    assert plan["start"] == 843.0
    assert plan["end"] == 852.0
    assert plan["format"] == "gif"
    assert plan["auto_captions"] is True
    assert plan["gpu_ok"] is False
    assert any("GPU" in w for w in plan["warnings"])
    assert "Kamp Krusty" in plan["summary"]


def test_plan_resolves_season_episode_and_movie_with_article():
    p_ep = prompt.plan_prompt("clip 0:30 to 0:38 of Simpsons season 4 episode 2")
    assert p_ep["source"] is not None
    assert p_ep["source"]["title"] == "A Streetcar Named Marge"

    p_mov = prompt.plan_prompt("from 0:10 to 0:18 of A Few Good Men")
    assert p_mov["source"] is not None
    assert p_mov["source"]["kind"] == "movie"
    assert "Few Good Men" in p_mov["source"]["title"]

    p_fb = prompt.plan_prompt("make a gif from 0:10 to 0:18 of the episode Mole Hunt")
    assert p_fb["source"] is not None
    assert p_fb["source"]["title"] == "Mole Hunt"


def test_plan_ambiguous_returns_candidates_without_guessing():
    plan = prompt.plan_prompt("make a gif from 0:10 to 0:18 of simpsons")
    assert plan["ambiguous"] is True
    assert plan["source"] is None
    titles = [c["title"] for c in plan["candidates"]]
    assert "Kamp Krusty" in titles
    assert "A Streetcar Named Marge" in titles


def test_plan_unknown_source_warns():
    plan = prompt.plan_prompt("make a gif 0:10-0:15 of Nonexistent Episode XYZ")
    assert plan["source"] is None
    assert plan["ambiguous"] is False
    assert plan["candidates"] == []
    assert any("Couldn't find" in w for w in plan["warnings"])


def test_plan_snaps_to_fps_and_clamps_duration(monkeypatch):
    fake_info = media.MediaInfo(
        key="k",
        duration=20.0,
        fps=24.0,
        width=640,
        height=360,
        dar=16 / 9,
        codec="h264",
        hdr=False,
        dv_profile=None,
        interlaced=False,
        has_audio=True,
        tonemap="none",
    )
    monkeypatch.setattr(media, "probe", lambda _p: fake_info)
    monkeypatch.setattr(gpu, "health", lambda: {"configured": True, "ok": True, "gpu": "RTX 5090"})

    # Normal range gets snapped to 24fps grid and gpu_ok=True skips GPU warning
    p_ok = prompt.plan_prompt("make a gif from 0:05.01 to 0:10.03 of Kamp Krusty with subtitles")
    assert p_ok["gpu_ok"] is True
    assert p_ok["start"] == round(round(5.01 * 24.0) / 24.0, 6)
    assert p_ok["end"] == round(round(10.03 * 24.0) / 24.0, 6)
    assert p_ok["source"]["duration"] == 20.0
    assert p_ok["warnings"] == []

    # End beyond duration gets clamped with warning
    p_clamp = prompt.plan_prompt("gif from 0:15 to 0:30 of Kamp Krusty")
    assert p_clamp["start"] == 15.0
    assert p_clamp["end"] == 20.0
    assert any("clamped" in w for w in p_clamp["warnings"])

    # Start beyond duration clears range with warning
    p_oob = prompt.plan_prompt("gif from 1:00 to 1:10 of Kamp Krusty")
    assert p_oob["start"] is None
    assert p_oob["end"] is None
    assert any("past the end" in w for w in p_oob["warnings"])


# ---- HTTP API tests --------------------------------------------------------------------


def test_api_prompt_endpoint_and_disambiguation_selection():
    assert client.post("/api/prompt", json={"prompt": "   "}).status_code == 400

    res = client.post(
        "/api/prompt",
        json={"prompt": 'make a gif from 0:10 to 0:18 of simpsons with caption "hello"'},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["ambiguous"] is True
    assert body["captions"] == [{"text": "hello", "position": "bottom"}]
    pick = next(c for c in body["candidates"] if c["title"] == "Kamp Krusty")

    chosen = client.post(
        "/api/prompt",
        json={"prompt": 'make a gif from 0:10 to 0:18 of simpsons with caption "hello"', "path": pick["path"]},
    )
    assert chosen.status_code == 200
    cbody = chosen.json()
    assert cbody["ambiguous"] is False
    assert cbody["source"]["path"] == pick["path"]
    assert cbody["captions"] == [{"text": "hello", "position": "bottom"}]


def test_plan_degrades_cleanly_when_ffprobe_missing(monkeypatch):
    def _missing(_p):
        raise FileNotFoundError("ffprobe")

    monkeypatch.setattr(media, "probe", _missing)
    plan = prompt.plan_prompt("make a gif from 0:10 to 0:18 of Kamp Krusty")
    assert plan["source"] is not None
    assert plan["start"] == 10.0
    assert plan["end"] == 18.0


def test_api_prompt_rejects_path_escape():
    res = client.post("/api/prompt", json={"prompt": "gif 0:01-0:05", "path": "../../etc/passwd"})
    assert res.status_code == 400
