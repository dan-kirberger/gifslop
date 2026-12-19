import pytest

from gifslop.library import parse_name


@pytest.mark.parametrize(
    ("name", "season", "episode", "title"),
    [
        ("The Simpsons - S04E01 - Kamp Krusty.avi", 4, 1, "Kamp Krusty"),
        ("Archer (2009) - S01E01 - Mole Hunt.mkv", 1, 1, "Mole Hunt"),
        ("Show.S01E02.Mr.Plow.1080p.WEB-DL.mkv", 1, 2, "Mr Plow"),
        ("American Dad! - S03E01 - Camp Refoogee MULTI.mkv", 3, 1, "Camp Refoogee"),
        ("Show - S01E01 - The Multiverse.mkv", 1, 1, "The Multiverse"),
        ("show.4x05.mkv", 4, 5, "Episode 5"),
    ],
)
def test_parse_episode_names(name, season, episode, title):
    p = parse_name(name)
    assert (p["season"], p["episode"], p["title"]) == (season, episode, title)


def test_parse_movie_name_drops_release_junk():
    p = parse_name("Some.Movie.2160p.UHD.BluRay.REMUX.mkv")
    assert "season" not in p
    assert p["title"] == "Some Movie"
