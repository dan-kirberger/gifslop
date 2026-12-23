"""Tests for Frinkiac golden-age Simpsons quote search and prompt wizard integration."""

from __future__ import annotations

import time
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from gifslop import frinkiac, media, prompt, search
from gifslop.main import app

client = TestClient(app)


@pytest.fixture(scope="module", autouse=True)
def built_index():
    search.refresh(force=True)
    assert search._ready.wait(20)
    deadline = time.time() + 20
    while search._building and time.time() < deadline:
        time.sleep(0.05)


@pytest.fixture
def enable_frinkiac(monkeypatch):
    frinkiac.clear_cache()
    patched = replace(frinkiac.config, frinkiac_url="https://frinkiac.example", frinkiac_seasons="2-9")
    monkeypatch.setattr(frinkiac, "config", patched)
    yield patched
    frinkiac.clear_cache()


# ---- season filter & clustering --------------------------------------------------------


def test_parse_seasons_and_labels():
    assert frinkiac.parse_seasons("2-9") == frozenset(range(2, 10))
    assert frinkiac.parse_seasons("9-2") == frozenset(range(2, 10))
    assert frinkiac.parse_seasons("2, 4, 7-9") == frozenset({2, 4, 7, 8, 9})
    assert frinkiac.parse_seasons("all") is None
    assert frinkiac.parse_seasons("") is None

    assert frinkiac.seasons_label("2-9") == "S2\u2013S9"
    assert frinkiac.seasons_label("4") == "S4"
    assert frinkiac.seasons_label("2,4,7") == "S2,4,7"
    assert frinkiac.seasons_label("all") == "All seasons"


def test_search_moments_filters_seasons_and_clusters_nearby_frames(enable_frinkiac, monkeypatch):
    raw_hits = [
        # Outside golden age (S01, S11) -> filtered out
        {"Id": 1, "Episode": "S01E05", "Timestamp": 100_000, "Content": "Early quote", "Title": "Bart the General"},
        {"Id": 2, "Episode": "S11E10", "Timestamp": 200_000, "Content": "Stupid sexy Flanders", "Title": "Little Big Mom"},
        # Three consecutive frames from the same S04E01 moment -> clustered into 1
        {"Id": 3, "Episode": "S04E01", "Timestamp": 310_000, "Content": "Hail to thee,\nKamp Krusty", "Title": "Kamp Krusty"},
        {"Id": 4, "Episode": "S04E01", "Timestamp": 312_500, "Content": "Hail to thee, Kamp Krusty", "Title": "Kamp Krusty"},
        {"Id": 5, "Episode": "S04E01", "Timestamp": 307_000, "Content": "Hail to thee, Kamp Krusty", "Title": "Kamp Krusty"},
        # Later distinct moment in the same episode (>10s away) -> kept separately
        {"Id": 6, "Episode": "S04E01", "Timestamp": 640_000, "Content": "Don't be the boy", "Title": "Kamp Krusty"},
        # Another S2-S9 episode -> kept
        {"Id": 7, "Episode": "S07E21", "Timestamp": 593_468, "Content": "- For steamed hams. - Yes.", "Title": "22 Short Films About Springfield"},
    ]
    monkeypatch.setattr(frinkiac, "_get_json", lambda route, params: raw_hits if route == "/api/search" else {})

    res = frinkiac.search_moments("kamp krusty")
    assert res.raw_total == 7
    assert res.in_season_total == 5
    assert [(m.episode_key, m.timestamp_ms) for m in res.moments] == [
        ("S04E01", 310_000),
        ("S04E01", 640_000),
        ("S07E21", 593_468),
    ]
    assert res.moments[0].quote == "Hail to thee, Kamp Krusty"
    assert res.moments[0].thumb_url == "https://frinkiac.example/img/S04E01/310000/medium.jpg"


def test_caption_window_uses_subtitles_and_falls_back(enable_frinkiac, monkeypatch):
    payload = {
        "Subtitles": [
            {"StartTimestamp": 588_713, "EndTimestamp": 591_591, "Content": "Patented Skinner burgers."},
            {"StartTimestamp": 591_674, "EndTimestamp": 594_969, "Content": "- For steamed hams. - Yes."},
            {"StartTimestamp": 595_052, "EndTimestamp": 596_762, "Content": "Yes, and you call them steamed hams"},
        ]
    }
    monkeypatch.setattr(frinkiac, "_get_json", lambda route, params: payload)
    a, b, quote = frinkiac.caption_window("S07E21", 593_468)
    assert a == pytest.approx(588.713)
    assert b == pytest.approx(596.762)
    assert quote == "- For steamed hams. - Yes."

    # Wide span (> MAX_WINDOW_SEC) focuses around the matched subtitle
    wide = {
        "Subtitles": [
            {"StartTimestamp": 100_000, "EndTimestamp": 102_000, "Content": "Way earlier"},
            {"StartTimestamp": 120_000, "EndTimestamp": 123_000, "Content": "Target line"},
            {"StartTimestamp": 140_000, "EndTimestamp": 142_000, "Content": "Way later"},
        ]
    }
    monkeypatch.setattr(frinkiac, "_get_json", lambda route, params: wide)
    a2, b2, q2 = frinkiac.caption_window("S04E01", 121_500)
    assert a2 == pytest.approx(118.0)
    assert b2 == pytest.approx(125.5)
    assert q2 == "Target line"

    # Error falls back to +- window
    def _boom(_route, _params):
        raise frinkiac.FrinkiacError("timed out")

    monkeypatch.setattr(frinkiac, "_get_json", _boom)
    a3, b3, q3 = frinkiac.caption_window("S04E01", 100_000)
    assert (a3, b3, q3) == (97.0, 104.0, "")


# ---- prompt planner + API integration --------------------------------------------------


def test_prompt_quote_search_matches_local_simpsons_and_picks_moment(enable_frinkiac, monkeypatch):
    def fake_get(route, params):
        if route == "/api/search":
            assert params["q"] == "hail to thee"
            return [
                # In local test library (conftest.py has S04E01 and S04E02)
                {"Id": 10, "Episode": "S04E01", "Timestamp": 310_000, "Content": "Hail to thee, Kamp Krusty", "Title": "Kamp Krusty"},
                {"Id": 11, "Episode": "S04E01", "Timestamp": 312_000, "Content": "Hail to thee, Kamp Krusty", "Title": "Kamp Krusty"},
                # Not in local test library -> skipped from clickable candidates
                {"Id": 12, "Episode": "S07E21", "Timestamp": 593_468, "Content": "Hail to steamed hams", "Title": "22 Short Films"},
            ]
        if route == "/api/caption":
            assert params == {"e": "S04E01", "t": 310_000}
            return {
                "Subtitles": [
                    {"StartTimestamp": 308_000, "EndTimestamp": 311_500, "Content": "Hail to thee, Kamp Krusty"},
                    {"StartTimestamp": 311_600, "EndTimestamp": 314_500, "Content": "By the shores of Big Snake Lake"},
                ]
            }
        raise AssertionError(f"unexpected route {route}")

    monkeypatch.setattr(frinkiac, "_get_json", fake_get)
    fake_info = media.MediaInfo(
        key="k", duration=1320.0, fps=24.0, width=640, height=480, dar=4 / 3,
        codec="h264", hdr=False, dv_profile=None, interlaced=False, has_audio=True, tonemap="none",
    )
    monkeypatch.setattr(media, "probe", lambda _p: fake_info)

    # Step 1: prompt with quote + format + auto-captions (no timestamps)
    res = client.post("/api/prompt", json={"prompt": "the simpsons hail to thee gif with subtitles"})
    assert res.status_code == 200
    body = res.json()
    assert body["ambiguous"] is True
    assert body["source"] is None
    assert body["search_source"] == "frinkiac"
    assert body["frinkiac_query"] == "hail to thee"
    assert body["frinkiac_seasons"] == "S2\u2013S9"
    assert body["format"] == "gif"
    assert body["auto_captions"] is True
    # Should NOT warn that auto-captions lack a time range before picking a moment
    assert not any("need a start and end time" in w for w in body["warnings"])
    assert len(body["candidates"]) == 1
    cand = body["candidates"][0]
    assert cand["title"] == "Kamp Krusty"
    assert cand["moment"] == {
        "episode": "S04E01",
        "timestamp_ms": 310_000,
        "timestamp": 310.0,
        "quote": "Hail to thee, Kamp Krusty",
        "thumb_url": "https://frinkiac.example/img/S04E01/310000/medium.jpg",
    }

    # Step 2: user clicks the moment candidate -> resolves caption window & opens draft
    picked = client.post(
        "/api/prompt",
        json={
            "prompt": "the simpsons hail to thee gif with subtitles",
            "path": cand["path"],
            "moment": {
                "episode": cand["moment"]["episode"],
                "timestamp_ms": cand["moment"]["timestamp_ms"],
                "quote": cand["moment"]["quote"],
            },
        },
    )
    assert picked.status_code == 200
    pbody = picked.json()
    assert pbody["ambiguous"] is False
    assert pbody["search_source"] == "frinkiac"
    assert pbody["source"]["title"] == "Kamp Krusty"
    assert pbody["start"] == 308.0
    assert pbody["end"] == 314.5
    assert pbody["format"] == "gif"
    assert pbody["auto_captions"] is True
    assert any("Frinkiac" in w and "off by a few seconds" in w for w in pbody["warnings"])


def test_explicit_frinkiac_prefix_bypasses_title_match(enable_frinkiac, monkeypatch):
    monkeypatch.setattr(
        frinkiac,
        "_get_json",
        lambda route, params: [
            {"Id": 20, "Episode": "S04E01", "Timestamp": 120_000, "Content": "Kamp Krusty!", "Title": "Kamp Krusty"},
        ],
    )
    plan = prompt.plan_prompt("frinkiac kamp krusty")
    assert plan["search_source"] == "frinkiac"
    assert plan["ambiguous"] is True
    assert plan["frinkiac_query"] == "kamp krusty"
    assert len(plan["candidates"]) == 1


def test_frinkiac_warnings_for_out_of_season_missing_episode_and_offline(enable_frinkiac, monkeypatch):
    # Only post-golden-age match -> clear S2-S9 season warning
    monkeypatch.setattr(
        frinkiac,
        "_get_json",
        lambda _r, _p: [{"Id": 1, "Episode": "S11E10", "Timestamp": 50_000, "Content": "Stupid sexy Flanders", "Title": "Little Big Mom"}],
    )
    p_season = prompt.plan_prompt("stupid sexy flanders")
    assert p_season["candidates"] == []
    assert any("S2\u2013S9" in w and "other seasons" in w for w in p_season["warnings"])

    # In-season match, but episode isn't in local library -> clear library warning
    monkeypatch.setattr(
        frinkiac,
        "_get_json",
        lambda _r, _p: [{"Id": 2, "Episode": "S07E21", "Timestamp": 593_468, "Content": "Steamed hams", "Title": "22 Short Films About Springfield"}],
    )
    p_missing = prompt.plan_prompt("steamed hams")
    assert p_missing["candidates"] == []
    assert any("S07E21" in w and "aren't in your library" in w for w in p_missing["warnings"])

    # Frinkiac unreachable -> clean warning, no crash
    def _down(_r, _p):
        raise frinkiac.FrinkiacError("connection refused")

    monkeypatch.setattr(frinkiac, "_get_json", _down)
    p_down = prompt.plan_prompt("aurora borealis")
    assert p_down["candidates"] == []
    assert any("unavailable" in w for w in p_down["warnings"])


def test_explicit_timestamps_never_trigger_frinkiac(enable_frinkiac, monkeypatch):
    called = False

    def _fail(*_a, **_kw):
        nonlocal called
        called = True
        raise AssertionError("Frinkiac should not be called when timestamps are explicit")

    monkeypatch.setattr(frinkiac, "_get_json", _fail)
    plan = prompt.plan_prompt("make a gif 0:10-0:15 of Nonexistent Quote XYZ")
    assert called is False
    assert plan["source"] is None
    assert any("Couldn't find" in w for w in plan["warnings"])


def test_api_rejects_negative_moment_timestamp(enable_frinkiac):
    res = client.post(
        "/api/prompt",
        json={
            "prompt": "steamed hams",
            "path": "TV/The Simpsons/Season 4/The Simpsons - S04E01 - Kamp Krusty.mkv",
            "moment": {"episode": "S04E01", "timestamp_ms": -5},
        },
    )
    assert res.status_code == 400
