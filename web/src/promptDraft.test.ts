import { describe, expect, it } from "vitest";
import type { ExportSettings, PromptPlan } from "./api";
import { href, parseRoute } from "./App";
import {
  applyPromptSettings,
  captionsFromPlan,
  clearPromptDraft,
  getPromptDraft,
  initialPanelForPlan,
  planBadges,
  savePromptDraft,
} from "./promptDraft";

const BASE_SETTINGS: ExportSettings = {
  format: "gif",
  width: 480,
  fps: 15,
  aspect: "source",
  crop_pos: 0.5,
  quality: 90,
};

function makePlan(overrides: Partial<PromptPlan> = {}): PromptPlan {
  return {
    prompt: "make a gif from 14:03 to 14:12 of Simpsons Kamp Krusty with subtitles",
    query: "Simpsons Kamp Krusty",
    source: {
      kind: "episode",
      path: "TV/The Simpsons/Season 4/The Simpsons - S04E01 - Kamp Krusty.mkv",
      title: "Kamp Krusty",
      show: "The Simpsons",
      library: "TV",
      season: 4,
      episode: 1,
    },
    ambiguous: false,
    candidates: [],
    start: 843,
    end: 852,
    format: "gif",
    aspect: null,
    captions: [],
    auto_captions: true,
    gpu_ok: false,
    warnings: [],
    summary: "S04E01 Kamp Krusty · 14:03–14:12 · GIF · auto-captions (GPU offline)",
    ...overrides,
  };
}

describe("promptDraft helpers", () => {
  it("stashes, reads, and clears a pending prompt plan", () => {
    const plan = makePlan();
    const id = savePromptDraft(plan);
    expect(getPromptDraft(id)).toEqual(plan);
    clearPromptDraft(id);
    expect(getPromptDraft(id)).toBeNull();
  });

  it("merges format and aspect with sensible default widths", () => {
    const mp4 = applyPromptSettings(BASE_SETTINGS, makePlan({ format: "mp4", aspect: "9:16" }));
    expect(mp4.format).toBe("mp4");
    expect(mp4.width).toBe(1080);
    expect(mp4.aspect).toBe("9:16");

    const gif = applyPromptSettings({ ...BASE_SETTINGS, format: "mp4", width: 1080 }, makePlan({ format: "gif", aspect: "1:1" }));
    expect(gif.format).toBe("gif");
    expect(gif.width).toBe(480);
    expect(gif.aspect).toBe("1:1");
  });

  it("creates top and bottom captions from explicit prompt captions", () => {
    const caps = captionsFromPlan(
      makePlan({
        captions: [
          { text: "TOP LINE", position: "top" },
          { text: "BOTTOM LINE", position: "bottom" },
        ],
      }),
    );
    expect(caps).toHaveLength(2);
    expect(caps[0].text).toBe("TOP LINE");
    expect(caps[0].y).toBeCloseTo(0.12);
    expect(caps[1].text).toBe("BOTTOM LINE");
    expect(caps[1].y).toBeCloseTo(0.86);
  });

  it("picks the right Editor tab and renders concise badges", () => {
    expect(initialPanelForPlan(makePlan({ auto_captions: true, format: "gif" }))).toBe("captions");
    expect(initialPanelForPlan(makePlan({ auto_captions: false, captions: [{ text: "hi", position: "bottom" }] }))).toBe("captions");
    expect(initialPanelForPlan(makePlan({ auto_captions: false, captions: [], format: "mp4", aspect: "1:1" }))).toBe("export");

    expect(planBadges(makePlan({ aspect: "1:1" }))).toEqual([
      "14:03–14:12",
      "GIF",
      "1:1",
      "Auto-captions (GPU offline)",
    ]);
    expect(
      planBadges(
        makePlan({
          auto_captions: false,
          captions: [{ text: "hello", position: "bottom" }],
          format: "mp4",
        }),
      ),
    ).toEqual(["14:03–14:12", "MP4", '"hello"']);
  });

  it("preserves Frinkiac moment metadata in stashed prompt plans", () => {
    const plan = makePlan({
      prompt: 'steamed hams gif saying "me at 2am"',
      query: "steamed hams",
      search_source: "frinkiac",
      frinkiac_query: "steamed hams",
      frinkiac_seasons: "S2–S9",
      start: 588.71,
      end: 596.76,
      auto_captions: false,
      captions: [{ text: "me at 2am", position: "bottom" }],
      candidates: [
        {
          kind: "episode",
          path: "TV/The Simpsons/Season 7/The Simpsons - S07E21 - 22 Short Films About Springfield.mkv",
          title: "22 Short Films About Springfield",
          show: "The Simpsons",
          library: "TV",
          season: 7,
          episode: 21,
          moment: {
            episode: "S07E21",
            timestamp_ms: 593468,
            timestamp: 593.468,
            quote: "- For steamed hams. - Yes.",
            thumb_url: "https://frinkiac.com/img/S07E21/593468/medium.jpg",
          },
        },
      ],
    });
    const id = savePromptDraft(plan);
    expect(getPromptDraft(id)).toEqual(plan);
    expect(planBadges(plan)).toEqual(["9:48–9:56", "GIF", '"me at 2am"']);
    clearPromptDraft(id);
  });
});

describe("edit route prompt param", () => {
  it("round-trips prompt token alongside t/in/out/panel in the URL hash", () => {
    const url = href({
      name: "edit",
      path: "TV/The Simpsons/Season 4/Kamp Krusty.mkv",
      t: 843,
      in: 843,
      out: 852,
      panel: "captions",
      prompt: "abc123",
    });
    const parsed = parseRoute(url);
    expect(parsed).toEqual({
      name: "edit",
      path: "TV/The Simpsons/Season 4/Kamp Krusty.mkv",
      t: 843,
      in: 843,
      out: 852,
      panel: "captions",
      from: undefined,
      prompt: "abc123",
    });
  });
});
