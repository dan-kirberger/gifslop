// Sticker layers: transform interpolation + canvas drawing. Mirrors server/gifslop/render.py.
import { urls, type Keyframe, type Layer, type Track, type TrackFrame } from "./api";

/** Crop window of the output inside the source frame (fractions), see cropRect() in Viewer. */
export type Crop = { x: number; y: number; w: number; h: number; aspect: number };

/** The sticker's own placement at t (keyframes only, before any tracking). */
export function baseAt(layer: Layer, t: number): Keyframe {
  const kfs = layer.keyframes;
  if (!layer.animate || kfs.length === 1) return kfs[0];
  const s = [...kfs].sort((a, b) => a.t - b.t);
  if (t <= s[0].t) return s[0];
  if (t >= s[s.length - 1].t) return s[s.length - 1];
  for (let i = 0; i < s.length - 1; i++) {
    const a = s[i];
    const b = s[i + 1];
    if (t >= a.t && t <= b.t) {
      const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
      const l = (u: number, v: number) => u + (v - u) * f;
      return { t, x: l(a.x, b.x), y: l(a.y, b.y), scale: l(a.scale, b.scale), rotation: l(a.rotation, b.rotation) };
    }
  }
  return s[s.length - 1];
}

export const SMOOTH_DEFAULT = 0.25;

/** Gaussian smoothing inside each run of found frames (never across a gap). */
function gauss(v: number[], ok: boolean[], sigma: number): number[] {
  if (sigma < 0.3) return v;
  const r = Math.max(1, Math.ceil(3 * sigma));
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-0.5 * ((i - r) / sigma) ** 2));
  const out = v.slice();
  for (let i = 0; i < v.length; ) {
    if (!ok[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < v.length && ok[j]) j++;
    if (j - i > 2)
      for (let x = i; x < j; x++) {
        // only samples inside the run count (no repeated edge values pulling the ends)
        let acc = 0;
        let ws = 0;
        for (let d = Math.max(-r, i - x); d <= Math.min(r, j - 1 - x); d++) {
          acc += k[d + r] * v[x + d];
          ws += k[d + r];
        }
        out[x] = acc / ws;
      }
    i = j;
  }
  return out;
}

const smoothed = new WeakMap<TrackFrame[], { level: number; frames: TrackFrame[] }>();
/** The frames as used for drawing/export: raw tracks get the layer's chosen smoothing. */
export function trackFrames(tr: Track): TrackFrame[] {
  if (!tr.raw) return tr.frames;
  const level = tr.smooth ?? SMOOTH_DEFAULT;
  const hit = smoothed.get(tr.frames);
  if (hit && hit.level === level) return hit.frames;
  const sig = level > 0 ? tr.fps * 0.6 * level ** 1.6 : 0; // in frames: 0.25 ≈ 1.6 frames, 1 ≈ 0.6 s
  const fr = tr.frames;
  const ok = fr.map((f) => f.ok);
  const col = (g: (f: TrackFrame) => number, s: number) => gauss(fr.map(g), ok, s);
  const x = col((f) => f.x, sig);
  const y = col((f) => f.y, sig);
  const sz = col((f) => f.s, sig * 1.5);
  const r = col((f) => f.r, sig * 1.5);
  const b = fr[0]?.b ? [0, 1, 2, 3].map((n) => col((f) => f.b![n], sig)) : null;
  const frames = fr.map((f, i) => ({ ...f, x: x[i], y: y[i], s: sz[i], r: r[i], b: b ? b.map((c) => c[i]) : f.b }));
  smoothed.set(tr.frames, { level, frames });
  return frames;
}

/** Tracked object state at t (linear between samples, held past the ends). */
export function trackAt(tr: Track, t: number): TrackFrame {
  const fr = trackFrames(tr);
  const n = fr.length;
  const f = Math.min(n - 1, Math.max(0, (t - tr.start) * tr.fps));
  const i = Math.floor(f);
  const a = fr[i];
  const b = fr[Math.min(n - 1, i + 1)];
  const k = f - i;
  const l = (u: number, v: number) => u + (v - u) * k;
  return {
    x: l(a.x, b.x),
    y: l(a.y, b.y),
    s: l(a.s, b.s),
    r: l(a.r, b.r),
    ok: k < 0.5 ? a.ok : b.ok,
    b: a.b && b.b ? a.b.map((v, n) => l(v, b.b![n])) : undefined,
  };
}

function refFrame(tr: Track): TrackFrame {
  const fr = trackFrames(tr);
  const i = Math.round((tr.ref_t - tr.start) * tr.fps);
  return fr[Math.min(fr.length - 1, Math.max(0, i))];
}

/** Object motion between the reference frame and t, in output-height units. */
function motion(tr: Track, t: number, crop: Crop) {
  const o = (f: TrackFrame) => ({ X: ((f.x - crop.x) / crop.w) * crop.aspect, Y: (f.y - crop.y) / crop.h });
  const r = refFrame(tr);
  const f = trackAt(tr, t);
  const a = ((f.r - r.r) * Math.PI) / 180;
  return { ref: o(r), now: o(f), k: r.s > 0 ? f.s / r.s : 1, dr: f.r - r.r, cos: Math.cos(a), sin: Math.sin(a), ok: f.ok };
}

/** Re-express an output-frame placement made under crop `a` in crop `b`'s output frame. */
function reproject(k: Keyframe, a: Crop, b: Crop): Keyframe {
  if (a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h) return k;
  const u = a.x + k.x * a.w;
  const v = a.y + k.y * a.h;
  return { ...k, x: (u - b.x) / b.w, y: (v - b.y) / b.h, scale: (k.scale * a.h) / b.h };
}

/** Older saves kept one follow in `layer.track` with the placement in keyframes[0]. */
export function normalizeLayer(l: Layer): Layer {
  if (!l.track) return l;
  const { track, ...rest } = l;
  return { ...rest, tracks: [...(l.tracks ?? []), { ...track, place: track.place ?? l.keyframes[0] }] };
}

/** The stretch [lo, hi) a follow is used for: its frames, narrowed by from/to. */
export const segLo = (tr: Track) => Math.max(tr.start - 0.5 / tr.fps, tr.from ?? -Infinity);
export const segHi = (tr: Track) => Math.min(tr.start + tr.frames.length / tr.fps, tr.to ?? Infinity);

/** The follow covering t (the later one if two touch), or null. */
export function segmentAt(layer: Layer, t: number): Track | null {
  let best: Track | null = null;
  for (const tr of layer.tracks ?? []) if (t >= segLo(tr) && t < segHi(tr) && (!best || segLo(tr) > segLo(best))) best = tr;
  return best;
}

/** Add a follow for [a, b): older follows give up whatever part of that they covered. */
export function insertTrack(tracks: Track[], seg: Track, a: number, b: number): Track[] {
  const out: Track[] = [];
  for (const s of tracks) {
    const lo = segLo(s);
    const hi = segHi(s);
    if (hi <= a + 1e-3 || lo >= b - 1e-3) out.push(s);
    else {
      if (lo < a - 1e-3) out.push({ ...s, to: a });
      if (hi > b + 1e-3) out.push({ ...s, from: b });
    }
  }
  return [...out, { ...seg, from: a, to: b }].sort((x, y) => segLo(x) - segLo(y));
}

/** Start of the lost stretch around t inside a follow (t itself if it isn't lost). */
export function lostFrom(seg: Track, t: number): number {
  let x = t;
  const step = 1 / seg.fps;
  while (x - step >= segLo(seg) && !trackAt(seg, x - step).ok) x -= step;
  return x;
}

/** Placement keys of a follow: the one made at the pick (ref_t) plus any nudges. */
export function placeKeys(seg: Track): Keyframe[] {
  const base = seg.place ? [{ ...seg.place, t: seg.ref_t }] : [];
  return [...base, ...(seg.nudges ?? [])].sort((a, b) => a.t - b.t);
}

/** The placement at t: linear between keys, held past the first/last. */
function placeAt(seg: Track, t: number): Keyframe | null {
  const ks = placeKeys(seg);
  if (!ks.length) return null;
  if (t <= ks[0].t) return ks[0];
  for (let i = 0; i < ks.length - 1; i++) {
    const a = ks[i];
    const b = ks[i + 1];
    if (t <= b.t) {
      const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
      const l = (u: number, v: number) => u + (v - u) * f;
      return { t, x: l(a.x, b.x), y: l(a.y, b.y), scale: l(a.scale, b.scale), rotation: l(a.rotation, b.rotation) };
    }
  }
  return ks[ks.length - 1];
}

/** Put a hand placement at t into a follow: on the pick frame it moves the pick's
 *  placement, anywhere else it adds/updates a nudge there. */
export function withPlacement(seg: Track, t: number, place: Keyframe, fps: number): Track {
  const half = 0.5 / fps;
  if (!seg.place || Math.abs(t - seg.ref_t) < half) return { ...seg, place: { ...place, t: seg.ref_t } };
  const rest = (seg.nudges ?? []).filter((k) => Math.abs(k.t - t) >= half);
  return { ...seg, nudges: [...rest, { ...place, t }].sort((a, b) => a.t - b.t) };
}

/** Where the sticker is drawn at t: its placement, carried along by the tracked object
 *  (P = O_now + R(dθ)·k·(P_ref − O_ref)). */
export function transformAt(layer: Layer, t: number, crop?: Crop): Keyframe {
  const seg = crop ? segmentAt(layer, t) : null;
  if (!seg || !crop) return baseAt(layer, t);
  const b = reproject(placeAt(seg, t) ?? baseAt(layer, t), seg.crop ?? crop, crop);
  const m = motion(seg, t, crop);
  const dx = (b.x * crop.aspect - m.ref.X) * m.k;
  const dy = (b.y - m.ref.Y) * m.k;
  return {
    t,
    x: (m.now.X + dx * m.cos - dy * m.sin) / crop.aspect,
    y: m.now.Y + dx * m.sin + dy * m.cos,
    scale: b.scale * m.k,
    rotation: b.rotation + m.dr,
  };
}

/** Inverse of transformAt: the placement (for the follow `seg`) that makes the sticker
 *  appear as `shown` at t. */
export function untrack(seg: Track, t: number, crop: Crop, shown: Keyframe): Keyframe {
  const m = motion(seg, t, crop);
  const px = (shown.x * crop.aspect - m.now.X) / m.k;
  const py = (shown.y - m.now.Y) / m.k;
  // rotate back by -dθ, then store it in the crop the placement lives in
  const placed = {
    t,
    x: (m.ref.X + px * m.cos + py * m.sin) / crop.aspect,
    y: m.ref.Y - px * m.sin + py * m.cos,
    scale: shown.scale / m.k,
    rotation: shown.rotation - m.dr,
  };
  return reproject(placed, crop, seg.crop ?? crop);
}

/** Facing at t: the base mirror, toggled at every flip moment up to t. */
export function flipAt(layer: Layer, t: number): boolean {
  const n = (layer.flips ?? []).filter((f) => f <= t).length;
  return layer.flip !== (n % 2 === 1);
}

/** Followed stickers show only where a follow has the object in view. */
export function layerVisible(layer: Layer, t: number): boolean {
  if (!layer.tracks?.length) return true;
  const seg = segmentAt(layer, t);
  return !!seg && trackAt(seg, t).ok;
}

/** Stretches of [a, b] where a followed sticker is hidden (lost, or not followed there). */
export function hiddenSpans(layer: Layer, a: number, b: number, fps: number): [number, number][] {
  if (!layer.tracks?.length || b <= a) return [];
  const out: [number, number][] = [];
  const step = 1 / fps;
  let from: number | null = null;
  for (let x = a; x < b + step / 2; x += step) {
    const vis = layerVisible(layer, Math.min(x, b - 1e-4));
    if (!vis && from == null) from = x;
    if (vis && from != null) {
      out.push([from, x]);
      from = null;
    }
  }
  if (from != null) out.push([from, b]);
  return out;
}

const images = new Map<string, HTMLImageElement>();
/** Cached sticker image; calls onLoad once it is ready so the canvas can redraw. */
export function stickerImage(asset: string, onLoad: () => void): HTMLImageElement | null {
  let img = images.get(asset);
  if (!img) {
    img = new Image();
    img.src = urls.asset(asset);
    images.set(asset, img);
  }
  if (img.complete && img.naturalWidth) return img;
  img.addEventListener("load", onLoad, { once: true });
  return null;
}

export type LayerGeom = {
  id: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  rot: number; // radians
};

/** Size of a layer (px) inside a W x H output frame at time t. */
export function layerGeom(layer: Layer, img: HTMLImageElement, t: number, W: number, H: number, crop?: Crop): LayerGeom {
  const kf = transformAt(layer, t, crop);
  const h = kf.scale * H;
  const w = (h * img.naturalWidth) / img.naturalHeight;
  return { id: layer.id, cx: kf.x * W, cy: kf.y * H, w, h, rot: (kf.rotation * Math.PI) / 180 };
}

export function drawLayers(
  ctx: CanvasRenderingContext2D,
  layers: Layer[],
  t: number,
  W: number,
  H: number,
  crop: Crop,
  onLoad: () => void,
): LayerGeom[] {
  const out: LayerGeom[] = [];
  for (const layer of layers) {
    if (!layerVisible(layer, t)) continue;
    const img = stickerImage(layer.asset, onLoad);
    if (!img) continue;
    const g = layerGeom(layer, img, t, W, H, crop);
    ctx.save();
    ctx.globalAlpha = layer.opacity;
    ctx.translate(g.cx, g.cy);
    ctx.rotate(g.rot);
    if (flipAt(layer, t)) ctx.scale(-1, 1);
    ctx.drawImage(img, -g.w / 2, -g.h / 2, g.w, g.h);
    ctx.restore();
    out.push(g);
  }
  return out;
}

export const ROTATE_HANDLE_GAP = 26;
export const HANDLE_R = 7;

/** Selection box + resize corner + rotate knob for the selected layer. */
export function drawSelection(ctx: CanvasRenderingContext2D, g: LayerGeom, keyed: boolean) {
  ctx.save();
  ctx.translate(g.cx, g.cy);
  ctx.rotate(g.rot);
  ctx.strokeStyle = keyed ? "#facc15" : "rgba(255,255,255,0.9)";
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.strokeRect(-g.w / 2, -g.h / 2, g.w, g.h);
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(0, -g.h / 2);
  ctx.lineTo(0, -g.h / 2 - ROTATE_HANDLE_GAP);
  ctx.stroke();
  const knob = (x: number, y: number, round: boolean) => {
    ctx.beginPath();
    if (round) ctx.arc(x, y, HANDLE_R, 0, Math.PI * 2);
    else ctx.rect(x - HANDLE_R, y - HANDLE_R, HANDLE_R * 2, HANDLE_R * 2);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.strokeStyle = "#111";
    ctx.stroke();
  };
  knob(0, -g.h / 2 - ROTATE_HANDLE_GAP, true);
  knob(g.w / 2, g.h / 2, false);
  ctx.restore();
}

/** Point in the layer's own (unrotated, centred) coordinates. */
export function toLocal(g: LayerGeom, px: number, py: number) {
  const dx = px - g.cx;
  const dy = py - g.cy;
  const c = Math.cos(-g.rot);
  const s = Math.sin(-g.rot);
  return { x: dx * c - dy * s, y: dx * s + dy * c };
}

export function hitLayer(g: LayerGeom, px: number, py: number): "rotate" | "scale" | "move" | null {
  const p = toLocal(g, px, py);
  const near = (x: number, y: number) => Math.hypot(p.x - x, p.y - y) <= HANDLE_R + 4;
  if (near(0, -g.h / 2 - ROTATE_HANDLE_GAP)) return "rotate";
  if (near(g.w / 2, g.h / 2)) return "scale";
  if (Math.abs(p.x) <= g.w / 2 && Math.abs(p.y) <= g.h / 2) return "move";
  return null;
}

export function keyAt(layer: Layer, t: number, fps: number): Keyframe | undefined {
  return layer.keyframes.find((k) => Math.abs(k.t - t) < 0.5 / fps);
}
