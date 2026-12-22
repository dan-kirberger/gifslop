import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  isActive,
  urls,
  type Caption,
  type ExportSettings,
  type Keyframe,
  type Layer,
  type MediaInfo,
  type Region,
  type StickerKind,
} from "./api";
import {
  drawLayers,
  drawSelection,
  findSnapTarget,
  hitLayer,
  hitRegion,
  keyAt,
  snapTransform,
  stickerAnchor,
  transformAt,
  type LayerGeom,
  type SnapTarget,
} from "./layers";
import { drawCaptions, loadCaptionFont, type CaptionBox } from "./captions";

export const CHUNK = 30; // seconds per preview proxy chunk; shot detection uses the same chunks

export type PlayMode = "stopped" | "free" | "loop";

const ASPECTS: Record<string, number> = { "1:1": 1, "9:16": 9 / 16, "16:9": 16 / 9, "4:3": 4 / 3 };

export function chunkStart(t: number) {
  return Math.floor(t / CHUNK) * CHUNK;
}

/** Crop rectangle (fractions of the source frame) for the chosen output aspect. */
export function cropRect(dar: number, s: Pick<ExportSettings, "aspect" | "crop_pos">) {
  const a = s.aspect === "source" ? dar : ASPECTS[s.aspect];
  if (Math.abs(a - dar) < 0.01) return { x: 0, y: 0, w: 1, h: 1, aspect: dar };
  if (a < dar) {
    const w = a / dar;
    return { x: s.crop_pos * (1 - w), y: 0, w, h: 1, aspect: a };
  }
  const h = dar / a;
  return { x: 0, y: s.crop_pos * (1 - h), w: 1, h, aspect: a };
}

type Props = {
  info: MediaInfo;
  t: number;
  mode: PlayMode;
  inT: number | null;
  outT: number | null;
  captions: Caption[];
  settings: ExportSettings;
  selectedCaption: string | null;
  /** bumped by the editor when the user seeks during playback */
  seekNonce: number;
  onTime: (t: number) => void;
  onStop: () => void;
  onChunkReady: (start: number, dur: number) => void;
  onSelectCaption: (id: string | null) => void;
  onMoveCaption: (id: string, x: number, y: number) => void;
  layers: Layer[];
  /** set a layer's transform at the playhead (the editor decides keyframe vs static) */
  onLayerChange: (id: string, patch: Partial<Keyframe>) => void;
  /** "pick what to follow" mode: drag a box (or click) on the picture */
  aim?: Aim | null;
  /** what the selected sticker is following right now (source fractions x0,y0,x1,y1) */
  trackBox?: number[] | null;
  /** detected faces & people on the current frame (when a face/body sticker is selected & paused) */
  regions?: { faces: Region[]; people: Region[] } | null;
  /** snapping context for the selected sticker */
  snapInfo?: { layerId: string; kind: StickerKind; faceBox?: number[] | null; imgAspect: number; flipped: boolean } | null;
  /** called when a face/body sticker snaps onto a detected region */
  onSnapLayer?: (id: string, target: SnapTarget, patch: Pick<Keyframe, "x" | "y" | "scale">) => void;
  /** floating offer bar shown over the bottom of the frame (e.g. one-click Follow after snap) */
  snapBar?: ReactNode;
};

export type AimTarget = { box?: number[]; point?: number[] };
export type Aim = { label: string; onPick: (t: AimTarget) => void; onCancel: () => void; onUseSticker?: () => void };

export default function Viewer(props: Props) {
  const { info, t, mode, inT, outT, captions, settings, selectedCaption } = props;
  const path = info.path;
  const lay = info.thumbs;
  const boxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxesRef = useRef<CaptionBox[]>([]);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [fontLoaded, setFontLoaded] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    loadCaptionFont().then(() => setFontLoaded(true));
  }, []);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---- exact still frame (debounced, swapped in only once loaded)
  const frameW = size.w * devicePixelRatio > 1000 ? 1280 : 960;
  useEffect(() => {
    if (mode !== "stopped") return;
    const tf = Math.round(t * info.fps) / info.fps;
    const url = urls.frame(path, tf, frameW);
    let cancelled = false;
    const id = setTimeout(() => {
      const img = new Image();
      img.onload = () => !cancelled && setFrameUrl(url);
      img.src = url;
    }, 90);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [t, mode, path, info.fps, frameW]);

  // ---- video playback
  const [chunk, setChunk] = useState<{ start: number; dur: number; loop: boolean } | null>(null);

  useEffect(() => {
    if (mode === "stopped") {
      // Actually pause (hiding the element alone leaves the audio running). Keep the chunk
      // loaded so resuming nearby is instant.
      videoRef.current?.pause();
      return;
    }
    const tt = propsRef.current.t;
    if (mode === "loop" && inT != null && outT != null) {
      setChunk({ start: inT, dur: outT - inT, loop: true });
    } else {
      const s = chunkStart(tt);
      setChunk({ start: s, dur: Math.min(CHUNK, info.duration - s), loop: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, mode === "loop" ? `${inT}-${outT}` : "", props.seekNonce]);

  const src = chunk ? urls.proxy(path, chunk.start, chunk.dur) : null;

  useEffect(() => {
    setVideoReady(false);
    const v = videoRef.current;
    if (!v || !chunk || !src) return;
    let raf = 0;
    const tick = () => {
      if (!v.paused) propsRef.current.onTime(chunk.start + v.currentTime);
      raf = requestAnimationFrame(tick);
    };
    const onMeta = () => {
      if (propsRef.current.mode === "stopped") return;
      const want = propsRef.current.t - chunk.start;
      v.currentTime = chunk.loop || want < 0 || want >= chunk.dur ? 0 : want;
      v.play().catch(() => undefined);
    };
    const onPlaying = () => {
      setVideoReady(true);
      propsRef.current.onChunkReady(chunk.start, chunk.dur);
      if (!chunk.loop) {
        // warm the server cache for the next chunk
        const next = chunk.start + CHUNK;
        if (next < info.duration) fetch(urls.proxy(path, next, Math.min(CHUNK, info.duration - next))).catch(() => undefined);
      }
    };
    const onEnded = () => {
      if (chunk.loop || propsRef.current.mode === "stopped") return;
      const next = chunk.start + CHUNK;
      if (next < info.duration - 0.05) {
        propsRef.current.onTime(next);
        setChunk({ start: next, dur: Math.min(CHUNK, info.duration - next), loop: false });
      } else propsRef.current.onStop();
    };
    v.addEventListener("loadedmetadata", onMeta);
    v.addEventListener("playing", onPlaying);
    v.addEventListener("ended", onEnded);
    raf = requestAnimationFrame(tick);
    // Same source already loaded (seek within the current chunk): just jump.
    if (v.readyState >= 1 && v.currentSrc.endsWith(src)) {
      onMeta();
      setVideoReady(true);
    }
    return () => {
      cancelAnimationFrame(raf);
      v.removeEventListener("loadedmetadata", onMeta);
      v.removeEventListener("playing", onPlaying);
      v.removeEventListener("ended", onEnded);
    };
  }, [src, chunk, info.duration, path]);

  // ---- captions overlay (only the ones whose time window covers the playhead)
  const visibleKey = captions.filter((c) => isActive(c, t)).map((c) => c.id).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const visible = useMemo(() => captions.filter((c) => isActive(c, t)), [captions, visibleKey]);
  const crop = cropRect(info.dar, settings);
  const cropPx = { x: crop.x * size.w, y: crop.y * size.h, w: crop.w * size.w, h: crop.h * size.h };

  const geomsRef = useRef<LayerGeom[]>([]);
  const [imgTick, setImgTick] = useState(0);
  const [hoverSnap, setHoverSnap] = useState<SnapTarget | null>(null);
  const activeKey = props.layers.filter((l) => isActive(l, t)).map((l) => l.id).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const layers = useMemo(() => props.layers.filter((l) => isActive(l, t)), [props.layers, activeKey]);
  const layerT = layers.some((l) => (l.animate && l.keyframes.length > 1) || l.tracks?.length || l.flips?.length) ? t : 0;
  const selLayer = layers.find((l) => l.id === selectedCaption);
  const selKeyed = !!selLayer && selLayer.animate && !!keyAt(selLayer, t, info.fps);

  useEffect(() => {
    setHoverSnap(null);
  }, [props.regions, props.snapInfo?.layerId, props.snapInfo?.kind, mode]);

  const hoverKey = hoverSnap ? `${hoverSnap.kind}:${hoverSnap.box.join(",")}` : "";
  const regionsKey = props.regions
    ? `${props.regions.faces.map((r) => r.box.join(",")).join("|")};${props.regions.people.map((r) => r.box.join(",")).join("|")}`
    : "";

  useEffect(() => {
    const c = canvasRef.current;
    if (!c || !cropPx.w) return;
    const dpr = devicePixelRatio || 1;
    c.width = Math.round(cropPx.w * dpr);
    c.height = Math.round(cropPx.h * dpr);
    const ctx = c.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cropPx.w, cropPx.h);
    geomsRef.current = drawLayers(ctx, layers, propsRef.current.t, cropPx.w, cropPx.h, crop, () => setImgTick((n) => n + 1));
    boxesRef.current = drawCaptions(ctx, visible, cropPx.w, cropPx.h, selectedCaption);
    const regs = propsRef.current.regions;
    const si = propsRef.current.snapInfo;
    if (regs && si && (si.kind === "face" || si.kind === "body") && !propsRef.current.aim) {
      drawRegions(ctx, regs, si.kind, hoverSnap, crop, cropPx.w, cropPx.h);
    }
    const tb = propsRef.current.trackBox;
    if (tb) drawTrackBox(ctx, tb, crop, cropPx.w, cropPx.h);
    const g = geomsRef.current.find((x) => x.id === selectedCaption);
    if (g) drawSelection(ctx, g, selKeyed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, layers, layerT, cropPx.w, cropPx.h, crop.x, crop.y, selectedCaption, selKeyed, fontLoaded, imgTick, props.trackBox?.join(","), regionsKey, props.snapInfo?.kind, hoverKey, !!props.aim]);

  // ---- aim mode: drag a box around the thing to follow
  const aim = props.aim;
  const [aimRect, setAimRect] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const aiming = !!aim;
  useEffect(() => setAimRect(null), [aiming]); // Esc is handled by the editor's keys
  const aimPos = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = boxRef.current!.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const aimDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const p = aimPos(e);
    setAimRect({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const aimMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!aimRect) return;
    const p = aimPos(e);
    setAimRect({ ...aimRect, x1: p.x, y1: p.y });
  };
  const aimUp = () => {
    if (!aimRect || !aim) return;
    const r = boxRef.current!.getBoundingClientRect();
    const box = [Math.min(aimRect.x0, aimRect.x1), Math.min(aimRect.y0, aimRect.y1), Math.max(aimRect.x0, aimRect.x1), Math.max(aimRect.y0, aimRect.y1)];
    setAimRect(null);
    // a click (or tiny wiggle) means "the thing under this point"
    if ((box[2] - box[0]) * r.width < 8 && (box[3] - box[1]) * r.height < 8) aim.onPick({ point: [aimRect.x1, aimRect.y1] });
    else aim.onPick({ box });
  };

  type Drag =
    | { kind: "caption"; id: string; dx: number; dy: number }
    | { kind: "move" | "scale" | "rotate"; id: string; px: number; py: number; kf: Keyframe; g: LayerGeom; snapTarget?: SnapTarget | null };
  const drag = useRef<Drag | null>(null);
  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    const py = e.clientY - r.top;
    const startLayerDrag = (g: LayerGeom, kind: "move" | "scale" | "rotate") => {
      const layer = layers.find((l) => l.id === g.id)!;
      props.onSelectCaption(g.id);
      drag.current = { kind, id: g.id, px, py, kf: transformAt(layer, t, crop), g };
      e.currentTarget.setPointerCapture(e.pointerId);
    };
    // 1) handles of the selected sticker win
    const sel = geomsRef.current.find((g) => g.id === selectedCaption);
    const h = sel && hitLayer(sel, px, py);
    if (sel && (h === "scale" || h === "rotate")) return startLayerDrag(sel, h);
    // 2) captions sit on top
    const hit = [...boxesRef.current].reverse().find((b) => px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h);
    if (hit) {
      props.onSelectCaption(hit.id);
      const cap = captions.find((c) => c.id === hit.id)!;
      drag.current = { kind: "caption", id: hit.id, dx: px - cap.x * r.width, dy: py - cap.y * r.height };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    // 3) stickers, topmost first
    const g = [...geomsRef.current].reverse().find((x) => hitLayer(x, px, py));
    if (g) return startLayerDrag(g, "move");
    // 4) clicking a detected region outline snaps the selected face/body sticker straight onto it
    const si = props.snapInfo;
    if (si && si.kind !== "free" && props.regions && props.onSnapLayer && selLayer && selLayer.id === si.layerId) {
      const reg = hitRegion(px, py, r.width, r.height, si.kind, props.regions, crop);
      if (reg) {
        const cur = transformAt(selLayer, t, crop);
        const patch = snapTransform(reg, crop, si.imgAspect, { faceBox: si.faceBox, flipped: si.flipped, rotation: cur.rotation });
        props.onSnapLayer(si.layerId, reg, patch);
        setHoverSnap(null);
        return;
      }
    }
    props.onSelectCaption(null);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    const py = e.clientY - r.top;
    if (!d) {
      // cursor hints + hover highlight on clickable snap regions
      const sel = geomsRef.current.find((g) => g.id === selectedCaption);
      const h = sel && hitLayer(sel, px, py);
      const over = h || geomsRef.current.some((g) => hitLayer(g, px, py)) || boxesRef.current.some((b) => px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h);
      const si = props.snapInfo;
      const reg = !over && si && si.kind !== "free" && props.regions ? hitRegion(px, py, r.width, r.height, si.kind, props.regions, crop) : null;
      setHoverSnap((prev) => (prev?.box === reg?.box && prev?.kind === reg?.kind ? prev : reg));
      e.currentTarget.style.cursor = h === "rotate" ? "grab" : h === "scale" ? "nwse-resize" : over ? "move" : reg ? "pointer" : "default";
      return;
    }
    if (d.kind === "caption") {
      const x = Math.min(1, Math.max(0, (px - d.dx) / r.width));
      const y = Math.min(1, Math.max(0, (py - d.dy) / r.height));
      props.onMoveCaption(d.id, x, y);
    } else if (d.kind === "move") {
      const nx = d.kf.x + (px - d.px) / r.width;
      const ny = d.kf.y + (py - d.py) / r.height;
      props.onLayerChange(d.id, { x: nx, y: ny });
      const si = props.snapInfo;
      if (si && si.layerId === d.id && si.kind !== "free" && props.regions && !e.altKey) {
        const anchor = stickerAnchor({ ...d.kf, x: nx, y: ny }, si.imgAspect, crop, si.kind, si.faceBox, si.flipped);
        const target = findSnapTarget(anchor, si.kind, props.regions, crop);
        d.snapTarget = target;
        setHoverSnap((prev) => (prev?.box === target?.box && prev?.kind === target?.kind ? prev : target));
      } else {
        d.snapTarget = null;
        setHoverSnap(null);
      }
    } else if (d.kind === "scale") {
      const d0 = Math.hypot(d.px - d.g.cx, d.py - d.g.cy) || 1;
      const d1 = Math.hypot(px - d.g.cx, py - d.g.cy);
      props.onLayerChange(d.id, { scale: Math.min(3, Math.max(0.03, (d.kf.scale * d1) / d0)) });
    } else {
      const a0 = Math.atan2(d.py - d.g.cy, d.px - d.g.cx);
      const a1 = Math.atan2(py - d.g.cy, px - d.g.cx);
      let rot = d.kf.rotation + ((a1 - a0) * 180) / Math.PI;
      if (e.shiftKey) rot = Math.round(rot / 15) * 15;
      props.onLayerChange(d.id, { rotation: ((rot + 540) % 360) - 180 });
    }
  };
  const finishDrag = (commit: boolean) => {
    const d = drag.current;
    drag.current = null;
    setHoverSnap(null);
    if (commit && d?.kind === "move" && d.snapTarget && props.snapInfo?.layerId === d.id && props.onSnapLayer) {
      const si = props.snapInfo;
      const patch = snapTransform(d.snapTarget, crop, si.imgAspect, {
        faceBox: si.faceBox,
        flipped: si.flipped,
        rotation: d.kf.rotation,
      });
      props.onSnapLayer(d.id, d.snapTarget, patch);
    }
  };

  // ---- thumbnail placeholder for instant scrubbing feedback
  const i = Math.min(lay.count - 1, Math.max(0, Math.floor(t / lay.interval)));
  const k = Math.floor(i / lay.perTile);
  const j = i % lay.perTile;
  const thumbStyle: React.CSSProperties = {
    backgroundImage: `url(${urls.tile(path, k)})`,
    backgroundSize: `${lay.cols * 100}% ${lay.rows * 100}%`,
    backgroundPosition: `${((j % lay.cols) / (lay.cols - 1)) * 100}% ${(Math.floor(j / lay.cols) / (lay.rows - 1)) * 100}%`,
  };

  const showVideo = mode !== "stopped";
  return (
    <div className="viewer-wrap">
      <div ref={boxRef} className="viewer" style={{ aspectRatio: String(info.dar), width: `min(100%, calc(var(--viewer-h) * ${info.dar}))` }}>
        <div className="layer thumb" style={thumbStyle} />
        {frameUrl && !showVideo && <img className="layer" src={frameUrl} alt="" draggable={false} />}
        <video
          ref={videoRef}
          className="layer"
          style={{ visibility: showVideo && videoReady ? "visible" : "hidden" }}
          src={src ?? undefined}
          loop={chunk?.loop}
          playsInline
          preload="auto"
        />
        {showVideo && !videoReady && (
          <div className="layer loading">
            <span className="spinner" /> Preparing preview…
          </div>
        )}
        <div
          className="crop"
          style={{ left: cropPx.x, top: cropPx.y, width: cropPx.w, height: cropPx.h }}
          data-dim={crop.w < 1 || crop.h < 1 ? "1" : undefined}
        >
          <canvas
            ref={canvasRef}
            style={{ width: "100%", height: "100%", opacity: aim ? 0.3 : 1 }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={() => finishDrag(true)}
            onPointerCancel={() => finishDrag(false)}
            onPointerLeave={() => !drag.current && setHoverSnap(null)}
          />
        </div>
        {!aim && props.snapBar}
        {aim && (
          <div className="aim" onPointerDown={aimDown} onPointerMove={aimMove} onPointerUp={aimUp} onPointerCancel={() => setAimRect(null)}>
            {aimRect && (
              <div
                className="aim-rect"
                style={{
                  left: `${Math.min(aimRect.x0, aimRect.x1) * 100}%`,
                  top: `${Math.min(aimRect.y0, aimRect.y1) * 100}%`,
                  width: `${Math.abs(aimRect.x1 - aimRect.x0) * 100}%`,
                  height: `${Math.abs(aimRect.y1 - aimRect.y0) * 100}%`,
                }}
              />
            )}
            <div className="aim-bar" style={{ opacity: aimRect ? 0 : 1 }}>
              <span>
                🎯 <b>{aim.label}</b>
              </span>
              {aim.onUseSticker && (
                <button className="small" onPointerDown={(e) => e.stopPropagation()} onClick={aim.onUseSticker} title="Follow whatever the sticker is covering right now">
                  use what the sticker covers
                </button>
              )}
              <button className="small" onPointerDown={(e) => e.stopPropagation()} onClick={aim.onCancel}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Outlines of detected faces (cyan) and people (emerald) for snapping face/body stickers. */
function drawRegions(
  ctx: CanvasRenderingContext2D,
  regions: { faces: Region[]; people: Region[] },
  activeKind: "face" | "body",
  hovered: SnapTarget | null,
  crop: { x: number; y: number; w: number; h: number },
  W: number,
  H: number,
) {
  const drawGroup = (list: Region[], kind: "face" | "body", color: string, rgb: string) => {
    const primary = kind === activeKind;
    for (const r of list) {
      const [u0, v0, u1, v1] = r.box;
      const x0 = ((u0 - crop.x) / crop.w) * W;
      const y0 = ((v0 - crop.y) / crop.h) * H;
      const w = ((u1 - u0) / crop.w) * W;
      const h = ((v1 - v0) / crop.h) * H;
      if (x0 + w < 0 || x0 > W || y0 + h < 0 || y0 > H) continue;
      const isHot = !!hovered && hovered.kind === kind && hovered.box.every((v, i) => v === r.box[i]);
      ctx.save();
      if (isHot) {
        ctx.fillStyle = `rgba(${rgb}, 0.2)`;
        ctx.fillRect(x0, y0, w, h);
      }
      ctx.lineWidth = isHot ? 2.5 : primary ? 1.75 : 1.25;
      ctx.setLineDash(isHot ? [] : [6, 4]);
      ctx.strokeStyle = `rgba(0,0,0,${isHot ? 0.75 : primary ? 0.55 : 0.3})`;
      ctx.strokeRect(x0 + 1, y0 + 1, w, h);
      ctx.strokeStyle = isHot ? color : `rgba(${rgb}, ${primary ? 0.9 : 0.42})`;
      ctx.strokeRect(x0, y0, w, h);
      ctx.setLineDash([]);
      if (isHot || primary) {
        ctx.font = "600 11px system-ui, sans-serif";
        const label = isHot ? `snap ${kind}` : kind === "face" ? "face" : "person";
        const tw = ctx.measureText(label).width + 8;
        const ly = y0 > 17 ? y0 - 17 : y0 + 2;
        ctx.fillStyle = isHot ? color : `rgba(${rgb}, 0.85)`;
        ctx.fillRect(x0, ly, tw, 15);
        ctx.fillStyle = "#0b1116";
        ctx.fillText(label, x0 + 4, ly + 11);
      }
      ctx.restore();
    }
  };
  // Draw people first so face boxes nested inside people remain cleanly legible on top.
  drawGroup(regions.people, "body", "#4ade80", "74, 222, 128");
  drawGroup(regions.faces, "face", "#38bdf8", "56, 189, 248");
}

/** Dashed outline around the followed object, so it's obvious what a sticker is riding on. */
function drawTrackBox(ctx: CanvasRenderingContext2D, b: number[], crop: { x: number; y: number; w: number; h: number }, W: number, H: number) {
  const x0 = ((b[0] - crop.x) / crop.w) * W;
  const y0 = ((b[1] - crop.y) / crop.h) * H;
  const x1 = ((b[2] - crop.x) / crop.w) * W;
  const y1 = ((b[3] - crop.y) / crop.h) * H;
  ctx.save();
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = "rgba(0,0,0,0.6)";
  ctx.strokeRect(x0 + 1, y0 + 1, x1 - x0, y1 - y0);
  ctx.strokeStyle = "#ffd34d";
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  ctx.setLineDash([]);
  ctx.font = "600 11px system-ui, sans-serif";
  const label = "following this";
  const tw = ctx.measureText(label).width + 8;
  const ly = y0 > 16 ? y0 - 16 : y1;
  ctx.fillStyle = "#ffd34d";
  ctx.fillRect(x0, ly, tw, 15);
  ctx.fillStyle = "#111";
  ctx.fillText(label, x0 + 4, ly + 11);
  ctx.restore();
}
