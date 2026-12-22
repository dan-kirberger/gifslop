import io
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from gifslop.config import config
from gifslop.main import app

client = TestClient(app)
ALICE = {"tailscale-user-login": "alice@example.com", "tailscale-user-name": "Alice"}
BOB = {"tailscale-user-login": "bob@example.com", "tailscale-user-name": "Bob"}


def test_status_without_gpu():
    r = client.get("/api/status").json()
    assert r["mediaRootOk"] is True
    assert r["gpu"]["configured"] is False


def test_browse_and_search():
    libs = client.get("/api/browse").json()["dirs"]
    assert [d["name"] for d in libs] == ["TV", "Movies"]
    hits = client.get("/api/search", params={"q": "mole hunt"}).json()
    assert hits[0]["path"].endswith("Mole Hunt.mkv")


def test_unknown_api_paths_are_404_not_the_app_page():
    assert client.get("/api/nope").status_code == 404


def test_browse_refuses_escapes():
    assert client.get("/api/browse", params={"path": "../.."}).status_code == 400


def test_identity_from_tailscale_headers_and_nicknames():
    me = client.get("/api/me", headers=ALICE).json()
    assert me == {**me, "id": "ts:alice@example.com", "name": "Alice", "via": "tailscale serve"}
    assert client.put("/api/me", json={"name": "Al"}, headers=ALICE).json()["name"] == "Al"
    assert client.get("/api/me", headers=ALICE).json()["name"] == "Al"
    client.put("/api/me", json={"name": ""}, headers=ALICE)  # back to the default
    assert client.get("/api/me", headers=ALICE).json()["name"] == "Alice"


def test_identity_falls_back_to_address():
    me = client.get("/api/me").json()
    assert me["id"].startswith("ip:") and me["via"] == "network address"


def fake_export(export_id, owner=None, private=False):
    (config.exports_dir / f"{export_id}.gif").write_bytes(b"GIF89a")
    meta = {"id": export_id, "file": f"{export_id}.gif", "format": "gif", "name": "test", "source": "x.mkv",
            "start": 1, "end": 2, "width": 10, "height": 10, "size": 6, "created": 1.0,
            "owner": owner, "private": private, "request": {}, "clip": {"inT": 1, "outT": 2}}
    (config.exports_dir / f"{export_id}.json").write_text(json.dumps(meta))


@pytest.fixture
def alices_private_export():
    fake_export("20260101-000000-aaaaaa", {"id": "ts:alice@example.com", "name": "Alice"}, private=True)
    yield "20260101-000000-aaaaaa"
    for f in config.exports_dir.glob("20260101-000000-aaaaaa.*"):
        f.unlink()


def test_private_exports_are_hidden_from_others(alices_private_export):
    eid = alices_private_export
    mine = client.get("/api/exports", headers=ALICE).json()
    assert [m["id"] for m in mine] == [eid] and mine[0]["mine"] is True
    assert "clip" not in mine[0] and "request" not in mine[0]
    assert client.get("/api/exports", headers=BOB).json() == []
    assert client.get(f"/api/exports/{eid}/file", headers=BOB).status_code == 404
    assert client.delete(f"/api/exports/{eid}", headers=BOB).status_code == 404
    assert client.get(f"/api/exports/{eid}", headers=ALICE).json()["clip"] == {"inT": 1, "outT": 2}


def test_only_the_owner_changes_shared_exports():
    eid = "20260101-000000-bbbbbb"
    fake_export(eid, {"id": "ts:alice@example.com", "name": "Alice"})
    assert client.patch(f"/api/exports/{eid}", json={"private": True}, headers=BOB).status_code == 403
    assert client.delete(f"/api/exports/{eid}", headers=BOB).status_code == 403
    assert client.patch(f"/api/exports/{eid}", json={"private": True}, headers=ALICE).json() == {"ok": True}
    assert client.delete(f"/api/exports/{eid}", headers=ALICE).json() == {"ok": True}
    assert not list(config.exports_dir.glob(f"{eid}.*"))


def png(color=(200, 30, 30, 255)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGBA", (40, 30), color).save(buf, "PNG")
    return buf.getvalue()


def test_sticker_versions_share_a_group():
    a = client.post("/api/assets", params={"name": "pal"}, content=png()).json()
    b = client.post("/api/assets", params={"name": "ignored", "group": a["id"], "variant": "cut out"}, content=png((0, 0, 0, 255))).json()
    listed = {x["id"]: x for x in client.get("/api/assets").json()}
    assert listed[b["id"]]["group"] == a["id"] and listed[b["id"]]["name"] == "pal"
    assert listed[b["id"]]["variant"] == "cut out"
    assert listed[a["id"]]["kind"] == "free" and listed[a["id"]]["face_box"] is None
    img = client.get(f"/api/assets/{a['id']}.png")
    assert img.status_code == 200 and img.headers["content-type"] == "image/png"
    client.delete(f"/api/assets/{a['id']}", params={"group": "true"})
    assert not [x for x in client.get("/api/assets").json() if x["group"] == a["id"]]


def test_sticker_kind_guess_and_update(monkeypatch):
    from gifslop import assets

    # Large detected face -> guesses kind="face" and stores face_box
    monkeypatch.setattr(assets, "detect_face", lambda _im: [0.15, 0.1, 0.85, 0.8])
    a = client.post("/api/assets", params={"name": "face-pic"}, content=png()).json()
    assert a["kind"] == "face" and a["face_box"] == [0.15, 0.1, 0.85, 0.8]

    # Explicit kind overrides guess; sibling variation keeps its own kind
    b = client.post("/api/assets", params={"name": "ignored", "group": a["id"], "variant": "full", "kind": "body"}, content=png()).json()
    assert b["kind"] == "body" and b["group"] == a["id"]

    # Invalid kind rejected
    assert client.post("/api/assets", params={"name": "bad", "kind": "nope"}, content=png()).status_code == 400

    # Patch kind on one variation doesn't alter sibling
    patched = client.patch(f"/api/assets/{b['id']}", params={"kind": "free"}).json()
    assert patched["kind"] == "free"
    listed = {x["id"]: x for x in client.get("/api/assets").json()}
    assert listed[a["id"]]["kind"] == "face" and listed[b["id"]]["kind"] == "free"

    # Patch via JSON body updates face_box and name (name updates whole group)
    patched2 = client.patch(f"/api/assets/{a['id']}", json={"name": "renamed", "face_box": [0.2, 0.2, 0.8, 0.8]}).json()
    assert patched2["name"] == "renamed" and patched2["face_box"] == [0.2, 0.2, 0.8, 0.8]
    listed2 = {x["id"]: x for x in client.get("/api/assets").json()}
    assert listed2[b["id"]]["name"] == "renamed"

    client.delete(f"/api/assets/{a['id']}", params={"group": "true"})


def test_legacy_asset_defaults_to_free():
    from gifslop import assets

    legacy_id = "111122223333"
    (assets._dir() / f"{legacy_id}.png").write_bytes(png())
    (assets._dir() / f"{legacy_id}.json").write_text(
        json.dumps({"id": legacy_id, "name": "old", "width": 40, "height": 30, "created": 1.0}),
        encoding="utf-8",
    )
    try:
        listed = {x["id"]: x for x in client.get("/api/assets").json()}
        assert listed[legacy_id]["kind"] == "free"
        assert listed[legacy_id]["face_box"] is None
    finally:
        client.delete(f"/api/assets/{legacy_id}")


def test_regions_offline_cached_and_recovery(monkeypatch, tmp_path):
    from dataclasses import replace

    from gifslop import gpu, media

    video_path = "TV/The Simpsons/Season 4/The Simpsons - S04E01 - Kamp Krusty.mkv"
    fake_info = media.MediaInfo(
        key="deadbeef1234", duration=60.0, fps=24.0, width=640, height=480,
        dar=4 / 3, codec="h264", hdr=False, dv_profile=None, interlaced=False,
        has_audio=False, tonemap="none",
    )
    frame_file = tmp_path / "frame.jpg"
    Image.new("RGB", (320, 240), (80, 90, 100)).save(frame_file, "JPEG")

    monkeypatch.setattr(media, "probe", lambda _p: fake_info)
    monkeypatch.setattr(media, "frame", lambda _p, _info, _t, _w: frame_file)
    gpu.clear_regions_cache()

    # 1) Without GPU configured -> graceful ok=False
    r0 = client.get("/api/regions", params={"path": video_path, "t": 10.0})
    assert r0.status_code == 200
    d0 = r0.json()
    assert d0["ok"] is False and d0["faces"] == [] and d0["people"] == [] and d0["reason"]

    # 2) Mock file configured -> returns mocked regions
    mock_file = tmp_path / "regions.json"
    mock_file.write_text(json.dumps({
        "faces": [{"box": [0.2, 0.1, 0.4, 0.35], "score": 0.94}],
        "people": [{"box": [0.15, 0.1, 0.5, 0.9], "score": 0.88}],
    }), encoding="utf-8")
    monkeypatch.setattr(gpu, "config", replace(config, regions_mock=str(mock_file)))
    r_mock = client.get("/api/regions", params={"path": video_path, "t": 10.0}).json()
    assert r_mock["ok"] is True and len(r_mock["faces"]) == 1 and len(r_mock["people"]) == 1

    # 3) Live GPU worker: busy error is NOT cached; subsequent success IS cached per (path, t)
    monkeypatch.setattr(gpu, "config", replace(config, gpu_url="http://gpu.test:8770", regions_mock=""))
    calls = {"n": 0, "busy": True}

    def fake_detect(_jpg: bytes):
        calls["n"] += 1
        if calls["busy"]:
            raise gpu.GPUError("GPU paused: someone is gaming")
        return {
            "faces": [{"box": [0.3, 0.2, 0.5, 0.45], "score": 0.95}],
            "people": [{"box": [0.25, 0.15, 0.6, 0.95], "score": 0.91}],
        }

    monkeypatch.setattr(gpu, "detect", fake_detect)
    r_busy = client.get("/api/regions", params={"path": video_path, "t": 12.0}).json()
    assert r_busy["ok"] is False and "gaming" in r_busy["reason"] and calls["n"] == 1

    calls["busy"] = False
    r_ok1 = client.get("/api/regions", params={"path": video_path, "t": 12.0}).json()
    assert r_ok1["ok"] is True and r_ok1["faces"][0]["box"] == [0.3, 0.2, 0.5, 0.45] and calls["n"] == 2

    # Same frame (within half-frame quantization) hits cache -> detect NOT called again
    r_ok2 = client.get("/api/regions", params={"path": video_path, "t": 12.005}).json()
    assert r_ok2["ok"] is True and calls["n"] == 2

    # Different frame calls detect again
    r_ok3 = client.get("/api/regions", params={"path": video_path, "t": 15.0}).json()
    assert r_ok3["ok"] is True and calls["n"] == 3

    # Memory cache cleared -> disk cache still serves without calling detect
    gpu.clear_regions_cache()
    r_disk = client.get("/api/regions", params={"path": video_path, "t": 12.0}).json()
    assert r_disk["ok"] is True and calls["n"] == 3

    # Bad path rejected
    assert client.get("/api/regions", params={"path": "../../etc/passwd", "t": 1.0}).status_code == 400
