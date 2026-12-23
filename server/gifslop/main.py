"""HTTP API + static web UI."""

import os
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exception_handlers import http_exception_handler
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import assets, debug, gpu, jobs, library, media, render, uploads, version, who
from . import prompt as prompter
from . import search as finder
from .config import FONT_PATH, config


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    version.note_startup()
    print(f"gifslop {version.VERSION} ({version.COMMIT[:7] or 'local'})", flush=True)
    media.prune_cache(float(os.environ.get("GIFSLOP_CACHE_GB", "20")))
    finder.refresh(force=True)  # index shows/episodes in the background
    yield


app = FastAPI(title="gifslop", lifespan=_lifespan)

IMMUTABLE = {"Cache-Control": "public, max-age=31536000, immutable"}


@app.middleware("http")
async def _log_requests(request: Request, call_next):
    t0 = time.perf_counter()
    response = await call_next(request)
    debug.record(request.method, request.url.path, request.url.query, response.status_code,
                 (time.perf_counter() - t0) * 1000, getattr(request.state, "error_detail", None))
    return response


@app.exception_handler(StarletteHTTPException)
async def _http_error(request: Request, exc: StarletteHTTPException):
    request.state.error_detail = str(exc.detail)
    return await http_exception_handler(request, exc)


@app.post("/api/debug")
async def save_debug(request: Request):
    return debug.save(await request.json())


@app.get("/api/debug/{snap_id}")
def load_debug(snap_id: str):
    return debug.load(snap_id)


def _media(path: str):
    p = library.resolve(path)
    if not p.is_file():
        raise HTTPException(400, "not a file")
    try:
        return p, media.probe(p)
    except media.FFmpegError as e:
        raise HTTPException(422, f"can't read video: {e}")


def _serve(fn, *args, media_type: str):
    try:
        out = fn(*args)
    except media.FFmpegError as e:
        raise HTTPException(500, str(e))
    return FileResponse(out, media_type=media_type, headers=IMMUTABLE)


# ---------------------------------------------------------------- library


@app.get("/api/status")
def status():
    return {
        "mediaRoot": str(config.media_root),
        "mediaRootOk": config.media_root.is_dir(),
        "gifski": bool(config.gifski),
        "vulkan": media.vulkan_available(),
        "tonemap": config.tonemap,
        "gpu": gpu.health(),
        "maxUploadMb": config.max_upload_mb,
        "webBuild": _web_build(),
        "version": version.info(),
    }


def _web_build() -> str:
    """Changes whenever the UI is rebuilt; open pages compare it to offer a reload."""
    try:
        return str(int(WEB_DIST.joinpath("index.html").stat().st_mtime))
    except OSError:
        return ""


@app.get("/api/browse")
def browse(path: str = ""):
    return library.browse(path.strip("/"))


@app.get("/api/search")
def search(q: str, limit: int = 40):
    return finder.search(q, max(1, min(limit, 200)))


class PromptMoment(BaseModel):
    episode: str
    timestamp_ms: int
    quote: str | None = None


class PromptRequest(BaseModel):
    prompt: str
    path: str | None = None
    moment: PromptMoment | None = None


@app.post("/api/prompt")
def create_prompt(req: PromptRequest):
    if not req.prompt.strip():
        raise HTTPException(400, "describe the clip you want")
    try:
        return prompter.plan_prompt(
            req.prompt,
            path=req.path,
            moment=req.moment.model_dump() if req.moment else None,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))


# ---------------------------------------------------------------- media


@app.get("/api/media/info")
def media_info(path: str):
    p, info = _media(path)
    display = uploads.display_name(path, p.name)
    return {
        **info.to_dict(),
        "path": path,
        "name": display,
        **library.parse_name(display),
        "thumbs": media.thumb_layout(info),
    }


@app.get("/api/media/tile")
def media_tile(path: str, k: int = Query(ge=0)):
    p, info = _media(path)
    if k >= media.thumb_layout(info)["tiles"]:
        raise HTTPException(404)
    return _serve(media.tile, p, info, k, media_type="image/jpeg")


@app.get("/api/media/frame")
def media_frame(path: str, t: float, w: int = 960):
    p, info = _media(path)
    return _serve(media.frame, p, info, t, w, media_type="image/jpeg")


@app.get("/api/media/proxy")
def media_proxy(path: str, start: float, dur: float = Query(30, gt=0, le=180)):
    p, info = _media(path)
    return _serve(media.proxy, p, info, start, dur, media_type="video/mp4")


@app.get("/api/media/shots")
def media_shots(path: str, start: float, dur: float = Query(60, gt=0, le=180)):
    p, info = _media(path)
    try:
        return media.shots(p, info, start, dur)
    except media.FFmpegError as e:
        raise HTTPException(500, str(e))


@app.get("/api/media/segments")
def media_segments(path: str, start: float, end: float):
    p, info = _media(path)
    if not 0 <= start < end or end - start > 180:
        raise HTTPException(400, "bad range")
    try:
        return media.segments(p, info, start, min(end, info.duration))
    except media.FFmpegError as e:
        raise HTTPException(500, str(e))


# ---------------------------------------------------------------- exports


@app.post("/api/exports")
def create_export(req: render.ExportRequest, request: Request):
    _media(req.path)  # validate early
    owner = who.identify(request)
    job = jobs.submit(lambda j: render.export(req, j, owner))
    return job.to_dict()


# ---------------------------------------------------------------- people (no login: tailnet identity)


class MeUpdate(BaseModel):
    name: str


@app.get("/api/me")
def me(request: Request, debug: bool = False):
    out = who.identify(request)
    if debug:
        out = {**out, "recent": who.recent()}
    return out


@app.put("/api/me")
def set_me(body: MeUpdate, request: Request):
    me_ = who.identify(request)
    who.set_name(me_["id"], body.name)
    return who.identify(request)


# ---------------------------------------------------------------- GPU worker


class TrackRequest(BaseModel):
    path: str
    start: float
    end: float
    ref_t: float
    box: list[float] | None = None  # x0,y0,x1,y1 as fractions of the source frame
    point: list[float] | None = None  # x,y
    raw: bool = False  # unsmoothed motion (the client applies its own smoothing)


@app.post("/api/track")
def create_track(req: TrackRequest):
    _media(req.path)
    if not (req.box and len(req.box) == 4) and not (req.point and len(req.point) == 2):
        raise HTTPException(400, "need a box or a point")
    if req.end - req.start > 120:
        raise HTTPException(400, "can only follow up to 2 minutes at a time")
    if not req.start <= req.ref_t <= req.end:
        raise HTTPException(400, f"the reference moment {req.ref_t:.3f}s is outside {req.start:.3f}–{req.end:.3f}s")
    job = jobs.submit(lambda j: gpu.track(req.path, req.start, req.end, req.ref_t, req.box, req.point, j, raw=req.raw))
    return job.to_dict()


class TranscribeRequest(BaseModel):
    path: str
    start: float
    end: float
    language: str = ""


@app.post("/api/transcribe")
def create_transcribe(req: TranscribeRequest):
    _media(req.path)
    if not 0 <= req.start < req.end or req.end - req.start > 180:
        raise HTTPException(400, "bad range")
    def run(j: jobs.Job):
        j.stage = "listening on GPU"
        return gpu.transcribe(req.path, req.start, req.end, req.language)

    return jobs.submit(run).to_dict()


@app.post("/api/cutout")
async def cutout(request: Request):
    body = await request.body()
    if not body or len(body) > 25 * 2**20:
        raise HTTPException(400, "send an image under 25 MB")
    try:
        from starlette.concurrency import run_in_threadpool

        png = await run_in_threadpool(gpu.cutout, body)
    except gpu.GPUError as e:
        raise HTTPException(503, str(e))
    return Response(png, media_type="image/png")


@app.get("/api/regions")
async def get_regions(path: str, t: float):
    """Detected face and person regions on frame (path, t), cached per frame."""
    _media(path)
    from starlette.concurrency import run_in_threadpool

    return await run_in_threadpool(gpu.regions, path, t)


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404)
    return job.to_dict()


@app.get("/api/exports")
def exports(request: Request):
    return render.list_exports(who.identify(request)["id"])


def _export_for(export_id: str, request: Request) -> tuple[dict, dict]:
    meta = render.load_export(export_id)
    me_ = who.identify(request)
    if not meta or not render.can_see(meta, me_["id"]):
        raise HTTPException(404, "no such export")
    return meta, me_


@app.get("/api/exports/{export_id}")
def export_detail(export_id: str, request: Request):
    meta, me_ = _export_for(export_id, request)
    light = {k: v for k, v in meta.items() if k not in ("request", "clip")}
    return {**light, "mine": (meta.get("owner") or {}).get("id") == me_["id"], "clip": render.clip_of(meta)}


class ExportUpdate(BaseModel):
    private: bool | None = None
    name: str | None = None


@app.patch("/api/exports/{export_id}")
def update_export(export_id: str, body: ExportUpdate, request: Request):
    meta, me_ = _export_for(export_id, request)
    owner = (meta.get("owner") or {}).get("id")
    if owner is not None and owner != me_["id"]:
        raise HTTPException(403, "only the person who made it can change it")
    if body.private is not None:
        meta["private"] = body.private
        if owner is None:  # claiming an old, unowned export by making it private
            meta["owner"] = {"id": me_["id"], "name": me_["name"]}
    if body.name:
        meta["name"] = body.name.strip()[:120]
    render.save_export_meta(meta)
    return {"ok": True}


@app.get("/api/exports/{export_id}/file")
def export_file(export_id: str, request: Request, download: bool = False):
    meta, _ = _export_for(export_id, request)
    f = config.exports_dir / meta["file"]
    safe = "".join(ch if ch.isalnum() or ch in " -_@." else "_" for ch in meta["name"]).strip()
    return FileResponse(
        f,
        media_type="image/gif" if meta["format"] == "gif" else "video/mp4",
        filename=f"{safe}.{meta['format']}" if download else None,
        content_disposition_type="attachment" if download else "inline",
    )


@app.delete("/api/exports/{export_id}")
def remove_export(export_id: str, request: Request):
    meta, me_ = _export_for(export_id, request)
    owner = (meta.get("owner") or {}).get("id")
    if owner is not None and owner != me_["id"]:
        raise HTTPException(403, "only the person who made it can delete it")
    render.delete_export(export_id)
    return {"ok": True}


# ---------------------------------------------------------------- uploaded clips


@app.get("/api/uploads")
def list_uploads(request: Request):
    return uploads.list_uploads(who.identify(request)["id"])


@app.post("/api/uploads")
async def create_upload(request: Request, filename: str = ""):
    """Stream raw video/GIF bytes in the body; returns the saved upload record with `path`."""
    owner = who.identify(request)
    return await uploads.save_request(request, filename, owner)


@app.delete("/api/uploads/{upload_id}")
def remove_upload(upload_id: str, request: Request):
    meta = uploads.load_upload(upload_id)
    if not meta:
        raise HTTPException(404, "upload not found")
    me_ = who.identify(request)
    owner = (meta.get("owner") or {}).get("id")
    if owner is not None and owner != me_["id"]:
        raise HTTPException(403, "only the person who uploaded it can delete it")
    uploads.delete_upload(upload_id)
    return {"ok": True}


# ---------------------------------------------------------------- sticker library


@app.get("/api/assets")
def list_assets():
    return assets.list_assets()


@app.post("/api/assets")
async def upload_asset(request: Request, name: str = "sticker", group: str = "", variant: str = "", kind: str = ""):
    """Body: the image bytes (PNG with transparency from the browser's cut-out tool).
    `group`: id of an existing sticker this is another variation of."""
    return assets.save(await request.body(), name, group, variant, kind=kind)


@app.put("/api/assets/{asset_id}/source/{kind}")
async def put_asset_source(asset_id: str, kind: str, request: Request):
    """Keep the original photo / its cutout so more variations can be made later."""
    assets.save_source(asset_id, kind, await request.body())
    return {"ok": True}


@app.get("/api/assets/{asset_id}/source/{kind}")
def get_asset_source(asset_id: str, kind: str):
    return FileResponse(assets.source_path(asset_id, kind), media_type="image/png")


@app.get("/api/assets/{asset_id}.png")
def asset_image(asset_id: str):
    return FileResponse(assets.image_path(asset_id), media_type="image/png", headers=IMMUTABLE)


@app.patch("/api/assets/{asset_id}")
async def update_asset(asset_id: str, request: Request, name: str | None = None, kind: str | None = None):
    body = {}
    if (request.headers.get("content-type") or "").startswith("application/json"):
        raw = await request.body()
        if raw:
            try:
                parsed = await request.json()
                if isinstance(parsed, dict):
                    body = parsed
            except ValueError:
                raise HTTPException(400, "invalid JSON")
    if name is None and "name" in body:
        name = body["name"]
    if kind is None and "kind" in body:
        kind = body["kind"]
    face_box = body.get("face_box") if "face_box" in body else None
    clear_fb = "face_box" in body and body["face_box"] is None
    return assets.update(asset_id, name=name, kind=kind, face_box=face_box, clear_face_box=clear_fb)


@app.delete("/api/assets/{asset_id}")
def delete_asset(asset_id: str, group: bool = False):
    assets.delete(asset_id, whole_group=group)
    return {"ok": True}


@app.get("/api/fonts/anton.ttf")
def font():
    return FileResponse(FONT_PATH, media_type="font/ttf", headers=IMMUTABLE)


# ---------------------------------------------------------------- web UI

WEB_DIST = Path(os.environ.get("GIFSLOP_WEB_DIST", Path(__file__).resolve().parents[2] / "web" / "dist"))

if WEB_DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=WEB_DIST / "assets"), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str):
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(404, "no such API endpoint")  # not the app page
        f = (WEB_DIST / full_path).resolve()
        if full_path and f.is_file() and WEB_DIST.resolve() in f.parents:
            return FileResponse(f, headers={"Cache-Control": "no-cache"})
        # always revalidate the page itself, so a refresh picks up a new build
        return FileResponse(WEB_DIST / "index.html", headers={"Cache-Control": "no-cache"})
