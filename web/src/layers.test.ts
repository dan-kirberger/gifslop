import { describe, expect, it } from "vitest";
import type { Keyframe, Layer, Track, TrackFrame } from "./api";
import {
  baseAt,
  findSnapTarget,
  flipAt,
  hiddenSpans,
  hitRegion,
  insertTrack,
  layerVisible,
  normalizeLayer,
  placeKeys,
  segHi,
  segLo,
  segmentAt,
  snapTransform,
  stickerAnchor,
  trackFrames,
  transformAt,
  untrack,
  withPlacement,
  type Crop,
} from "./layers";

const FULL: Crop = { x: 0, y: 0, w: 1, h: 1, aspect: 4 / 3 };
const SQUARE: Crop = { x: 0.125, y: 0, w: 0.75, h: 1, aspect: 1 };
const kf = (t: number, x = 0.5, y = 0.5, scale = 0.3, rotation = 0): Keyframe => ({ t, x, y, scale, rotation });

/** An object drifting right, growing and tilting: frame i at start + i/fps. */
function track(start: number, n: number, opts: Partial<Track> = {}, frame?: (i: number) => Partial<TrackFrame>): Track {
  const frames = Array.from({ length: n }, (_, i) => ({
    x: 0.4 + i * 0.01,
    y: 0.5,
    s: 0.2 * (1 + i * 0.02),
    r: i * 0.5,
    ok: true,
    b: [0.3, 0.3, 0.5, 0.6],
    ...frame?.(i),
  }));
  return { start, fps: 10, ref_t: start, frames, coverage: 1, crop: FULL, place: kf(start, 0.5, 0.4), ...opts };
}

const layer = (extra: Partial<Layer> = {}): Layer => ({
  id: "L",
  asset: "a",
  name: "pal",
  keyframes: [kf(0)],
  animate: false,
  flip: false,
  opacity: 1,
  ...extra,
});

const close = (a: Keyframe, b: Keyframe) => {
  for (const k of ["x", "y", "scale", "rotation"] as const) expect(a[k]).toBeCloseTo(b[k], 9);
};

describe("keyframes and flips", () => {
  it("interpolates animated keyframes linearly and holds past the ends", () => {
    const l = layer({ animate: true, keyframes: [kf(0, 0, 0), kf(2, 1, 1)] });
    expect(baseAt(l, 1).x).toBeCloseTo(0.5);
    expect(baseAt(l, -1).x).toBe(0);
    expect(baseAt(l, 9).x).toBe(1);
  });

  it("toggles facing at every turn", () => {
    const l = layer({ flips: [1, 2] });
    expect([0.5, 1, 1.5, 2.5].map((t) => flipAt(l, t))).toEqual([false, true, true, false]);
  });
});

describe("following", () => {
  it("rides on the object and the inverse puts it back where it was shown", () => {
    const l = layer({ tracks: [track(10, 20)] });
    const shown = transformAt(l, 11, FULL);
    expect(shown.x).not.toBeCloseTo(0.5); // it moved with the object
    expect(shown.scale).toBeGreaterThan(0.3); // and grew with it
    const seg = segmentAt(l, 11)!;
    const placed = untrack(seg, 11, FULL, shown);
    close({ ...placed, t: 0 }, { ...kf(0, 0.5, 0.4), t: 0 });
  });

  it("keeps the sticker on the object when the output crop changes", () => {
    const l = layer({ tracks: [track(10, 20)] });
    const a = transformAt(l, 11, FULL);
    const b = transformAt(l, 11, SQUARE);
    // same point of the source frame either way
    expect(SQUARE.x + b.x * SQUARE.w).toBeCloseTo(FULL.x + a.x * FULL.w, 9);
    expect(b.y).toBeCloseTo(a.y, 9);
  });

  it("hides where the object is lost and outside every follow", () => {
    const l = layer({ tracks: [track(10, 20, {}, (i) => ({ ok: i < 5 || i > 8 }))] });
    expect(layerVisible(l, 10.2)).toBe(true);
    expect(layerVisible(l, 10.65)).toBe(false);
    expect(layerVisible(l, 9)).toBe(false);
    const spans = hiddenSpans(l, 10, 13, 10);
    expect(spans[0][0]).toBeCloseTo(10.5, 6);
    expect(spans[0][1]).toBeCloseTo(10.9, 6);
    expect(spans.at(-1)![1]).toBe(13); // after the follow ends
  });

  it("a new follow takes over only the stretch it covers", () => {
    const old = track(10, 30); // 10 .. 13
    const fresh = track(11, 10); // redo 11 .. 12
    const ts = insertTrack([old], fresh, 11, 12);
    expect(ts.map((s) => [segLo(s), segHi(s)])).toEqual([
      [old.start - 0.05, 11],
      [11, 12],
      [12, 13],
    ]);
    const l = layer({ tracks: ts });
    expect(segmentAt(l, 11.5)!.start).toBe(11);
    expect(segmentAt(l, 12.5)!.start).toBe(10);
  });

  it("nudges blend between the pick and the nudged frame", () => {
    let seg = track(10, 30, {}, () => ({ x: 0.5, s: 0.2, r: 0 })); // object standing still
    seg = withPlacement(seg, 12, kf(12, 0.7, 0.4), 10);
    expect(placeKeys(seg).map((k) => k.t)).toEqual([10, 12]);
    const l = layer({ tracks: [seg] });
    expect(transformAt(l, 10, FULL).x).toBeCloseTo(0.5, 9);
    expect(transformAt(l, 11, FULL).x).toBeCloseTo(0.6, 9);
    expect(transformAt(l, 12.5, FULL).x).toBeCloseTo(0.7, 9);
    // dragging on the pick frame moves the pick, not a nudge
    const moved = withPlacement(seg, 10.01, kf(10, 0.45, 0.4), 10);
    expect(moved.nudges).toHaveLength(1);
    expect(moved.place!.x).toBe(0.45);
  });

  it("smoothing reduces jitter, more so further right, and never crosses a gap", () => {
    const jitter = (i: number) => ({ x: 0.5 + (i % 2 ? 0.02 : -0.02) });
    const tr = track(0, 40, { raw: true }, (i) => ({ ...jitter(i), ok: i !== 20 }));
    const spread = (level: number) => {
      const f = trackFrames({ ...tr, smooth: level });
      return Math.max(...f.slice(2, 18).map((v) => Math.abs(v.x - 0.5)));
    };
    expect(spread(0)).toBeCloseTo(0.02, 9);
    expect(spread(0.25)).toBeLessThan(0.005);
    expect(spread(1)).toBeLessThan(0.005);
    expect(trackFrames({ ...tr, smooth: 1 })[20].ok).toBe(false);
  });
});

describe("old saves", () => {
  it("moves a single legacy follow into tracks with its placement", () => {
    const legacy = track(5, 10, { place: undefined });
    const l = normalizeLayer(layer({ keyframes: [kf(5, 0.2, 0.3)], track: legacy }));
    expect(l.track).toBeUndefined();
    expect(l.tracks).toHaveLength(1);
    expect(l.tracks![0].place!.x).toBe(0.2);
  });
});

describe("region snapping", () => {
  const regions = {
    faces: [
      { box: [0.2, 0.15, 0.35, 0.4] as [number, number, number, number], score: 0.95 },
      { box: [0.65, 0.2, 0.8, 0.42] as [number, number, number, number], score: 0.9 },
    ],
    people: [{ box: [0.15, 0.12, 0.42, 0.92] as [number, number, number, number], score: 0.92 }],
  };

  it("never snaps free stickers and picks the nearest matching region for face/body", () => {
    expect(findSnapTarget({ x: 0.275, y: 0.275 }, "free", regions, FULL)).toBeNull();
    const faceHit = findSnapTarget({ x: 0.28, y: 0.28 }, "face", regions, FULL);
    expect(faceHit?.kind).toBe("face");
    expect(faceHit?.box).toEqual(regions.faces[0].box);

    const far = findSnapTarget({ x: 0.95, y: 0.95 }, "face", regions, FULL);
    expect(far).toBeNull();

    const bodyHit = findSnapTarget({ x: 0.3, y: 0.55 }, "body", regions, FULL);
    expect(bodyHit?.kind).toBe("body");
    expect(bodyHit?.box).toEqual(regions.people[0].box);

    expect(hitRegion(275, 275, 1000, 1000, "face", regions, FULL)?.box).toEqual(regions.faces[0].box);
    expect(hitRegion(275, 275, 1000, 1000, "free", regions, FULL)).toBeNull();
  });

  it("aligns a face sticker's internal face_box (including flipped) onto the target face", () => {
    const target = { kind: "face" as const, box: [0.2, 0.15, 0.35, 0.4] as [number, number, number, number], score: 0.95 };
    // Sticker with hair/neck so face sits off-centre: x in [0.1, 0.7], y in [0.1, 0.6]
    const faceBox = [0.1, 0.1, 0.7, 0.6];
    const placed = snapTransform(target, FULL, 0.8, { faceBox, flipped: false, rotation: 0 });
    const anchor = stickerAnchor({ ...placed, rotation: 0 }, 0.8, FULL, "face", faceBox, false);
    expect(anchor.x).toBeCloseTo(0.275, 6);
    expect(anchor.y).toBeCloseTo(0.275, 6);
    // Sticker face height covers target face height (0.25)
    expect(placed.scale * (faceBox[3] - faceBox[1])).toBeGreaterThanOrEqual(0.25);

    // Flipped mirrors face_box horizontally, so anchor still lands on the target face centre
    const placedFlip = snapTransform(target, FULL, 0.8, { faceBox, flipped: true, rotation: 15 });
    const anchorFlip = stickerAnchor({ ...placedFlip, rotation: 15 }, 0.8, FULL, "face", faceBox, true);
    expect(anchorFlip.x).toBeCloseTo(0.275, 6);
    expect(anchorFlip.y).toBeCloseTo(0.275, 6);
    expect(placedFlip.x).not.toBeCloseTo(placed.x, 3);
  });

  it("fits a body sticker to the person's height and accounts for output crop", () => {
    const target = { kind: "body" as const, box: [0.2, 0.1, 0.5, 0.9] as [number, number, number, number], score: 0.9 };
    const placed = snapTransform(target, SQUARE, 0.6);
    // Person box height is 0.8 in full frame, SQUARE has h=1 -> scale = 0.8
    expect(placed.scale).toBeCloseTo(0.8, 6);
    // Source centre x=0.35 -> in SQUARE (x=0.125, w=0.75): (0.35 - 0.125) / 0.75 = 0.3
    expect(placed.x).toBeCloseTo(0.3, 6);
    expect(placed.y).toBeCloseTo(0.5, 6);
  });

  it("snapping while a follow is active goes through untrack() and stays attached to the tracked object", () => {
    const tr = track(10, 20);
    const l = layer({ tracks: [tr] });
    const tSnap = 11.0;
    const target = { kind: "face" as const, box: [0.45, 0.25, 0.6, 0.45] as [number, number, number, number], score: 0.95 };
    const snapped = snapTransform(target, FULL, 0.8, { faceBox: [0.15, 0.15, 0.85, 0.75] });
    const seg = segmentAt(l, tSnap)!;
    const cur = transformAt(l, tSnap, FULL);
    const placed = untrack(seg, tSnap, FULL, { ...cur, ...snapped });
    const updated = layer({ tracks: [withPlacement(seg, tSnap, placed, 10)] });
    const shownNow = transformAt(updated, tSnap, FULL);
    expect(shownNow.x).toBeCloseTo(snapped.x, 6);
    expect(shownNow.y).toBeCloseTo(snapped.y, 6);
    expect(shownNow.scale).toBeCloseTo(snapped.scale, 6);
    // And on a later frame it continues moving with the tracked object
    const shownLater = transformAt(updated, 11.5, FULL);
    expect(shownLater.x).toBeGreaterThan(shownNow.x);
  });
});
