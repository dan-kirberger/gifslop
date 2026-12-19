import time

import pytest

from gifslop import search


@pytest.fixture(scope="module", autouse=True)
def built_index():
    search.refresh(force=True)
    assert search._ready.wait(20)
    deadline = time.time() + 20
    while search._building and time.time() < deadline:  # wait for the .nfo plot pass too
        time.sleep(0.05)


def titles(q, **kw):
    return [(h["kind"], h["title"]) for h in search.search(q, **kw)]


def test_episode_title_finds_the_episode():
    hits = search.search("kamp krusty")
    assert hits[0]["kind"] == "episode"
    assert hits[0]["title"] == "Kamp Krusty"
    assert hits[0]["show"] == "The Simpsons"
    assert (hits[0]["season"], hits[0]["episode"]) == (4, 1)


def test_show_name_ranks_the_show_first():
    kinds = titles("simpsons")
    assert kinds[0] == ("show", "The Simpsons")
    assert ("movie", "The Simpsons Movie (2007)") in kinds


def test_episode_codes_and_partial_words():
    assert titles("simpsons s04e02")[0] == ("episode", "A Streetcar Named Marge")
    assert titles("streetcar mar")[0] == ("episode", "A Streetcar Named Marge")


def test_plot_from_kodi_nfo_is_searchable_with_snippet():
    hits = search.search("expense account")
    assert hits and hits[0]["title"] == "Mole Hunt"
    assert "expense account" in hits[0]["snippet"]


def test_scene_nfo_and_samples_are_ignored():
    assert search.search("ascii art") == []
    assert all("sample" not in h["path"].lower() for h in search.search("show"))


def test_dotted_scene_names():
    assert titles("mr plow")[0] == ("episode", "Mr Plow")


def test_empty_query():
    assert search.search("  ") == []
