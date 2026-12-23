import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  episodeLabel,
  fmtBytes,
  fmtTime,
  gpuStatus,
  isActive,
  store,
  logDebug,
  urls,
  waitJob,
  type AdjustTarget,
  type Asset,
  type GpuStatus,
  type Caption,
  type ClipState,
  type ExportSettings,
  type Job,
  type Keyframe,
  type Layer,
  type MediaInfo,
  type RegionsResponse,
  type StickerKind,
} from "./api";
import {
  SMOOTH_DEFAULT,
  baseAt,
  hiddenSpans,
  keyAt,
  layerGeom,
  layerVisible,
  normalizeLayer,
  insertTrack,
  lostFrom,
  segHi,
  segmentAt,
  stickerImage,
  trackAt,
  transformAt,
  untrack,
  withPlacement,
  placeKeys,
  flipAt,
  type Crop,
  type SnapTarget,
} from "./layers";
import { StickerPicker } from "./StickerLibrary";
import { href } from "./App";
import { debugState } from "./Debug";
import { newCaption } from "./captions";
import { FlagsBar } from "./ClipControls";
import {
  applyPromptSettings,
  captionsFromPlan,
  clearPromptDraft,
  getPromptDraft,
  initialPanelForPlan,
} from "./promptDraft";
import Timeline, { clampView, type View } from "./Timeline";
import TimingRow from "./Timing";
import Viewer, { CHUNK, chunkStart, cropRect, type Aim, type AimTarget, type PlayMode } from "./Viewer";

type Saved = { inT: number | null; outT: number | null; captions: Caption[]; layers?: Layer[]; t: number };

const DEFAULT_SETTINGS: ExportSettings = { format: "gif", width: 480, fps: 15, aspect: "source", crop_pos: 0.5, quality: 90 };
const GIF_WIDTHS = [320, 400, 480, 640, 800];
const MP4_WIDTHS = [720, 1080, 1280, 1920];

/** Once an export's preview has its real size, bring its Download button into view. */
function revealDownload(e: { currentTarget: HTMLElement }) {
  e.currentTarget.parentElement?.querySelector(".row")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

export default function Editor({
  path,
  initialT,
  initialIn,
  initialOut,
  initialPanel,
  fromExport,
  promptId,
}: {
  path: string;
  initialT?: number;
  initialIn?: number;
  initialOut?: number;
  initialPanel?: string;
  /** "Edit again" from Exports: load that export's clip state (any device) */
  fromExport?: string;
  /** Draft opened from the Prompt-to-clip bar */
  promptId?: string;
}) {
  const saved = useMemo(() => store.get<Saved | null>(`clip:${path}`, null), [path]);
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [error, setErrorState] = useState<string | null>(null);
  const setError = (m: string | null) => {
    if (m) logDebug("error shown", m);
    setErrorState(m);
  };
  const [t, setT] = useState(initialT ?? saved?.t ?? 0);
  // the URL wins over saved state, so a refresh (or a shared link) lands exactly here
  const [inT, setInRaw] = useState<number | null>(initialIn ?? saved?.inT ?? null);
  const [outT, setOutRaw] = useState<number | null>(initialOut ?? saved?.outT ?? null);
  const [captions, setCaptions] = useState<Caption[]>(saved?.captions ?? []);
  const [layers, setLayers] = useState<Layer[]>(() => (saved?.layers ?? []).map(normalizeLayer));
  const [picking, setPicking] = useState(false);
  const [selected, setSelectedRaw] = useState<string | null>(null);
  // side panel tab: you're either captioning, stickering or exporting
  type Panel = "captions" | "stickers" | "export";
  const [panel, setPanel] = useState<Panel>(() =>
    initialPanel === "captions" || initialPanel === "stickers" || initialPanel === "export"
      ? initialPanel
      : saved?.layers?.length && !saved.captions?.length
        ? "stickers"
        : "captions",
  );
  /** selecting something on the picture/timeline brings up its tab */
  const setSelected = (id: string | null) => {
    setSelectedRaw(id);
    if (id) setPanel(captions.some((c) => c.id === id) ? "captions" : "stickers");
  };
  const [settings, setSettings] = useState<ExportSettings>(() => store.get("settings", DEFAULT_SETTINGS));
  const [mode, setMode] = useState<PlayMode>("stopped");
  const [seekNonce, setSeekNonce] = useState(0);
  const [view, setView] = useState<View>({ start: 0, end: 60 });
  const [shotMap, setShotMap] = useState<Record<number, number[]>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [gpu, setGpu] = useState<GpuStatus | null>(null);
  const [promptBanner, setPromptBanner] = useState<{
    summary: string;
    status?: string;
    busy?: boolean;
    warnings: string[];
  } | null>(null);
  const handledPromptRef = useRef<string | null>(null);
  useEffect(() => {
    gpuStatus().then(setGpu);
  }, []);

  useEffect(() => {
    api.info(path).then(
      (i) => {
        setInfo(i);
        const center = initialT ?? saved?.t ?? 0;
        const span = Math.min(i.duration, 90);
        setView(clampView({ start: center - span / 3, end: center - span / 3 + span }, i.duration));
      },
      (e) => setError(String(e.message ?? e)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // persist per-file clip + global export settings
  useEffect(() => {
    const id = setTimeout(() => {
      store.set(`clip:${path}`, { inT, outT, captions, layers, t } satisfies Saved);
      const url = href({ name: "edit", path, t, in: inT ?? undefined, out: outT ?? undefined, panel });
      if (location.hash !== url) history.replaceState(null, "", url);
    }, 300);
    return () => clearTimeout(id);
  }, [path, inT, outT, captions, layers, t, panel]);
  useEffect(() => store.set("settings", settings), [settings]);

  const shots = useMemo(() => [...new Set(Object.values(shotMap).flat())].sort((a, b) => a - b), [shotMap]);

  const loadShots = useCallback(
    async (start: number) => {
      if (!info || start < 0 || start >= info.duration) return [] as number[];
      if (shotMap[start]) return shotMap[start];
      const cuts = await api.shots(path, start, Math.min(CHUNK, info.duration - start));
      setShotMap((m) => ({ ...m, [start]: cuts }));
      return cuts;
    },
    [info, path, shotMap],
  );

  // ---- transport
  const duration = info?.duration ?? 0;
  const fps = info?.fps ?? 24;
  const clampT = (x: number) => Math.min(Math.max(0, x), Math.max(0, duration - 1 / fps));
  /** Every stored time sits exactly on a video frame, so edges that look equal are equal
   *  (no 0.02 s slivers between a sticker and the clip start). */
  const snapT = (x: number) => Math.round(x * fps) / fps;
  const setInT = (x: number | null) => setInRaw(x == null ? null : snapT(x));
  const setOutT = (x: number | null) => setOutRaw(x == null ? null : snapT(x));

  const seek = useCallback(
    (x: number) => {
      const nt = Math.min(Math.max(0, x), Math.max(0, duration - 0.04));
      setT(nt);
      if (mode === "loop") setMode("free");
      if (mode !== "stopped") setSeekNonce((n) => n + 1);
    },
    [duration, mode],
  );

  const followPlayhead = useCallback(
    (nt: number) => {
      setT(nt);
      setView((v) => {
        if (nt < v.start || nt > v.end) {
          const span = v.end - v.start;
          return clampView({ start: nt - span * 0.1, end: nt - span * 0.1 + span }, duration);
        }
        return v;
      });
    },
    [duration],
  );

  // Flags are independent: setting a start never invents an end. If a flag would cross the
  // other one, the other is cleared rather than silently moved.
  const setIn = (x: number) => {
    setInT(x);
    if (outT != null && outT <= x + 0.05) setOutT(null);
  };
  const setOut = (x: number) => {
    if (inT != null && x <= inT + 0.05) {
      setInT(null);
    }
    setOutT(x);
  };
  const goTo = (x: number | null) => {
    if (x == null) return;
    setMode("stopped");
    followPlayhead(x);
  };

  /** Camera-cut boundaries [a, b] around time x. */
  const shotBounds = useCallback(
    async (x: number): Promise<[number, number]> => {
      const c = chunkStart(x);
      let cuts = await loadShots(c);
      let prev = [...cuts].reverse().find((v) => v <= x + 0.02);
      let next = cuts.find((v) => v > x + 0.02);
      for (let back = 1; prev == null && c - back * CHUNK >= 0 && back <= 2; back++) {
        cuts = await loadShots(c - back * CHUNK);
        prev = cuts[cuts.length - 1];
      }
      for (let fwd = 1; next == null && c + fwd * CHUNK < duration && fwd <= 2; fwd++) {
        cuts = await loadShots(c + fwd * CHUNK);
        next = cuts[0];
      }
      return [snapT(prev ?? Math.max(0, c - 2 * CHUNK)), snapT(next ?? Math.min(duration, c + 3 * CHUNK))];
    },
    [loadShots, duration],
  );

  const selectShot = useCallback(async () => {
    if (!info) return;
    setBusy("Finding shot…");
    try {
      const [a, b] = await shotBounds(t);
      // trim a frame either side so neighbouring shots don't flash in
      setInT(a + 1 / fps);
      setOutT(Math.max(a + 2 / fps, b - 1 / fps));
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy(null);
    }
  }, [info, t, shotBounds, fps]);

  /** Limit a caption/sticker to the shot under the playhead (clamped to the clip). */
  const [shotBusy, setShotBusy] = useState(false);
  const timeToShot = async (id: string) => {
    setShotBusy(true);
    try {
      let [a, b] = await shotBounds(t);
      if (inT != null) a = Math.max(a, inT);
      if (outT != null) b = Math.min(b, outT);
      setTiming(id, { start: a, end: Math.max(b, a + 0.1) });
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setShotBusy(false);
    }
  };


  // ---- adjust mode: a grabbed time point follows the playhead until Done / Cancel
  const [adjust, setAdjust] = useState<{ target: AdjustTarget; original: number } | null>(null);
  /** set the time window of a caption or sticker (ids are unique across both) */
  const setTiming = (id: string, raw: { start: number | null; end: number | null }) => {
    // on the frame grid, and within a frame of the clip's edges means *at* the edge
    const edge = (x: number | null, flag: number | null) => (x == null ? null : flag != null && Math.abs(x - flag) < 1.5 / fps ? flag : snapT(x));
    const w = { start: edge(raw.start, inT), end: edge(raw.end, outT) };
    setCaptions((cs) => cs.map((c) => (c.id === id ? { ...c, ...w } : c)));
    setLayers((ls) => ls.map((l) => (l.id === id ? { ...l, ...w } : l)));
  };
  const valueOf = (tg: AdjustTarget): number | null => {
    if (tg.kind === "in") return inT;
    if (tg.kind === "out") return outT;
    const c = captions.find((x) => x.id === tg.id) ?? layers.find((x) => x.id === tg.id);
    return (tg.edge === "start" ? c?.start : c?.end) ?? null;
  };
  const applyTo = (tg: AdjustTarget, x: number) => {
    if (tg.kind === "in") setInT(Math.max(0, Math.min(x, (outT ?? duration) - 0.1)));
    else if (tg.kind === "out") setOutT(Math.min(duration, Math.max(x, (inT ?? 0) + 0.1)));
    else {
      x = snapT(x);
      const move = <T extends { id: string; start?: number | null; end?: number | null }>(c: T): T => {
        if (c.id !== tg.id || c.start == null || c.end == null) return c;
        return tg.edge === "start" ? { ...c, start: Math.min(x, c.end - 0.1) } : { ...c, end: Math.max(x, c.start + 0.1) };
      };
      setCaptions((cs) => cs.map(move));
      setLayers((ls) => ls.map(move));
    }
  };
  const startAdjust = (tg: AdjustTarget) => {
    const v = valueOf(tg);
    if (v == null) return;
    setMode("stopped");
    setAdjust({ target: tg, original: v });
    if (tg.kind === "cap") setSelected(tg.id);
    followPlayhead(v);
  };
  const finishAdjust = (cancel = false) => {
    if (adjust && cancel) applyTo(adjust.target, adjust.original);
    setAdjust(null);
  };
  useEffect(() => {
    if (adjust) applyTo(adjust.target, t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t]);
  const adjustLabel = (() => {
    if (!adjust) return "";
    const tg = adjust.target;
    if (tg.kind === "in") return "the clip start";
    if (tg.kind === "out") return "the clip end";
    const edge = tg.edge === "start" ? "start" : "end";
    const layer = layers.find((l) => l.id === tg.id);
    if (layer) return `sticker “${layer.name}” ${edge}`;
    const idx = captions.findIndex((c) => c.id === tg.id);
    const text = captions[idx]?.text.trim();
    return `caption #${idx + 1}${text ? ` (“${text.length > 24 ? text.slice(0, 24) + "…" : text}”)` : ""} ${tg.edge === "start" ? "start" : "end"}`;
  })();

  // ---- sticker layers
  const [assetList, setAssetList] = useState<Asset[]>([]);
  useEffect(() => {
    if (!picking) api.assets().then(setAssetList, () => undefined); // refresh after the picker closes
  }, [picking]);
  const addLayer = (asset: Asset, flip = false) => {
    setAssetList((prev) => (prev.some((x) => x.id === asset.id) ? prev.map((x) => (x.id === asset.id ? asset : x)) : [asset, ...prev]));
    const layer: Layer = {
      id: Math.random().toString(36).slice(2, 9),
      asset: asset.id,
      name: asset.name,
      keyframes: [{ t, x: 0.5, y: 0.45, scale: 0.35, rotation: 0 }],
      animate: false,
      flip,
      opacity: 1,
    };
    setLayers((ls) => [...ls, layer]);
    setSelected(layer.id);
    setPicking(false);
  };
  const updateLayer = (id: string, patch: Partial<Layer>) => setLayers((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  // ---- appearances: one sticker on screen at several separate times (same group)
  const groupOf = (l: Layer) => l.group ?? l.id;
  const updateGroup = (g: string, patch: Partial<Layer>) => setLayers((ls) => ls.map((l) => (groupOf(l) === g ? { ...l, ...patch } : l)));
  const moveGroupUp = (g: string) =>
    setLayers((ls) => {
      const order = [...new Set(ls.map(groupOf))];
      const i = order.indexOf(g);
      if (i < 0 || i >= order.length - 1) return ls;
      [order[i], order[i + 1]] = [order[i + 1], order[i]];
      return order.flatMap((x) => ls.filter((l) => groupOf(l) === x));
    });
  /** Where a new appearance at the playhead could go: the shot under it, clear of the others. */
  const appearanceRange = async (members: Layer[]): Promise<[number, number] | null> => {
    if (!info || members.some((m) => isActive(m, t))) return null;
    let a = inT ?? 0;
    let b = outT ?? info.duration;
    try {
      const [sa, sb] = await shotBounds(t);
      a = Math.max(a, sa);
      b = Math.min(b, sb);
    } catch {
      /* no cut info: up to the neighbours */
    }
    for (const m of members) {
      if (m.start == null || m.end == null) continue;
      if (m.end <= t + 1e-3) a = Math.max(a, m.end);
      if (m.start >= t - 1e-3) b = Math.min(b, m.start);
    }
    return b - a >= 2 / fps ? [a, b] : null;
  };
  const appearAgain = async (members: Layer[], from: Layer) => {
    if (!info) return;
    const r = await appearanceRange(members);
    if (!r) {
      setError("Couldn't fit another appearance at the playhead: move it to where the sticker isn't on screen yet.");
      return;
    }
    const crop = cropRect(info.dar, settings);
    // start from where it sat at the nearest moment of the one we copy from
    const near = from.start != null && from.end != null ? Math.min(Math.max(t, from.start), from.end - 1 / fps) : t;
    const shown = layerVisible(from, near) ? transformAt(from, near, crop) : baseAt(from, near);
    const id = Math.random().toString(36).slice(2, 9);
    const made: Layer = {
      id,
      group: groupOf(from),
      asset: from.asset,
      name: from.name,
      opacity: from.opacity,
      flip: flipAt(from, near),
      keyframes: [{ ...shown, t }],
      animate: false,
      start: snapT(r[0]),
      end: snapT(r[1]),
    };
    setLayers((ls) => {
      const last = ls.map(groupOf).lastIndexOf(groupOf(from));
      return [...ls.slice(0, last + 1), made, ...ls.slice(last + 1)];
    });
    setSelected(id);
  };
  /** Static stickers have one transform. Animated ones get a keyframe at the playhead.
   *  `shownPatch` is in on-screen terms; for followed stickers it's converted back into the
   *  placement that the tracked motion is applied to. */
  const changeLayerAt = (id: string, shownPatch: Partial<Keyframe>) =>
    setLayers((ls) =>
      ls.map((l) => {
        if (l.id !== id) return l;
        const seg = info ? segmentAt(l, t) : null;
        if (seg && info) {
          // followed here: edit where it sits on the object (for this follow only)
          const crop = cropRect(info.dar, settings);
          // a nudge at this frame; it blends towards neighbouring nudges
          const place = untrack(seg, t, crop, { ...transformAt(l, t, crop), ...shownPatch });
          return { ...l, tracks: l.tracks!.map((s) => (s === seg ? withPlacement(s, t, place, fps) : s)) };
        }
        const patch: Partial<Keyframe> = shownPatch;
        if (!l.animate) return { ...l, keyframes: [{ ...l.keyframes[0], ...patch }] };
        const existing = keyAt(l, t, fps);
        if (existing) return { ...l, keyframes: l.keyframes.map((k) => (k === existing ? { ...k, ...patch } : k)) };
        const kf = { ...baseAt(l, t), ...patch, t };
        return { ...l, keyframes: [...l.keyframes, kf].sort((a, b) => a.t - b.t) };
      }),
    );

  // ---- follow an object (GPU): drag a box around the thing at the playhead (or use the
  // sticker's own footprint), SAM 2 follows it through the shot
  const [tracking, setTracking] = useState<{ id: string; label: string } | null>(null);
  /** which sticker is being aimed, and optionally the exact stretch the new follow covers */
  const [aimState, setAimState] = useState<{ id: string; range?: [number, number] } | null>(null);
  const aiming = aimState?.id ?? null;
  const setAiming = (id: string | null) => setAimState(id ? { id } : null);
  const startAim = (l: Layer, range?: [number, number]) => {
    setMode("stopped");
    setSelected(l.id);
    setError(null);
    setAimState({ id: l.id, range });
  };
  const [followAcross, setFollowAcross] = useState(() => store.get("followAcross", false));
  useEffect(() => store.set("followAcross", followAcross), [followAcross]);
  const followObject = async (l: Layer, target?: AimTarget, range?: [number, number], opts?: { preservePlacement?: boolean }) => {
    if (!info) return;
    // Within the sticker's time span: follow inside it. Outside it (adding a follow for
    // another shot): anywhere in the clip, and the span grows to include it.
    const inSpan = (l.start == null || t >= l.start - 1e-3) && (l.end == null || t <= l.end + 1e-3);
    const win0 = inSpan ? (l.start ?? inT) : inT;
    const win1 = inSpan ? (l.end ?? outT) : outT;
    if (win0 == null || win1 == null) {
      setError("Mark the clip's start and end first, so it knows how long to follow.");
      return;
    }
    const crop = cropRect(info.dar, settings);
    const frame = 1 / fps;
    // The reference moment is where the sticker is placed over the thing. Keep it a frame
    // inside the window so it never lands exactly on a cut.
    const inside = (x: number, a: number, b: number) => (b - a > 2 * frame ? Math.min(Math.max(x, a + frame), b - frame) : (a + b) / 2);
    let refT = snapT(inside(t, win0, win1));
    let ws = win0;
    let we = win1;
    setTracking({ id: l.id, label: "Finding the shot…" });
    if (range && range[1] - range[0] > 2 * frame) {
      // redo part of an existing follow: exactly this stretch
      ws = snapT(range[0]);
      we = range[1];
      refT = snapT(inside(t, ws, we));
    } else if (!followAcross) {
      // Default: only the camera shot under the playhead. Across a cut the tracker tends to
      // latch onto something else; the sticker's time window becomes that shot.
      try {
        const [a, b] = await shotBounds(refT);
        if (Math.min(win1, b) - Math.max(win0, a) > 2 * frame) {
          ws = Math.max(win0, a);
          we = Math.min(win1, b);
        }
      } catch {
        /* no cut info: use the whole window */
      }
      refT = snapT(inside(refT, ws, we));
    }
    refT = Math.min(Math.max(refT, ws), we); // snapping must never push it outside
    if (Math.abs(refT - t) > frame) followPlayhead(refT); // show what's being followed
    let box = target?.box;
    const point = target?.point;
    if (!box && !point) {
      // no pick: whatever the sticker covers is the thing
      const img = stickerImage(l.asset, () => undefined);
      if (!img) {
        setTracking(null);
        return;
      }
      const g = layerGeom(l, img, refT, crop.aspect, 1, crop); // output-height units
      const ex = Math.abs((g.w / 2) * Math.cos(g.rot)) + Math.abs((g.h / 2) * Math.sin(g.rot));
      const ey = Math.abs((g.w / 2) * Math.sin(g.rot)) + Math.abs((g.h / 2) * Math.cos(g.rot));
      const u = (X: number) => Math.min(1, Math.max(0, crop.x + (X / crop.aspect) * crop.w));
      const v = (Y: number) => Math.min(1, Math.max(0, crop.y + Y * crop.h));
      box = [u(g.cx - ex), v(g.cy - ey), u(g.cx + ex), v(g.cy + ey)];
      if (box[2] - box[0] < 0.005 || box[3] - box[1] < 0.005) {
        setError("Drag the sticker onto the picture first.");
        setTracking(null);
        return;
      }
    }
    let shown = transformAt(l, refT, crop);
    setError(null);
    setTracking({ id: l.id, label: "Starting…" });
    const req = { path, start: ws, end: we, ref_t: refT, box, point, raw: true };
    logDebug("follow", { layer: l.id, across: followAcross, window: [win0, win1], playhead: t, ...req });
    try {
      const j = await api.track(req);
      const track = await waitJob(j, (p) =>
        setTracking({ id: l.id, label: `${p.stage ? p.stage[0].toUpperCase() + p.stage.slice(1) : "Queued"}… ${Math.round(p.progress * 100)}%` }),
      );
      // Keep the sticker where it is if it's on the thing (or was just snapped onto it);
      // if it was picked somewhere else, put the sticker over it. From here on it rides on the object.
      const rb = track.ref_box;
      if (target && rb && !opts?.preservePlacement) {
        const u = crop.x + shown.x * crop.w;
        const v = crop.y + shown.y * crop.h;
        if (u < rb[0] || u > rb[2] || v < rb[1] || v > rb[3])
          shown = {
            ...shown,
            x: ((rb[0] + rb[2]) / 2 - crop.x) / crop.w,
            y: ((rb[1] + rb[3]) / 2 - crop.y) / crop.h,
            scale: Math.min(3, Math.max(0.03, ((rb[3] - rb[1]) / crop.h) * 1.1)),
          };
      }
      // this follow replaces any it overlaps; the others (other shots) stay
      const seg = { ...track, crop, smooth: l.tracks?.[0]?.smooth ?? SMOOTH_DEFAULT, place: { ...shown, t: track.ref_t } };
      const others = l.tracks ?? [];
      const keep = others.length > 0;
      updateLayer(l.id, {
        tracks: insertTrack(others, seg, ws, we),
        track: undefined,
        animate: false,
        keyframes: [{ ...shown, t: track.ref_t }],
        start: keep ? Math.min(l.start ?? ws, ws) : ws,
        end: keep ? Math.max(l.end ?? we, we) : we,
      });
      logDebug("follow ok", { layer: l.id, coverage: track.coverage, frames: track.frames.length });
      if (track.coverage < 0.5)
        setError(`Only found it in ${Math.round(track.coverage * 100)}% of the frames; the sticker hides where it's lost (hatched on the timeline). Try boxing it on a frame where it's clearly visible.`);
    } catch (e) {
      setError(`Following failed: ${String((e as Error).message ?? e)}`);
    } finally {
      setTracking(null);
    }
  };
  const stopFollowing = (l: Layer) => {
    if (!info) return;
    const crop = cropRect(info.dar, settings);
    updateLayer(l.id, { tracks: [], track: undefined, animate: false, keyframes: [{ ...transformAt(l, t, crop), t }] });
  };
  const selectedLayer = layers.find((l) => l.id === selected) ?? null;
  const assetById = useMemo(() => new Map(assetList.map((a) => [a.id, a])), [assetList]);
  const selectedAsset = selectedLayer ? (assetById.get(selectedLayer.asset) ?? null) : null;
  const selectedKind: StickerKind = selectedAsset?.kind ?? "free";

  // ---- region detection + snapping (only active for face/body stickers while paused)
  const regionsCache = useRef(new Map<string, RegionsResponse>());
  const prevRegionT = useRef<number | null>(null);
  const [regionsState, setRegionsState] = useState<{ key: string; data: RegionsResponse } | null>(null);
  const [snapOffer, setSnapOffer] = useState<{ layerId: string; kind: "face" | "body"; box: [number, number, number, number]; t: number } | null>(null);
  const regionT = info ? Math.round(t * fps) / fps : 0;
  const regionKey = `${path}@${Math.round(regionT * 1000)}`;
  const wantRegions = !!info && mode === "stopped" && !aiming && !!selectedLayer && (selectedKind === "face" || selectedKind === "body");

  useEffect(() => {
    if (!wantRegions) return;
    const hit = regionsCache.current.get(regionKey);
    if (hit) {
      prevRegionT.current = regionT;
      setRegionsState({ key: regionKey, data: hit });
      return;
    }
    // Debounce while scrubbing across frames, but fetch immediately on selecting a sticker on a still frame.
    const delay = prevRegionT.current != null && prevRegionT.current !== regionT ? 120 : 0;
    prevRegionT.current = regionT;
    let cancelled = false;
    const fetchNow = () => {
      api.regions(path, regionT).then(
        (res) => {
          if (cancelled) return;
          if (res.ok) regionsCache.current.set(regionKey, res);
          setRegionsState({ key: regionKey, data: res });
        },
        (e) => {
          if (cancelled) return;
          setRegionsState({
            key: regionKey,
            data: { ok: false, t: regionT, faces: [], people: [], reason: String((e as Error).message ?? e) },
          });
        },
      );
    };
    if (delay === 0) {
      fetchNow();
      return () => {
        cancelled = true;
      };
    }
    const id = setTimeout(fetchNow, delay);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [wantRegions, path, regionT, regionKey]);

  useEffect(() => {
    if (!snapOffer) return;
    if (
      mode !== "stopped" ||
      selected !== snapOffer.layerId ||
      Math.abs(t - snapOffer.t) > 1.5 / fps ||
      !!aiming ||
      !!tracking ||
      !layers.some((l) => l.id === snapOffer.layerId)
    ) {
      setSnapOffer(null);
    }
  }, [snapOffer, mode, selected, t, fps, aiming, tracking, layers]);

  const setAssetKind = async (assetId: string, kind: StickerKind) => {
    try {
      const updated = await api.updateAsset(assetId, { kind });
      setAssetList((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      if (kind === "free") setSnapOffer(null);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  };

  const onSnapLayer = (id: string, target: SnapTarget, patch: Pick<Keyframe, "x" | "y" | "scale">) => {
    changeLayerAt(id, patch);
    setSnapOffer({ layerId: id, kind: target.kind, box: target.box, t });
  };

  const activeRegions = wantRegions && regionsState?.key === regionKey && regionsState.data.ok ? regionsState.data : null;
  const regionsHint =
    wantRegions && regionsState?.key === regionKey && !regionsState.data.ok
      ? (regionsState.data.reason ?? "Region detection unavailable")
      : null;

  const aimLayer = aiming ? layers.find((l) => l.id === aiming) : undefined;
  const aim: Aim | null = aimLayer
    ? {
        label: "Drag a box around the face or thing to stick to (or just click it)",
        onPick: (tg) => {
          const range = aimState?.range;
          setAiming(null);
          followObject(aimLayer, tg, range);
        },
        onCancel: () => setAiming(null),
        onUseSticker: isActive(aimLayer, t) && layerVisible(aimLayer, t)
          ? () => {
              const range = aimState?.range;
              setAiming(null);
              followObject(aimLayer, undefined, range);
            }
          : undefined,
      }
    : null;
  const selSeg = selectedLayer ? segmentAt(selectedLayer, t) : null;
  const trackBox =
    mode === "stopped" && !aim && selSeg && selectedLayer && isActive(selectedLayer, t) && layerVisible(selectedLayer, t)
      ? (trackAt(selSeg, t).b ?? null)
      : null;
  const snapInfo =
    mode === "stopped" &&
    !aim &&
    selectedLayer &&
    selectedAsset &&
    (selectedKind === "face" || selectedKind === "body") &&
    isActive(selectedLayer, t) &&
    layerVisible(selectedLayer, t)
      ? {
          layerId: selectedLayer.id,
          kind: selectedKind,
          faceBox: selectedAsset.face_box,
          imgAspect: selectedAsset.height > 0 ? selectedAsset.width / selectedAsset.height : 1,
          flipped: flipAt(selectedLayer, t),
        }
      : null;
  const snapBar =
    snapOffer && selectedLayer && snapOffer.layerId === selectedLayer.id && mode === "stopped" && !aim && !tracking ? (
      <div className="snap-bar" onPointerDown={(e) => e.stopPropagation()}>
        <span className={`snap-dot kind-${snapOffer.kind}`} />
        <span>Snapped to {snapOffer.kind === "face" ? "face" : "person"}</span>
        <button
          className="primary small"
          disabled={!gpu?.ok || (inT == null && selectedLayer.start == null)}
          title={
            !gpu?.ok
              ? gpu?.configured
                ? "GPU PC isn't answering right now"
                : "Following needs the GPU worker (see README)"
              : inT == null && selectedLayer.start == null
                ? "Mark the clip's start and end first"
                : selSeg
                  ? "Re-follow this snapped region from here to the end of the shot"
                  : "Follow this snapped region through the shot"
          }
          onClick={() => {
            const box = snapOffer.box;
            const range = selSeg ? ([t, segHi(selSeg)] as [number, number]) : undefined;
            setSnapOffer(null);
            followObject(selectedLayer, { box }, range, { preservePlacement: true });
          }}
        >
          {selSeg ? "↻ Re-follow from here" : "🎯 Follow"}
        </button>
        <button className="link muted small" title="Dismiss" onClick={() => setSnapOffer(null)}>
          ✕
        </button>
      </div>
    ) : null;
  // where followed stickers are hidden, for the timeline
  const stickerBars = useMemo(
    () =>
      layers.map((l) => ({
        ...l,
        hidden: l.tracks?.length && l.start != null && l.end != null ? hiddenSpans(l, l.start, l.end, fps) : undefined,
      })),
    [layers, fps],
  );

  const [splitting, setSplitting] = useState<string | null>(null);
  const splitIntoLines = async () => {
    if (inT == null || outT == null) return;
    setSplitting("Listening for lines…");
    try {
      const seg = await api.segments(path, inT, outT);
      const made = seg.segments.map(([a, b]) => newCaption({ start: snapT(a), end: snapT(b), y: 0.86 }));
      // re-splitting replaces earlier empty timed captions instead of piling up
      setCaptions((cs) => [...cs.filter((c) => c.text.trim() || c.start == null), ...made]);
      setShotMap((m) => ({ ...m, [-1]: seg.cuts }));
      const pad = Math.max(1, (outT - inT) * 0.15);
      setView(clampView({ start: inT - pad, end: outT + pad }, duration));
      if (made[0]) {
        setSelected(made[0].id);
        goTo(made[0].start! + 0.01);
      }
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setSplitting(null);
    }
  };

  const transcribe = async () => {
    if (inT == null || outT == null) return;
    setSplitting("Listening… 🎙");
    setError(null);
    try {
      const res = await waitJob(await api.transcribe(path, inT, outT));
      if (!res.segments.length) {
        setError("Didn't hear any speech in this clip.");
        return;
      }
      const made = res.segments.map((x) => newCaption({ start: Math.max(inT, snapT(x.start)), end: Math.min(snapT(x.end), outT), text: x.text, y: 0.86 }));
      setCaptions((cs) => [...cs.filter((c) => c.text.trim() || c.start == null), ...made]);
      const pad = Math.max(1, (outT - inT) * 0.15);
      setView(clampView({ start: inT - pad, end: outT + pad }, duration));
      setSelected(made[0].id);
      goTo(made[0].start! + 0.01);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setSplitting(null);
    }
  };

  const togglePlay = () => setMode((m) => (m === "free" ? "stopped" : "free"));
  const toggleLoop = () => {
    if (inT == null || outT == null) return;
    setMode((m) => (m === "loop" ? "stopped" : "loop"));
  };

  // ---- keyboard
  const keyState = useRef({ t, inT, outT, fps, duration, mode, adjust });
  keyState.current = { t, inT, outT, fps, duration, mode, adjust };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName ?? "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      const s = keyState.current;
      const frame = 1 / s.fps;
      const stepped = (d: number) => {
        e.preventDefault();
        setMode("stopped");
        followPlayhead(clampT(s.t + d));
      };
      switch (e.key) {
        case " ":
          e.preventDefault();
          if (!aiming) togglePlay(); // picking happens on a still frame
          break;
        case "ArrowLeft":
          stepped(e.shiftKey ? -1 : -frame);
          break;
        case "ArrowRight":
          stepped(e.shiftKey ? 1 : frame);
          break;
        case "i":
        case "I":
          setIn(s.t);
          break;
        case "o":
        case "O":
          setOut(s.t);
          break;
        case "s":
        case "S":
          selectShot();
          break;
        case "l":
        case "L":
          toggleLoop();
          break;
        case "[":
          if (s.inT != null) stepped(s.inT - s.t);
          break;
        case "]":
          if (s.outT != null) stepped(s.outT - s.t);
          break;
        case "Enter":
          if (s.adjust) {
            e.preventDefault();
            finishAdjust();
          }
          break;
        case "Escape":
          if (aiming) {
            setAiming(null);
            break;
          }
          if (s.adjust) {
            finishAdjust(true);
            break;
          }
          setMode("stopped");
          setSelected(null);
          break;
      }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  });

  // what a 🐞 snapshot captures from the editor
  debugState.get = () => ({
    path, t, inT, outT, captions, layers, selected, mode, error, adjust, gpu, job,
    info: info && { duration: info.duration, fps: info.fps, width: info.width, height: info.height, dar: info.dar, codec: info.codec, hdr: info.hdr, dv_profile: info.dv_profile },
    shots,
  });
  useEffect(() => () => void (debugState.get = undefined), []);

  // ---- "Edit again": take the clip state stored with an export
  useEffect(() => {
    if (!fromExport) return;
    let cancelled = false;
    api.exportDetail(fromExport).then(
      (ex) => {
        if (cancelled || !ex.clip) return;
        const c = ex.clip;
        const mineHere = (saved?.captions?.length ?? 0) + (saved?.layers?.length ?? 0) > 0;
        if (mineHere && !confirm(`Load "${ex.name}" here? It replaces the captions and stickers you had on this episode in this browser.`)) return;
        setInT(c.inT);
        setOutT(c.outT);
        setCaptions(c.captions ?? []);
        setLayers((c.layers ?? []).map(normalizeLayer));
        if (c.settings) {
          const { private: _p, ...rest } = c.settings;
          setSettings((s) => ({ ...s, ...rest }));
        }
        followPlayhead(c.t ?? c.inT ?? 0);
        if (c.layers?.length && !c.captions?.length) setPanel("stickers");
      },
      (e) => setError(`Couldn't load that export: ${String((e as Error).message ?? e)}`),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromExport]);

  // ---- prompt-to-clip draft hydration
  useEffect(() => {
    if (!promptId || !info) return;
    if (handledPromptRef.current === promptId) return;
    const plan = getPromptDraft(promptId);
    if (!plan) return;
    handledPromptRef.current = promptId;

    const iFps = info.fps || 24;
    const snap = (x: number) => Math.round(x * iFps) / iFps;
    const nextIn = plan.start != null ? snap(Math.max(0, Math.min(plan.start, info.duration))) : null;
    let nextOut = plan.end != null ? snap(Math.max(0, Math.min(plan.end, info.duration))) : null;
    if (nextIn != null && nextOut != null && nextOut <= nextIn) nextOut = null;

    setInRaw(nextIn);
    setOutRaw(nextOut);
    setT(nextIn ?? 0);
    if (nextIn != null && nextOut != null) {
      const span = Math.min(info.duration, Math.max(20, (nextOut - nextIn) * 3));
      const mid = (nextIn + nextOut) / 2;
      setView(clampView({ start: mid - span / 2, end: mid + span / 2 }, info.duration));
    } else if (nextIn != null) {
      const span = Math.min(info.duration, 90);
      setView(clampView({ start: nextIn - span / 3, end: nextIn - span / 3 + span }, info.duration));
    }

    if (plan.format || plan.aspect) {
      setSettings((s) => applyPromptSettings(s, plan));
    }
    setPanel(initialPanelForPlan(plan));

    const explicitCaps = captionsFromPlan(plan);
    if (explicitCaps.length > 0) {
      setCaptions(explicitCaps);
      setSelectedRaw(explicitCaps[0].id);
    } else if (plan.auto_captions) {
      setCaptions([]);
    }

    const baseSummary = plan.summary || `${episodeLabel(info)} ${info.title}`.trim();
    const baseWarnings = [...plan.warnings];
    const canTranscribe = plan.auto_captions && nextIn != null && nextOut != null && nextOut - nextIn <= 180;
    if (!canTranscribe) {
      clearPromptDraft(promptId);
      setPromptBanner({ summary: baseSummary, warnings: baseWarnings });
      return;
    }

    let cancelled = false;
    let finished = false;
    setPromptBanner({ summary: baseSummary, status: "checking GPU…", busy: true, warnings: baseWarnings });
    gpuStatus().then(async (g) => {
      if (cancelled) return;
      setGpu(g);
      if (!g.ok) {
        finished = true;
        clearPromptDraft(promptId);
        const hasGpuWarn = baseWarnings.some((w) => w.toLowerCase().includes("gpu"));
        const warn = g.configured
          ? "Subtitles requested, but the GPU worker is offline right now — opened without auto-captions."
          : "Subtitles requested, but no GPU worker is configured — opened without auto-captions.";
        setPromptBanner({
          summary: baseSummary,
          warnings: hasGpuWarn ? baseWarnings : [...baseWarnings, warn],
        });
        return;
      }
      const warningsNoGpu = baseWarnings.filter((w) => !w.toLowerCase().includes("gpu"));
      setPromptBanner({ summary: baseSummary, status: "generating captions…", busy: true, warnings: warningsNoGpu });
      setSplitting("Listening… 🎙");
      setError(null);
      try {
        const res = await waitJob(await api.transcribe(path, nextIn!, nextOut!));
        if (cancelled) return;
        finished = true;
        clearPromptDraft(promptId);
        if (!res.segments.length) {
          setPromptBanner({
            summary: baseSummary,
            status: "no speech detected",
            warnings: warningsNoGpu,
          });
          setError("Didn't hear any speech in this clip.");
          return;
        }
        const made = res.segments.map((x) =>
          newCaption({
            start: Math.max(nextIn!, snap(x.start)),
            end: Math.min(snap(x.end), nextOut!),
            text: x.text,
            y: 0.86,
          }),
        );
        setCaptions((cs) => [...cs.filter((c) => c.text.trim() || c.start == null), ...made]);
        const pad = Math.max(1, (nextOut! - nextIn!) * 0.15);
        setView(clampView({ start: nextIn! - pad, end: nextOut! + pad }, info.duration));
        setSelectedRaw(made[0].id);
        setT(made[0].start! + 0.01);
        setPromptBanner({
          summary: baseSummary,
          status: `${made.length} caption${made.length === 1 ? "" : "s"} ready`,
          warnings: warningsNoGpu,
        });
      } catch (e) {
        if (cancelled) return;
        finished = true;
        clearPromptDraft(promptId);
        const msg = String((e as Error).message ?? e);
        setError(msg);
        setPromptBanner({
          summary: baseSummary,
          warnings: [...warningsNoGpu, `Auto-caption failed: ${msg}`],
        });
      } finally {
        if (!cancelled) setSplitting(null);
      }
    });
    return () => {
      cancelled = true;
      if (!finished) handledPromptRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promptId, info]);

  // ---- export
  const startExport = async () => {
    if (!info || inT == null || outT == null) return;
    setJob(null);
    try {
      const j = await api.export({
        path,
        start: inT,
        end: outT,
        ...settings,
        captions: captions.map(({ id: _id, ...c }) => c),
        layers: layers.flatMap((l) => bakeLayer(l, cropRect(info.dar, settings), inT, outT)),
        // the editable version, so "Edit again" (on any device) reopens exactly this
        clip: { inT, outT, t, captions, layers, settings } satisfies ClipState,
      });
      setJob(j);
    } catch (e) {
      setJob({ id: "", status: "error", progress: 0, stage: "", error: String((e as Error).message), result: null });
    }
  };
  useEffect(() => {
    if (!job || !job.id || job.status === "done" || job.status === "error") return;
    const id = setTimeout(() => api.job(job.id).then(setJob, () => undefined), 400);
    return () => clearTimeout(id);
  }, [job]);

  if (error && !info) return <div className="error pad">{error}</div>;
  if (!info) return <div className="muted pad">Loading…</div>;

  const clipLen = inT != null && outT != null ? outT - inT : 0;
  const crop = cropRect(info.dar, settings);
  const outW = Math.round(settings.width / 2) * 2;
  const outH = Math.round(outW / crop.aspect / 2) * 2;
  const parent = path.startsWith("_uploads/") ? "" : path.split("/").slice(0, -1).join("/");
  const updateCaption = (id: string, patch: Partial<Caption>) =>
    setCaptions((cs) => cs.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  const clipProps = {
    inT,
    outT,
    mode,
    busy,
    onSetStart: () => setIn(t),
    onSetEnd: () => setOut(t),
    onGoStart: () => goTo(inT),
    onGoEnd: () => goTo(outT),
    onPlayClip: toggleLoop,
    onGrabShot: selectShot,
    onClear: () => {
      setAdjust(null);
      setInT(null);
      setOutT(null);
      if (mode === "loop") setMode("stopped");
    },
    onAdjustStart: () => startAdjust({ kind: "in" }),
    onAdjustEnd: () => startAdjust({ kind: "out" }),
    adjusting: adjust?.target.kind === "in" ? ("in" as const) : adjust?.target.kind === "out" ? ("out" as const) : null,
  };

  return (
    <div className="editor">
      {picking && <StickerPicker onPick={addLayer} onClose={() => setPicking(false)} />}
      <div className="editor-head">
        <a className="back" href={href({ name: "browse", path: parent })} title="Back to folder">
          ←
        </a>
        <div className="title">
          <strong>
            {episodeLabel(info)} {info.title}
          </strong>
          <span className="muted small">
            {fmtTime(duration, false)} · {info.codec.toUpperCase()} {info.width}×{info.height}
            {info.hdr && ` · ${info.dv_profile ? `Dolby Vision ${info.dv_profile}` : "HDR"} → SDR`}
          </span>
        </div>
      </div>

      {promptBanner && (
        <div className="prompt-banner" role="status">
          <div className="prompt-banner-main">
            <span className="prompt-banner-line">
              <strong>✨ Opened {promptBanner.summary}</strong>
              {promptBanner.status && (
                <span className="prompt-banner-status">
                  {promptBanner.busy && <span className="spinner" />} {promptBanner.status}
                </span>
              )}
            </span>
            {promptBanner.warnings.map((w, i) => (
              <span key={i} className="warn small">
                ⚠ {w}
              </span>
            ))}
          </div>
          <div className="prompt-banner-actions">
            {panel !== "export" && inT != null && outT != null && (
              <button className="small primary" onClick={() => setPanel("export")}>
                Export →
              </button>
            )}
            <button className="link muted small" onClick={() => setPromptBanner(null)} title="Dismiss">
              ✕
            </button>
          </div>
        </div>
      )}

      <div className="editor-body">
        <section className="stage">
          <Viewer
            info={info}
            t={t}
            mode={mode}
            inT={inT}
            outT={outT}
            captions={captions}
            settings={settings}
            selectedCaption={selected}
            seekNonce={seekNonce}
            onTime={followPlayhead}
            onStop={() => setMode("stopped")}
            onChunkReady={(start, dur) => {
              if (dur === Math.min(CHUNK, info.duration - start) && start % CHUNK === 0) loadShots(start).catch(() => undefined);
            }}
            onSelectCaption={setSelected}
            onMoveCaption={(id, x, y) => updateCaption(id, { x, y })}
            layers={layers}
            onLayerChange={changeLayerAt}
            aim={aim}
            trackBox={trackBox}
            regions={activeRegions}
            snapInfo={snapInfo}
            onSnapLayer={onSnapLayer}
            snapBar={snapBar}
          />

          {adjust && (
            <div className="adjustbar">
              <span className="adjust-icon">✎</span>
              <div className="adjust-text">
                <strong>Moving {adjustLabel}</strong>
                <span className="small">
                  It follows the playhead: nudge with <kbd>‹</kbd> <kbd>›</kbd> (or <kbd>←</kbd> <kbd>→</kbd>, Shift = 1s), scrub, or play until it looks right.
                </span>
              </div>
              <button className="primary" onClick={() => finishAdjust()}>
                ✓ Done <kbd>Enter</kbd>
              </button>
              <button onClick={() => finishAdjust(true)}>
                Cancel <kbd>Esc</kbd>
              </button>
            </div>
          )}

          <div className={`transport ${adjust ? "hinting" : ""}`}>
            <button className="icon" onClick={() => seek(clampT(t - 1))} title="Back 1s (Shift+←)">
              «
            </button>
            <button className="icon" onClick={() => (setMode("stopped"), followPlayhead(clampT(t - 1 / fps)))} title="Previous frame (←)">
              ‹
            </button>
            <button className="primary play" onClick={togglePlay} title="Play / pause (Space)">
              {mode === "free" ? "❚❚" : "▶"}
            </button>
            <button className="icon" onClick={() => (setMode("stopped"), followPlayhead(clampT(t + 1 / fps)))} title="Next frame (→)">
              ›
            </button>
            <button className="icon" onClick={() => seek(clampT(t + 1))} title="Forward 1s (Shift+→)">
              »
            </button>
            <span className="time">{fmtTime(t)}</span>
          </div>

          <FlagsBar {...clipProps} />

          <Timeline
            info={info}
            t={t}
            inT={inT}
            outT={outT}
            view={view}
            shots={shots}
            setView={setView}
            onSeek={(x) => seek(x)}
            onSetIn={(x) => setInT(Math.min(x, (outT ?? duration) - 0.1))}
            onSetOut={(x) => setOutT(Math.max(x, (inT ?? 0) + 0.1))}
            captions={captions}
            selectedCaption={selected}
            onSelectCaption={setSelected}
            onCaptionTime={(id, start, end) => setTiming(id, { start, end })}
            stickers={stickerBars}
            adjusting={adjust?.target ?? null}
            onPickPoint={startAdjust}
            keys={
              selectedLayer?.tracks?.length
                ? selectedLayer.tracks.flatMap((s) => placeKeys(s).map((k) => k.t))
                : selectedLayer?.animate
                  ? selectedLayer.keyframes.map((k) => k.t)
                  : []
            }
            onKeyClick={(kt) => goTo(kt)}
          />
          <p className="hint muted small">
            Click or drag the strip to move · scroll to zoom · drag the ⚑ flags to fine-tune · drag the ends of caption bars to retime them · faint yellow ticks are camera cuts
          </p>
          {error && <div className="error">{error}</div>}
        </section>

        <aside className="panel">
          <div className="tabs" role="tablist">
            {(
              [
                ["captions", "Captions", captions.length],
                ["stickers", "Stickers", new Set(layers.map((l) => l.group ?? l.id)).size],
                ["export", "Export", 0],
              ] as const
            ).map(([k, label, n]) => (
              <button key={k} role="tab" aria-selected={panel === k} className={panel === k ? "on" : ""} onClick={() => setPanel(k)}>
                {label}
                {n > 0 && <span className="tab-n">{n}</span>}
              </button>
            ))}
          </div>
          {panel === "captions" && (
          <div className="card">
            <div className="card-head">
              <h3>Captions</h3>
              <div className="row">
                <button onClick={() => setCaptions((cs) => [...cs, newCaption({ y: 0.12 })])}>+ Top</button>
                <button onClick={() => setCaptions((cs) => [...cs, newCaption({ y: 0.86 })])}>+ Bottom</button>
              </div>
            </div>
            {inT != null && outT != null &&
              (splitting ? (
                <button className="wide" disabled>
                  <span className="spinner" /> {splitting}
                </button>
              ) : (
                <div className="row split-row">
                  <button
                    onClick={transcribe}
                    disabled={!gpu?.ok}
                    title={`Listen to the clip and make a timed caption for each line that's said${gpu?.ok ? "" : gpu?.configured ? " (the GPU PC isn't answering right now)" : " (needs the GPU worker, see README)"}`}
                  >
                    🎙 Auto-caption what's said
                  </button>
                  <button onClick={splitIntoLines} title="Find camera cuts and pauses in the dialogue, and make one empty timed caption for each part (you type the words)">
                    ✂ Split into empty lines
                  </button>
                </div>
              ))}
            {captions.length === 0 && <p className="muted small">Add some text, then drag it around on the picture.</p>}
            {captions.map((c, idx) => {
              const timed = c.start != null && c.end != null;
              const onScreen = isActive(c, t);
              return (
              <div
                key={c.id}
                className={`caption ${selected === c.id ? "selected" : ""} ${timed && onScreen ? "live" : ""}`}
                onFocus={() => {
                  setSelected(c.id);
                  if (timed && !onScreen && !adjust) goTo(c.start! + 0.01);
                }}
              >
                <TimingRow
                  item={c}
                  label={timed ? `#${idx + 1}` : undefined}
                  t={t}
                  fps={fps}
                  inT={inT}
                  outT={outT}
                  adjust={adjust?.target ?? null}
                  busy={shotBusy}
                  onAdjust={startAdjust}
                  onJump={goTo}
                  onChange={(w) => setTiming(c.id, w)}
                  onShot={() => timeToShot(c.id)}
                />
                <textarea
                  rows={2}
                  value={c.text}
                  placeholder={timed ? `What's said from ${fmtTime(c.start!)}…` : "Caption text"}
                  onChange={(e) => updateCaption(c.id, { text: e.target.value })}
                />
                <div className="row wrap">
                  <label title="Size">
                    Size
                    <input
                      type="range"
                      min={0.04}
                      max={0.25}
                      step={0.005}
                      value={c.size}
                      onChange={(e) => updateCaption(c.id, { size: Number(e.target.value) })}
                    />
                  </label>
                  <input type="color" value={c.color} title="Text colour" onChange={(e) => updateCaption(c.id, { color: e.target.value })} />
                  <input type="color" value={c.stroke} title="Outline colour" onChange={(e) => updateCaption(c.id, { stroke: e.target.value })} />
                  <label className="check">
                    <input type="checkbox" checked={c.uppercase} onChange={(e) => updateCaption(c.id, { uppercase: e.target.checked })} />
                    CAPS
                  </label>
                  <button className="link danger" onClick={() => setCaptions((cs) => cs.filter((x) => x.id !== c.id))}>
                    remove
                  </button>
                </div>
              </div>
              );
            })}
          </div>

          )}

          {panel === "stickers" && (
          <div className="card">
            <div className="card-head">
              <h3>Stickers</h3>
              <button onClick={() => setPicking(true)}>+ Add sticker</button>
            </div>
            {layers.length === 0 && (
              <p className="muted small">Put a friend's face (or anything) on the clip. Make stickers from photos; they're saved in your library.</p>
            )}
            {[...new Set(layers.map(groupOf))].map((g, gi, order) => {
              const members = layers.filter((m) => groupOf(m) === g).sort((a, b) => (a.start ?? -1) - (b.start ?? -1));
              const l = members.find((m) => m.id === selected) ?? members.find((m) => m.start != null && isActive(m, t)) ?? members[0];
              const key = l.animate ? keyAt(l, t, fps) : undefined;
              const sorted = [...l.keyframes].sort((a, b) => a.t - b.t);
              const prev = [...sorted].reverse().find((k) => k.t < t - 0.5 / fps);
              const next = sorted.find((k) => k.t > t + 0.5 / fps);
              const onHere = members.some((m) => isActive(m, t));
              return (
                <div
                  key={g}
                  className={`layer-card ${members.some((m) => m.id === selected) ? "selected" : ""} ${members.some((m) => m.start != null && isActive(m, t)) ? "live" : ""}`}
                  onClick={() => !members.some((m) => m.id === selected) && setSelected(l.id)}
                >
                  <div className="row">
                    <img className={`layer-thumb ${l.flip ? "mirrored" : ""}`} src={urls.asset(l.asset)} alt="" />
                    <strong className="layer-name">{l.name}</strong>
                    <span className="spacer" />
                    <button className="small" title="Move up (drawn on top)" disabled={gi === order.length - 1} onClick={() => moveGroupUp(g)}>
                      ↑
                    </button>
                    <button
                      className="link danger small"
                      onClick={() => (members.length < 2 || confirm(`Remove ${l.name} from all ${members.length} places it appears?`)) && setLayers((ls) => ls.filter((x) => groupOf(x) !== g))}
                    >
                      remove
                    </button>
                  </div>
                  <div className="appearances">
                    <span className="muted small">On screen:</span>
                    {members.map((m) => (
                      <span key={m.id} className={`appear ${m.id === l.id ? "on" : ""}`}>
                        <button
                          className="link"
                          title="Edit this appearance (and jump to it)"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelected(m.id);
                            if (m.start != null && !isActive(m, t)) goTo(m.start);
                          }}
                        >
                          {m.start == null || m.end == null ? "whole clip" : `${fmtTime(m.start)}–${fmtTime(m.end)}`}
                        </button>
                        {members.length > 1 && (
                          <button
                            className="link muted"
                            title="Remove just this appearance"
                            onClick={(e) => {
                              e.stopPropagation();
                              setLayers((ls) => ls.filter((x) => x.id !== m.id));
                            }}
                          >
                            ✕
                          </button>
                        )}
                      </span>
                    ))}
                    <button
                      className="small"
                      disabled={onHere || inT == null}
                      title={
                        onHere
                          ? "It's already on screen at the playhead. Move the playhead to another moment (e.g. when the character is back), or narrow this one first (⏱ Only in this shot)."
                          : "Show it again at the playhead (this camera shot), as a separate appearance with its own placement and following"
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        appearAgain(members, l);
                      }}
                    >
                      ＋ again here
                    </button>
                  </div>
                  <TimingRow
                    item={l}
                    t={t}
                    fps={fps}
                    inT={inT}
                    outT={outT}
                    adjust={adjust?.target ?? null}
                    busy={shotBusy}
                    onAdjust={startAdjust}
                    onJump={goTo}
                    onChange={(w) => setTiming(l.id, w)}
                    onShot={() => timeToShot(l.id)}
                  />
                  {(() => {
                    const mine = assetById.get(l.asset);
                    const versions = mine ? assetList.filter((a) => a.group === mine.group).sort((a, b) => a.created - b.created) : [];
                    const kind: StickerKind = mine?.kind ?? "free";
                    return (
                      <>
                        {versions.length >= 2 && (
                          <div className="layer-versions">
                            <span className="muted small">Version:</span>
                            {versions.map((v) => (
                              <button
                                key={v.id}
                                className={`variant-img ${v.id === l.asset ? "current" : ""}`}
                                title={`${v.variant || "original"}${v.id === l.asset ? " (in use)" : ""}`}
                                onClick={() => updateGroup(g, { asset: v.id })}
                              >
                                <img src={urls.asset(v.id)} alt={v.variant} className={l.flip ? "mirrored" : ""} />
                              </button>
                            ))}
                          </div>
                        )}
                        {mine && (
                          <div className="layer-kind">
                            <span className="muted small">Snaps to:</span>
                            <div className="kind-seg inline" role="group" aria-label="Snap kind">
                              {(
                                [
                                  ["free", "Free", "No snapping — place freely"],
                                  ["face", "Face", "Snaps onto detected faces (face-to-face alignment)"],
                                  ["body", "Body", "Snaps onto detected people, fitted to height"],
                                ] as const
                              ).map(([k, label, title]) => (
                                <button
                                  key={k}
                                  className={`kind-btn ${kind === k ? `on kind-${k}` : ""}`}
                                  title={title}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setAssetKind(l.asset, k);
                                  }}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        {l.id === selected && regionsHint && (
                          <div className="snap-hint muted small">Snapping off — {regionsHint}</div>
                        )}
                      </>
                    );
                  })()}
                  <div className="row wrap flips">
                    <button className="small" title="Mirror the sticker so it faces the other way (whole time)" onClick={() => updateLayer(l.id, { flip: !l.flip })}>
                      ⇋ Flip
                    </button>
                    {(() => {
                      const here = (l.flips ?? []).find((f) => Math.abs(f - t) < 0.5 / fps);
                      return here != null ? (
                        <button className="small keyon" title="Remove the turn at the playhead" onClick={() => updateLayer(l.id, { flips: (l.flips ?? []).filter((f) => f !== here) })}>
                          ⇋ turns here · undo
                        </button>
                      ) : (
                        <button
                          className="small"
                          title="From the playhead on, the sticker faces the other way (for when the character turns around)"
                          onClick={() => updateLayer(l.id, { flips: [...(l.flips ?? []), t].sort((a, b) => a - b) })}
                        >
                          ⇋ Turn around from here
                        </button>
                      );
                    })()}
                    {(l.flips ?? []).map((f) => (
                      <span key={f} className="flipchip small">
                        <button className="link" onClick={() => goTo(f)} title="Jump there">
                          turns at {fmtTime(f)}
                        </button>
                        <button className="link muted" title="Remove" onClick={() => updateLayer(l.id, { flips: (l.flips ?? []).filter((x) => x !== f) })}>
                          ✕
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="follow">
                    {tracking?.id === l.id ? (
                      <button className="wide" disabled>
                        <span className="spinner" /> {tracking.label}
                      </button>
                    ) : l.start != null && l.end != null && !isActive(l, t) && aiming !== l.id ? (
                      <div className="follow-here">
                        <span className="small">
                          The playhead is outside this appearance ({fmtTime(l.start)}–{fmtTime(l.end)}).
                          {!onHere && " To show it at the playhead too, use ＋ again here."}
                        </span>
                        <button className="small" onClick={() => goTo(l.start!)}>
                          Jump to it
                        </button>
                      </div>
                    ) : aiming === l.id ? (
                      <div className="row wrap">
                        <span className="follow-on">🎯 Now drag a box around it in the picture</span>
                        <span className="spacer" />
                        <button className="link small" onClick={() => setAiming(null)}>
                          cancel
                        </button>
                      </div>
                    ) : l.tracks?.length ? (
                      (() => {
                        const seg = segmentAt(l, t);
                        const lost = !!seg && !trackAt(seg, t).ok;
                        const n = l.tracks.length;
                        const raw = l.tracks.some((s) => s.raw);
                        const smooth = l.tracks[0].smooth ?? SMOOTH_DEFAULT;
                        return (
                          <>
                            <div className="row wrap">
                              <span className="follow-on" title="It moves, grows and tilts with what it's stuck to. Hatched parts of its timeline bar are where it's hidden: lost, or not followed there. Pause with it selected to see the outline of what it follows.">
                                🎯 Following{n > 1 ? ` (${n} parts)` : ""}
                              </span>
                              <span className="spacer" />
                              <button className="link small" onClick={() => stopFollowing(l)} title="Stop following everywhere; it stays put where it is now">
                                stop following
                              </button>
                            </div>
                            {!seg ? (
                              <div className="follow-here">
                                <span className="small">Not following at the playhead, so it's <b>hidden here</b> (hatched on the timeline).</span>
                                <button className="wide follow-btn" disabled={!gpu?.ok || !!tracking} onClick={() => startAim(l)}>
                                  ＋ Follow it here too…
                                </button>
                              </div>
                            ) : lost ? (
                              <div className="follow-here">
                                <span className="small">Lost it here (covered up, or off screen), so it's <b>hidden</b>.</span>
                                <button className="wide follow-btn" disabled={!gpu?.ok || !!tracking} onClick={() => startAim(l, [lostFrom(seg, t), segHi(seg)])} title="Box it again on this frame; the follow is redone from where it got lost to the end of this part">
                                  ↻ Pick it again from here…
                                </button>
                              </div>
                            ) : (
                              <div className="row wrap">
                                <span className="muted small">Wrong thing, or drifting off?</span>
                                <span className="spacer" />
                                <button className="small" disabled={!gpu?.ok || !!tracking} onClick={() => startAim(l, [t, segHi(seg)])} title="Box it again on this frame; the follow is redone from the playhead on (the part before stays)">
                                  ↻ pick again from here
                                </button>
                              </div>
                            )}
                            {seg && !lost && (() => {
                              const nk = seg.nudges ?? [];
                              const here = nk.find((k) => Math.abs(k.t - t) < 0.5 / fps);
                              const setNudges = (nudges: typeof nk) => updateLayer(l.id, { tracks: l.tracks!.map((s) => (s === seg ? { ...s, nudges } : s)) });
                              return (
                                <div className="row wrap nudges small">
                                  {here ? (
                                    <>
                                      <span className="keyon-text">◆ nudged on this frame</span>
                                      <button className="link small" onClick={() => setNudges(nk.filter((k) => k !== here))}>
                                        undo
                                      </button>
                                    </>
                                  ) : (
                                    <span className="muted">Off a bit? Drag it on any frame to nudge it; it blends between nudges.</span>
                                  )}
                                  {nk.length > 0 && (
                                    <>
                                      <span className="spacer" />
                                      <span className="muted">
                                        {nk.length} nudge{nk.length > 1 ? "s" : ""}
                                      </span>
                                      <button className="link small" onClick={() => setNudges([])}>
                                        clear
                                      </button>
                                    </>
                                  )}
                                </div>
                              );
                            })()}
                            {raw && (
                              <label className="smooth-row small muted" title="Left: follows every little twitch exactly. Right: glides, ignoring jitter (but lags on fast moves).">
                                <span>exact</span>
                                <input
                                  type="range"
                                  min={0}
                                  max={1}
                                  step={0.05}
                                  value={smooth}
                                  onChange={(e) => updateLayer(l.id, { tracks: l.tracks!.map((s) => ({ ...s, smooth: Number(e.target.value) })) })}
                                />
                                <span>smooth</span>
                              </label>
                            )}
                          </>
                        );
                      })()
                    ) : (
                      <>
                        <button
                          className="wide follow-btn"
                          disabled={!gpu?.ok || !!tracking || (inT == null && l.start == null)}
                          onClick={() => startAim(l)}
                          title={`Pick a face/sign/thing in the picture; the sticker moves, grows and tilts along with it${gpu?.ok ? "" : gpu?.configured ? " (the GPU PC isn't answering right now)" : " (needs the GPU worker, see README)"}`}
                        >
                          🎯 Stick it to something…
                        </button>
                        <span className="muted small">
                          {gpu && !gpu.ok
                            ? gpu.configured
                              ? "GPU PC isn't answering, so following is off for now."
                              : "Following needs the GPU worker (see README)."
                            : inT == null && l.start == null
                              ? "Mark the clip first."
                              : followAcross
                                ? "Pause on a frame where it's visible, click this, then box it in the picture. Follows it through the sticker's whole time span."
                                : "Pause on a frame where it's visible, click this, then box it in the picture. Follows it for the rest of this camera shot."}
                        </span>
                      </>
                    )}
                    {gpu?.ok && tracking?.id !== l.id && (
                      <label className="check small muted" title="Off: stop at camera cuts (safest). On: keep going through the sticker's whole time span and pick the thing up again when it comes back, which can grab the wrong thing.">
                        <input type="checkbox" checked={followAcross} onChange={(e) => setFollowAcross(e.target.checked)} />
                        keep following after camera cuts
                      </label>
                    )}
                  </div>
                  {!l.tracks?.length && (
                  <label className="check movetoggle">
                    <input
                      type="checkbox"
                      checked={l.animate}
                      onChange={(e) => {
                        const on = e.target.checked;
                        // turning it off keeps whatever the sticker looks like right now
                        updateLayer(l.id, { animate: on, keyframes: [{ ...baseAt(l, t), t }] });
                      }}
                    />
                    <span>
                      <strong>Moves during the clip</strong>
                      <span className="muted small"> · place it at different moments and it glides between them</span>
                    </span>
                  </label>
                  )}
                  {l.animate && !l.tracks?.length && (
                    <div className="keys">
                      <button className="small" disabled={!prev} onClick={() => prev && goTo(prev.t)} title="Previous keyframe">
                        ‹ key
                      </button>
                      {key ? (
                        <button
                          className="small keyon"
                          disabled={l.keyframes.length < 2}
                          title="Delete the keyframe at the playhead"
                          onClick={() => updateLayer(l.id, { keyframes: l.keyframes.filter((k) => k !== key) })}
                        >
                          ◆ on a keyframe · delete
                        </button>
                      ) : (
                        <button className="small" title="Pin the sticker's current spot at the playhead" onClick={() => changeLayerAt(l.id, {})}>
                          ◇ add keyframe here
                        </button>
                      )}
                      <button className="small" disabled={!next} onClick={() => next && goTo(next.t)} title="Next keyframe">
                        key ›
                      </button>
                      <span className="muted small">{l.keyframes.length} keys</span>
                    </div>
                  )}
                  <label className="opacity">
                    <span className="muted small">Opacity</span>
                    <input type="range" min={0.1} max={1} step={0.05} value={l.opacity} onChange={(e) => updateGroup(g, { opacity: Number(e.target.value) })} />
                  </label>
                </div>
              );
            })}
            {layers.length > 0 && (
              <p className="muted small">Drag on the picture to move · white square resizes · round knob rotates (Shift snaps).</p>
            )}
          </div>

          )}

          {panel === "export" && (
          <div className="card">
            <h3>Export</h3>
            <div className="seg">
              {(["gif", "mp4"] as const).map((f) => (
                <button
                  key={f}
                  className={settings.format === f ? "active" : ""}
                  onClick={() =>
                    setSettings((s) => ({
                      ...s,
                      format: f,
                      width: f === "mp4" ? (s.width < 720 ? 1080 : s.width) : s.width > 800 ? 480 : s.width,
                    }))
                  }
                >
                  {f === "gif" ? "GIF" : "MP4 (YouTube)"}
                </button>
              ))}
            </div>
            <div className="grid2">
              <label>
                Shape
                <select value={settings.aspect} onChange={(e) => setSettings((s) => ({ ...s, aspect: e.target.value as ExportSettings["aspect"] }))}>
                  <option value="source">Original</option>
                  <option value="1:1">Square 1:1</option>
                  <option value="9:16">Vertical 9:16 (Shorts)</option>
                  <option value="16:9">Wide 16:9</option>
                  <option value="4:3">Classic 4:3</option>
                </select>
              </label>
              <label>
                Width
                <select value={settings.width} onChange={(e) => setSettings((s) => ({ ...s, width: Number(e.target.value) }))}>
                  {(settings.format === "gif" ? GIF_WIDTHS : MP4_WIDTHS).map((w) => (
                    <option key={w} value={w}>
                      {w}px
                    </option>
                  ))}
                </select>
              </label>
              {settings.format === "gif" && (
                <>
                  <label>
                    Frame rate
                    <select value={settings.fps} onChange={(e) => setSettings((s) => ({ ...s, fps: Number(e.target.value) }))}>
                      {[8, 10, 12, 15, 20, 24].map((f) => (
                        <option key={f} value={f}>
                          {f} fps
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Quality {settings.quality}
                    <input
                      type="range"
                      min={40}
                      max={100}
                      value={settings.quality}
                      onChange={(e) => setSettings((s) => ({ ...s, quality: Number(e.target.value) }))}
                    />
                  </label>
                </>
              )}
            </div>
            {(crop.w < 1 || crop.h < 1) && (
              <label className="block">
                Crop position
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={settings.crop_pos}
                  onChange={(e) => setSettings((s) => ({ ...s, crop_pos: Number(e.target.value) }))}
                />
              </label>
            )}
            <p className="muted small">
              Output {outW}×{outH}
              {settings.format === "gif" && clipLen > 0 && ` · ${Math.round(clipLen * settings.fps)} frames`}
              {settings.format === "mp4" && " · with audio"}
            </p>
            <label className="check small" title="Private exports only show up in your own Exports list (and the link only works for you)">
              <input type="checkbox" checked={!!settings.private} onChange={(e) => setSettings((s) => ({ ...s, private: e.target.checked }))} />
              🔒 Only I can see this export
            </label>
            <button
              className="primary wide"
              disabled={inT == null || outT == null || job?.status === "running" || job?.status === "queued"}
              onClick={startExport}
            >
              {job?.status === "running" || job?.status === "queued"
                ? `${job.stage || "Queued"}… ${Math.round(job.progress * 100)}%`
                : inT == null || outT == null
                  ? "Mark a start and end first"
                  : `Export ${settings.format.toUpperCase()}`}
            </button>
            {(job?.status === "running" || job?.status === "queued") && (
              <div className="progress">
                <div style={{ width: `${job.progress * 100}%` }} />
              </div>
            )}
            {job?.status === "error" && <div className="error small">{job.error}</div>}
            {job?.status === "done" && job.result && (
              <div className="result">
                {job.result.format === "gif" ? (
                  <img src={urls.exportFile(job.result.id)} alt={job.result.name} onLoad={revealDownload} />
                ) : (
                  <video
                    src={urls.exportFile(job.result.id)}
                    controls
                    loop
                    autoPlay
                    muted
                    playsInline
                    onLoadedMetadata={revealDownload}
                  />
                )}
                <div className="row">
                  <a className="button primary" href={urls.exportFile(job.result.id, true)}>
                    Download ({fmtBytes(job.result.size)})
                  </a>
                  <a className="button" href="#/exports">
                    All exports
                  </a>
                </div>
              </div>
            )}
          </div>
          )}
        </aside>
      </div>
    </div>
  );
}

/** Export form of a sticker. Followed stickers become plain keyframed layers sampled at the
 *  tracking rate, split into pieces wherever the object was lost (so the server needs no
 *  tracking logic and the export matches the preview exactly). */
function bakeLayer(layer: Layer, crop: Crop, inT: number, outT: number) {
  const { id: _id, name: _name, group: _group, track: _track, tracks, ...rest } = layer;
  if (!tracks?.length) return [rest];
  const ws = layer.start ?? inT;
  const we = layer.end ?? outT;
  const step = 1 / Math.max(...tracks.map((s) => s.fps));
  const ts: number[] = [];
  for (let x = ws; x < we - 1e-4; x += step) ts.push(x);
  const vis = ts.map((x) => layerVisible(layer, x));
  const out: (typeof rest)[] = [];
  for (let a = 0; a < ts.length; a++) {
    if (!vis[a]) continue;
    let b = a;
    while (b + 1 < ts.length && vis[b + 1]) b++;
    const end = b + 1 < ts.length ? ts[b + 1] : we;
    const keyframes = [...ts.slice(a, b + 1), end].map((x) => ({ ...transformAt(layer, x, crop), t: x }));
    out.push({ ...rest, animate: true, keyframes, start: ts[a], end });
    a = b;
  }
  return out;
}
