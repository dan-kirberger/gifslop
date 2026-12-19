// Mirrors server/gifslop/render.py caption layout so the preview matches the export.
import type { Caption } from "./api";

export const LINE_HEIGHT = 1.1;
export const MAX_WIDTH = 0.92;
export const FONT_FAMILY = "Anton";

let fontReady: Promise<void> | null = null;
export function loadCaptionFont(): Promise<void> {
  if (!fontReady) {
    const face = new FontFace(FONT_FAMILY, "url(/api/fonts/anton.ttf)");
    fontReady = face
      .load()
      .then((f) => {
        document.fonts.add(f);
      })
      .catch(() => undefined);
  }
  return fontReady;
}

function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let cur = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const trial = cur ? `${cur} ${word}` : word;
      if (cur && ctx.measureText(trial).width > maxW) {
        lines.push(cur);
        cur = word;
      } else {
        cur = trial;
      }
    }
    lines.push(cur);
  }
  return lines;
}

export type CaptionBox = { id: string; x: number; y: number; w: number; h: number };

/** Draw captions into a w x h output frame. Returns hit boxes (in the same pixel space). */
export function drawCaptions(
  ctx: CanvasRenderingContext2D,
  captions: Caption[],
  w: number,
  h: number,
  selectedId?: string | null,
): CaptionBox[] {
  const boxes: CaptionBox[] = [];
  for (const c of captions) {
    const text = c.uppercase ? c.text.toUpperCase() : c.text;
    if (!text.trim()) continue;
    const px = Math.max(8, Math.round(c.size * h));
    const stroke = Math.max(1, Math.round(px * 0.07));
    ctx.font = `${px}px ${FONT_FAMILY}, Impact, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.miterLimit = 2;
    const lines = wrap(ctx, text, w * MAX_WIDTH);
    const lh = px * LINE_HEIGHT;
    let maxLineW = 0;
    lines.forEach((line, i) => {
      const cy = c.y * h + (i - (lines.length - 1) / 2) * lh;
      ctx.lineWidth = stroke * 2;
      ctx.strokeStyle = c.stroke;
      ctx.strokeText(line, c.x * w, cy);
      ctx.fillStyle = c.color;
      ctx.fillText(line, c.x * w, cy);
      maxLineW = Math.max(maxLineW, ctx.measureText(line).width);
    });
    const bw = maxLineW + stroke * 2 + 8;
    const bh = lines.length * lh + 8;
    const box = { id: c.id, x: c.x * w - bw / 2, y: c.y * h - bh / 2, w: bw, h: bh };
    boxes.push(box);
    if (c.id === selectedId) {
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.strokeRect(box.x, box.y, box.w, box.h);
      ctx.restore();
    }
  }
  return boxes;
}

export function newCaption(partial: Partial<Caption> = {}): Caption {
  return {
    id: Math.random().toString(36).slice(2, 9),
    text: "",
    x: 0.5,
    y: 0.86,
    size: 0.11,
    color: "#ffffff",
    stroke: "#000000",
    uppercase: true,
    ...partial,
  };
}
