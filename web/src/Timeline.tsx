import { useLayoutEffect, useRef, useState } from "react";
import { fmtTime, sameTarget, urls, type AdjustTarget, type Caption, type MediaInfo } from "./api";

export type View = { start: number; end: number };

type Props = {
  info: MediaInfo;
  t: number;
  inT: number | null;
  outT: number | null;
  view: View;
  shots: number[];
  setView: (v: View) => void;
  onSeek: (t: number) => void;
  onSetIn: (t: number) => void;
  onSetOut: (t: number) => void;
  captions: Caption[];
  /** stickers with a time window get their own lane */
  stickers: { id: string; group?: string; name: string; asset: string; start?: number | null; end?: number | null; hidden?: [number, number][] }[];
  selectedCaption: string | null;
  onSelectCaption: (id: string) => void;
  onCaptionTime: (id: string, start: number, end: number) => void;
  adjusting: AdjustTarget | null;
  /** click (without dragging) on a flag or caption edge: grab it for adjusting */
  onPickPoint: (target: AdjustTarget) => void;
  /** keyframe times of the selected sticker */
  keys: number[];
  onKeyClick: (t: number) => void;
};

const STRIP_H = 64;
const MIN_SPAN = 2;
const TICK_STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

export function clampView(v: View, duration: number): View {
  let span = Math.min(duration, Math.max(MIN_SPAN, v.end - v.start));
  let start = Math.min(Math.max(0, v.start), duration - span);
  if (!isFinite(start)) start = 0;
  span = Math.min(span, duration);
  return { start, end: start + span };
}

export default function Timeline(props: Props) {
  const { info, t, inT, outT, view, shots, setView, onSeek, onSetIn, onSetOut, captions, selectedCaption } = props;
  const timed: { id: string; start?: number | null; end?: number | null }[] = [...captions, ...props.stickers];
  const stripRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);

  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    // React's wheel listener is passive; stop the page scrolling while zooming the strip.
    const stop = (e: WheelEvent) => e.preventDefault();
    el.addEventListener("wheel", stop, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("wheel", stop);
    };
  }, []);

  const D = info.duration;
  const lay = info.thumbs;
  const span = view.end - view.start;
  const pps = width / span;
  const x = (time: number) => (time - view.start) * pps;
  const timeAt = (clientX: number) => {
    const r = stripRef.current!.getBoundingClientRect();
    return Math.min(D, Math.max(0, view.start + (clientX - r.left) / pps));
  };

  // ---- thumbnails on an absolute time grid so they don't shimmer while panning
  const slotW = Math.round((STRIP_H * lay.thumbW) / lay.thumbH);
  const slotDur = slotW / pps;
  const firstSlot = Math.floor(view.start / slotDur);
  const lastSlot = Math.ceil(view.end / slotDur);
  const slots = [];
  for (let s = firstSlot; s <= lastSlot; s++) {
    const mid = (s + 0.5) * slotDur;
    if (s * slotDur > D) break;
    const i = Math.min(lay.count - 1, Math.max(0, Math.floor(mid / lay.interval)));
    const k = Math.floor(i / lay.perTile);
    const j = i % lay.perTile;
    slots.push(
      <div
        key={s}
        className="slot"
        style={{
          left: x(s * slotDur),
          width: slotW,
          backgroundImage: `url(${urls.tile(info.path, k)})`,
          backgroundSize: `${lay.cols * slotW}px ${lay.rows * STRIP_H}px`,
          backgroundPosition: `${-(j % lay.cols) * slotW}px ${-Math.floor(j / lay.cols) * STRIP_H}px`,
        }}
      />,
    );
  }

  // ---- ruler
  const step = TICK_STEPS.find((s) => s * pps >= 90) ?? 3600;
  const ticks = [];
  for (let tt = Math.ceil(view.start / step) * step; tt <= view.end; tt += step) {
    ticks.push(
      <div key={tt} className="tick" style={{ left: x(tt) }}>
        <span>{fmtTime(tt, step < 1)}</span>
      </div>,
    );
  }

  // ---- interactions
  const drag = useRef<null | {
    kind: "seek" | "in" | "out" | "pan" | "cap";
    x0: number;
    v0: View;
    id?: string;
    edge?: "start" | "end";
    moved?: boolean;
  }>(null);

  const snap = (time: number) => {
    const cands = [...shots, t, ...(inT != null ? [inT] : []), ...(outT != null ? [outT] : [])];
    for (const c of timed) if (c.start != null && c.end != null) cands.push(c.start, c.end);
    let best = time;
    let bestD = 8 / pps;
    for (const c of cands) {
      const d = Math.abs(c - time);
      if (d < bestD) {
        best = c;
        bestD = d;
      }
    }
    return best;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const el = e.target as HTMLElement;
    if (el.dataset.key) {
      props.onKeyClick(Number(el.dataset.key));
      drag.current = null;
      return;
    }
    if (el.dataset.cap) {
      const id = el.dataset.cap;
      props.onSelectCaption(id);
      if (el.dataset.edge) {
        drag.current = { kind: "cap", x0: e.clientX, v0: view, id, edge: el.dataset.edge as "start" | "end" };
      } else {
        const c = timed.find((x) => x.id === id);
        if (c?.start != null) onSeek(c.start + 0.01);
        drag.current = null;
        return;
      }
    } else if (e.button === 1 || e.altKey) {
      drag.current = { kind: "pan", x0: e.clientX, v0: view };
    } else {
      const handle = (e.target as HTMLElement).dataset.handle as "in" | "out" | undefined;
      drag.current = { kind: handle ?? "seek", x0: e.clientX, v0: view };
      if (!handle) onSeek(timeAt(e.clientX));
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (!d.moved && Math.abs(e.clientX - d.x0) < 4 && d.kind !== "seek" && d.kind !== "pan") return;
    d.moved = true;
    if (d.kind === "pan") {
      const dt = (d.x0 - e.clientX) / pps;
      setView(clampView({ start: d.v0.start + dt, end: d.v0.end + dt }, D));
    } else if (d.kind === "cap") {
      const c = timed.find((x) => x.id === d.id);
      if (!c || c.start == null || c.end == null) return;
      const at = snap(timeAt(e.clientX));
      if (d.edge === "start") props.onCaptionTime(c.id, Math.min(at, c.end - 0.1), c.end);
      else props.onCaptionTime(c.id, c.start, Math.max(at, c.start + 0.1));
    } else if (d.kind === "seek") onSeek(timeAt(e.clientX));
    else if (d.kind === "in") onSetIn(snap(timeAt(e.clientX)));
    else onSetOut(snap(timeAt(e.clientX)));
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.moved) return;
    if (d.kind === "in" || d.kind === "out") props.onPickPoint({ kind: d.kind });
    else if (d.kind === "cap" && d.id && d.edge) props.onPickPoint({ kind: "cap", id: d.id, edge: d.edge });
  };

  const onWheel = (e: React.WheelEvent) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
      const dt = ((e.shiftKey ? e.deltaY : e.deltaX) / width) * span;
      setView(clampView({ start: view.start + dt, end: view.end + dt }, D));
      return;
    }
    const at = timeAt(e.clientX);
    const factor = Math.exp(e.deltaY * 0.0015);
    const newSpan = Math.min(D, Math.max(MIN_SPAN, span * factor));
    const frac = (at - view.start) / span;
    setView(clampView({ start: at - frac * newSpan, end: at - frac * newSpan + newSpan }, D));
  };

  // ---- overview (whole file)
  const ov = (time: number) => `${(time / D) * 100}%`;
  const overviewDrag = useRef(false);
  const overviewSeek = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const tt = Math.min(D, Math.max(0, ((e.clientX - r.left) / r.width) * D));
    setView(clampView({ start: tt - span / 2, end: tt + span / 2 }, D));
    onSeek(tt);
  };

  const hasClip = inT != null && outT != null;
  return (
    <div className="timeline">
      <div
        className="overview"
        onPointerDown={(e) => {
          overviewDrag.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          overviewSeek(e);
        }}
        onPointerMove={(e) => overviewDrag.current && overviewSeek(e)}
        onPointerUp={() => (overviewDrag.current = false)}
      >
        {hasClip && <div className="ov-clip" style={{ left: ov(inT!), width: ov(outT! - inT!) }} />}
        <div className="ov-view" style={{ left: ov(view.start), width: ov(span) }} />
        <div className="ov-head" style={{ left: ov(t) }} />
      </div>

      <div
        ref={stripRef}
        className="strip"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onWheel={onWheel}
      >
        <div className="ruler">{ticks}</div>
        <div className="thumbs" style={{ height: STRIP_H }}>
          {slots}
        </div>
        {props.keys.length > 0 && (
          <div className="keylane">
            {props.keys
              .filter((k) => k >= view.start && k <= view.end)
              .map((k) => (
                <span key={k} data-key={k} className={`diamond ${Math.abs(k - t) < 0.02 ? "on" : ""}`} style={{ left: x(k) }} title={`Keyframe at ${fmtTime(k)}`} />
              ))}
          </div>
        )}
        {[...new Set(props.stickers.filter((s) => s.start != null && s.end != null).map((s) => s.group ?? s.id))].map((g) => (
          // one row per sticker; all of its appearances sit on that row
          <div key={g} className="caplane stickerlane">
            {props.stickers
              .filter((s) => (s.group ?? s.id) === g && s.start != null && s.end != null && s.end > view.start && s.start < view.end)
              .map((s) => (
                <div
                  key={s.id}
                  data-cap={s.id}
                  className={`capblock sticker ${s.id === selectedCaption ? "sel" : ""} ${t >= s.start! && t < s.end! ? "live" : ""}`}
                  style={{ left: x(s.start!), width: Math.max(4, (s.end! - s.start!) * pps) }}
                  title={s.hidden?.length ? `${s.name} · hatched = hidden there (lost it, or not following there)` : s.name}
                >
                  {s.hidden?.map(([a, b]) => (
                    <span key={a} className="lostspan" style={{ left: (a - s.start!) * pps, width: Math.max(2, (b - a) * pps) }} />
                  ))}
                  <span
                    data-cap={s.id}
                    data-edge="start"
                    className={`capedge l ${sameTarget(props.adjusting, { kind: "cap", id: s.id, edge: "start" }) ? "adjusting" : ""}`}
                    title="Drag to retime, or click to adjust with the playhead"
                  />
                  <img data-cap={s.id} src={urls.asset(s.asset)} alt="" className="lanethumb" />
                  <span data-cap={s.id} className="captext">
                    {s.name}
                  </span>
                  <span
                    data-cap={s.id}
                    data-edge="end"
                    className={`capedge r ${sameTarget(props.adjusting, { kind: "cap", id: s.id, edge: "end" }) ? "adjusting" : ""}`}
                    title="Drag to retime, or click to adjust with the playhead"
                  />
                </div>
              ))}
          </div>
        ))}
        <div className="caplane">
          {captions
            .filter((c) => c.start != null && c.end != null && c.end > view.start && c.start < view.end)
            .map((c, i) => (
              <div
                key={c.id}
                data-cap={c.id}
                className={`capblock c${i % 4} ${c.id === selectedCaption ? "sel" : ""} ${t >= c.start! && t < c.end! ? "live" : ""}`}
                style={{ left: x(c.start!), width: Math.max(4, (c.end! - c.start!) * pps) }}
                title={c.text || "(empty caption)"}
              >
                <span
                  data-cap={c.id}
                  data-edge="start"
                  className={`capedge l ${sameTarget(props.adjusting, { kind: "cap", id: c.id, edge: "start" }) ? "adjusting" : ""}`}
                  title="Drag to retime, or click to adjust with the playhead"
                />
                <span data-cap={c.id} className="captext">
                  {c.text || "…"}
                </span>
                <span
                  data-cap={c.id}
                  data-edge="end"
                  className={`capedge r ${sameTarget(props.adjusting, { kind: "cap", id: c.id, edge: "end" }) ? "adjusting" : ""}`}
                  title="Drag to retime, or click to adjust with the playhead"
                />
              </div>
            ))}
        </div>
        {shots
          .filter((s) => s >= view.start && s <= view.end)
          .map((s) => (
            <div key={s} className="shot" style={{ left: x(s) }} />
          ))}
        {hasClip && <div className="clip" style={{ left: x(inT!), width: (outT! - inT!) * pps }} />}
        {inT != null && (
          <div
            className={`flag in ${props.adjusting?.kind === "in" ? "adjusting" : ""}`}
            data-handle="in"
            style={{ left: x(inT) }}
            title="Start flag: drag it, or click to adjust with the playhead"
          >
            <span data-handle="in">START ⚑</span>
          </div>
        )}
        {outT != null && (
          <div
            className={`flag out ${props.adjusting?.kind === "out" ? "adjusting" : ""}`}
            data-handle="out"
            style={{ left: x(outT) }}
            title="End flag: drag it, or click to adjust with the playhead"
          >
            <span data-handle="out">⚑ END</span>
          </div>
        )}
        <div className="playhead" style={{ left: x(t) }} />
      </div>
    </div>
  );
}
