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
    img = client.get(f"/api/assets/{a['id']}.png")
    assert img.status_code == 200 and img.headers["content-type"] == "image/png"
    client.delete(f"/api/assets/{a['id']}", params={"group": "true"})
    assert not [x for x in client.get("/api/assets").json() if x["group"] == a["id"]]
