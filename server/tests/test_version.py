from gifslop import version


def test_remembers_previous_version(monkeypatch, tmp_path):
    monkeypatch.setattr(version, "_FILE", tmp_path / "version.json")
    monkeypatch.setattr(version, "REPO", "https://github.com/x/gifslop")

    monkeypatch.setattr(version, "VERSION", "2026.12.18-2200")
    monkeypatch.setattr(version, "COMMIT", "a" * 40)
    version.note_startup()
    first = version.info()
    assert first["previous"] is None
    assert first["changes"] == f"https://github.com/x/gifslop/commits/{'a' * 40}"

    # restart on the same build: nothing changes
    version.note_startup()
    assert version.info()["previous"] is None

    # upgrade
    monkeypatch.setattr(version, "VERSION", "2026.12.19-1717")
    monkeypatch.setattr(version, "COMMIT", "b" * 40)
    version.note_startup()
    v = version.info()
    assert v["version"] == "2026.12.19-1717" and v["commit"] == "bbbbbbb"
    assert v["previous"] == {"version": "2026.12.18-2200", "commit": "aaaaaaa"}
    assert v["changes"] == f"https://github.com/x/gifslop/compare/{'a' * 40}...{'b' * 40}"

    # later restarts of the new build keep remembering where it came from
    version.note_startup()
    assert version.info()["previous"]["version"] == "2026.12.18-2200"
