"""Tests for user-uploaded videos and animated GIFs."""

import io
import shutil
import subprocess
import tempfile
import time
from dataclasses import replace
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

from gifslop import media, uploads
from gifslop.config import config
from gifslop.main import app

client = TestClient(app)
ALICE = {"tailscale-user-login": "alice@example.com", "tailscale-user-name": "Alice"}
BOB = {"tailscale-user-login": "bob@example.com", "tailscale-user-name": "Bob"}

_HAS_FFMPEG = bool(shutil.which(config.ffmpeg) and shutil.which(config.ffprobe))
needs_ffmpeg = pytest.mark.skipif(not _HAS_FFMPEG, reason="ffmpeg/ffprobe not installed")


def _fake_info(p: Path, **overrides) -> media.MediaInfo:
    base = dict(
        key=media.file_key(p),
        duration=3.0,
        fps=15.0,
        width=320,
        height=240,
        dar=320 / 240,
        codec="h264",
        hdr=False,
        dv_profile=None,
        interlaced=False,
        has_audio=True,
        tonemap="none",
    )
    base.update(overrides)
    return media.MediaInfo(**base)


def _make_mp4(duration: float = 2.0) -> bytes:
    with tempfile.TemporaryDirectory() as d:
        out = Path(d) / "clip.mp4"
        subprocess.run(
            [
                config.ffmpeg,
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                f"testsrc=size=160x120:rate=12:duration={duration}",
                "-f",
                "lavfi",
                "-i",
                f"sine=frequency=440:duration={duration}",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
                str(out),
            ],
            check=True,
        )
        return out.read_bytes()


def _make_animated_gif(width: int = 121, height: int = 91, n_frames: int = 20, duration_ms: int = 100) -> bytes:
    """Animated GIF with odd dimensions and delta-optimized moving blocks."""
    frames = []
    colors = [(220, 40, 40), (40, 200, 60), (40, 80, 220), (230, 200, 30)]
    for i in range(n_frames):
        im = Image.new("RGB", (width, height), (20, 24, 32))
        draw = ImageDraw.Draw(im)
        x = (i * 5) % (width - 24)
        draw.rectangle([x, 15, x + 24, height - 15], fill=colors[i % len(colors)])
        frames.append(im)
    buf = io.BytesIO()
    frames[0].save(buf, format="GIF", save_all=True, append_images=frames[1:], duration=duration_ms, loop=0, optimize=True)
    return buf.getvalue()


def _wait_export(job_id: str) -> dict:
    for _ in range(120):
        j = client.get(f"/api/jobs/{job_id}").json()
        if j["status"] in ("done", "error"):
            return j
        time.sleep(0.1)
    raise AssertionError("export timed out")


# --------------------------------------------------------------------------- pure-Python tests (no ffmpeg needed)


def test_upload_lifecycle_and_ownership(monkeypatch):
    monkeypatch.setattr(media, "probe", lambda p: _fake_info(p, duration=4.5, width=480, height=270))

    res = client.post(
        "/api/uploads",
        params={"filename": "My Vacation Clip.mp4"},
        content=b"fake-video-bytes",
        headers={**ALICE, "content-type": "video/mp4"},
    )
    assert res.status_code == 200, res.text
    up = res.json()
    assert up["path"].startswith("_uploads/")
    assert up["name"] == "My Vacation Clip.mp4"
    assert up["title"] == "My Vacation Clip"
    assert up["duration"] == 4.5
    assert up["mine"] is True

    # Listed for both Alice (mine=True) and Bob (mine=False)
    alice_list = [u for u in client.get("/api/uploads", headers=ALICE).json() if u["id"] == up["id"]]
    bob_list = [u for u in client.get("/api/uploads", headers=BOB).json() if u["id"] == up["id"]]
    assert len(alice_list) == 1 and alice_list[0]["mine"] is True
    assert len(bob_list) == 1 and bob_list[0]["mine"] is False

    # /api/media/info resolves `_uploads/...` and uses the friendly filename + 0.5s thumb interval
    info = client.get("/api/media/info", params={"path": up["path"]})
    assert info.status_code == 200
    info_json = info.json()
    assert info_json["name"] == "My Vacation Clip.mp4"
    assert info_json["title"] == "My Vacation Clip"
    assert info_json["thumbs"]["interval"] == 0.5

    # Bob cannot delete Alice's upload; Alice can
    assert client.delete(f"/api/uploads/{up['id']}", headers=BOB).status_code == 403
    assert client.delete(f"/api/uploads/{up['id']}", headers=ALICE).json() == {"ok": True}
    assert client.get("/api/media/info", params={"path": up["path"]}).status_code == 404


def test_upload_validation_and_size_limit(monkeypatch):
    # Empty body -> 400
    r = client.post("/api/uploads", params={"filename": "empty.mp4"}, content=b"", headers=ALICE)
    assert r.status_code == 400

    # Unsupported extension -> 400
    r = client.post(
        "/api/uploads",
        params={"filename": "notes.txt"},
        content=b"hello world",
        headers={**ALICE, "content-type": "text/plain"},
    )
    assert r.status_code == 400

    # Corrupt bytes (probe raises FFmpegError) -> 422 and no stray temp file
    def _fail_probe(_p):
        raise media.FFmpegError("invalid data")

    monkeypatch.setattr(media, "probe", _fail_probe)
    r = client.post(
        "/api/uploads",
        params={"filename": "broken.mp4"},
        content=b"not a real mp4 file at all",
        headers={**ALICE, "content-type": "video/mp4"},
    )
    assert r.status_code == 422
    assert not list(config.uploads_dir.glob(".tmp-*"))

    # Single-frame static GIF (duration == 0) -> 422
    monkeypatch.setattr(media, "probe", lambda p: _fake_info(p, codec="gif", duration=0.0, has_audio=False))
    r = client.post(
        "/api/uploads",
        params={"filename": "still.gif"},
        content=b"GIF89a...",
        headers={**ALICE, "content-type": "image/gif"},
    )
    assert r.status_code == 422
    assert not list(config.uploads_dir.glob(".tmp-*"))

    # Exceeding configured size cap -> 413
    monkeypatch.setattr(uploads, "config", replace(config, max_upload_mb=1))
    r = client.post(
        "/api/uploads",
        params={"filename": "too_big.mp4"},
        content=b"\x00" * (1024 * 1024 + 64),
        headers={**ALICE, "content-type": "video/mp4"},
    )
    assert r.status_code == 413
    assert not list(config.uploads_dir.glob(".tmp-*"))


def test_gif_timing_pillow_fallback(tmp_path):
    anim = tmp_path / "anim.gif"
    anim.write_bytes(_make_animated_gif(80, 60, n_frames=10, duration_ms=100))
    dur, fps = media._gif_timing(anim)
    assert 0.9 <= dur <= 1.1
    assert 9.0 <= fps <= 11.0

    still = tmp_path / "still.gif"
    Image.new("RGB", (64, 64), (10, 20, 30)).save(still, format="GIF")
    assert media._gif_timing(still) == (0.0, 0.0)


def test_upload_path_traversal_refused():
    for bad in (
        "_uploads/../exports/anything.gif",
        "_uploads/../../etc/passwd",
        "_uploads/sub/0123456789ab.mp4",
        "_uploads/not-hex.mp4",
        "_uploads",
    ):
        assert client.get("/api/media/info", params={"path": bad}).status_code == 400
    assert client.get("/api/media/info", params={"path": "_uploads/0123456789ab.mp4"}).status_code == 404


# --------------------------------------------------------------------------- ffmpeg integration tests


@needs_ffmpeg
def test_upload_mp4_full_pipeline_and_cleanup():
    raw = _make_mp4(2.0)
    res = client.post(
        "/api/uploads",
        params={"filename": "My Vacation Clip.mp4"},
        content=raw,
        headers={**ALICE, "content-type": "video/mp4"},
    )
    assert res.status_code == 200, res.text
    up = res.json()
    assert up["has_audio"] is True
    assert up["duration"] >= 1.5

    assert client.get("/api/media/frame", params={"path": up["path"], "t": 0.5, "w": 160}).status_code == 200
    assert client.get("/api/media/tile", params={"path": up["path"], "k": 0}).status_code == 200
    assert client.get("/api/media/proxy", params={"path": up["path"], "start": 0, "dur": 2}).status_code == 200

    # Export works and uses the original friendly filename
    exp_job = client.post(
        "/api/exports",
        json={"path": up["path"], "start": 0.0, "end": 1.0, "format": "mp4", "width": 160},
        headers=ALICE,
    ).json()
    done = _wait_export(exp_job["id"])
    assert done["status"] == "done", done
    assert done["result"]["name"].startswith("My Vacation Clip @")
    assert done["result"]["source"] == up["path"]
    client.delete(f"/api/exports/{done['result']['id']}", headers=ALICE)
    client.delete(f"/api/uploads/{up['id']}", headers=ALICE)


@needs_ffmpeg
def test_upload_animated_gif_with_odd_dimensions_and_export():
    raw = _make_animated_gif(121, 91, n_frames=20, duration_ms=100)
    res = client.post(
        "/api/uploads",
        params={"filename": "party_loop.gif"},
        content=raw,
        headers={**ALICE, "content-type": "image/gif"},
    )
    assert res.status_code == 200, res.text
    up = res.json()
    assert up["codec"] == "gif"
    assert up["has_audio"] is False
    assert 1.5 <= up["duration"] <= 2.5
    assert 5 <= up["fps"] <= 20

    # Tile, frame, and H.264 proxy all succeed on odd-dimension delta-encoded GIF
    tile = client.get("/api/media/tile", params={"path": up["path"], "k": 0})
    assert tile.status_code == 200 and tile.headers["content-type"] == "image/jpeg"
    frame = client.get("/api/media/frame", params={"path": up["path"], "t": 1.0, "w": 240})
    assert frame.status_code == 200 and frame.headers["content-type"] == "image/jpeg"
    proxy = client.get("/api/media/proxy", params={"path": up["path"], "start": 0, "dur": 2})
    assert proxy.status_code == 200 and proxy.headers["content-type"] == "video/mp4"

    # Export GIF -> GIF with caption and GIF -> MP4 (no audio)
    for fmt in ("gif", "mp4"):
        job = client.post(
            "/api/exports",
            json={
                "path": up["path"],
                "start": 0.0,
                "end": 1.0,
                "format": fmt,
                "width": 160,
                "fps": 10,
                "captions": [{"id": "c1", "text": "HELLO", "x": 0.5, "y": 0.85, "size": 0.12}],
            },
            headers=ALICE,
        ).json()
        done = _wait_export(job["id"])
        assert done["status"] == "done", done
        assert done["result"]["size"] > 0
        client.delete(f"/api/exports/{done['result']['id']}", headers=ALICE)

    client.delete(f"/api/uploads/{up['id']}", headers=ALICE)
