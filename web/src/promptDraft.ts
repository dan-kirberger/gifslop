import { fmtTime, type Caption, type ExportSettings, type PromptPlan } from "./api";
import { newCaption } from "./captions";

const memoryDrafts = new Map<string, PromptPlan>();

function storageKey(id: string) {
  return `gifslop:prompt:${id}`;
}

/** Stash a resolved prompt plan so the Editor can hydrate it on mount (and across StrictMode remounts). */
export function savePromptDraft(plan: PromptPlan): string {
  const id = Math.random().toString(36).slice(2, 9);
  memoryDrafts.set(id, plan);
  try {
    sessionStorage.setItem(storageKey(id), JSON.stringify(plan));
  } catch {
    /* private/blocked storage: memoryDrafts still holds it */
  }
  return id;
}

export function getPromptDraft(id: string): PromptPlan | null {
  const mem = memoryDrafts.get(id);
  if (mem) return mem;
  try {
    const raw = sessionStorage.getItem(storageKey(id));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PromptPlan;
    memoryDrafts.set(id, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function clearPromptDraft(id: string) {
  memoryDrafts.delete(id);
  try {
    sessionStorage.removeItem(storageKey(id));
  } catch {
    /* ignore */
  }
}

/** Merge a prompt's output format/aspect into current export settings (preserving sensible widths). */
export function applyPromptSettings(current: ExportSettings, plan: PromptPlan): ExportSettings {
  let next = { ...current };
  if (plan.format) {
    next = {
      ...next,
      format: plan.format,
      width:
        plan.format === "mp4"
          ? next.width < 720
            ? 1080
            : next.width
          : next.width > 800
            ? 480
            : next.width,
    };
  }
  if (plan.aspect) {
    next = { ...next, aspect: plan.aspect };
  }
  return next;
}

/** Build Caption objects from explicit quoted captions in a prompt plan. */
export function captionsFromPlan(plan: PromptPlan): Caption[] {
  return plan.captions.map((c) =>
    newCaption({
      text: c.text,
      y: c.position === "top" ? 0.12 : 0.86,
    }),
  );
}

/** Pick the most useful Editor tab to open for a prompt plan. */
export function initialPanelForPlan(plan: PromptPlan): "captions" | "export" {
  if (plan.captions.length > 0 || plan.auto_captions) return "captions";
  if (plan.format || plan.aspect) return "export";
  return "captions";
}

/** Short human-readable chips summarizing what was parsed from the prompt. */
export function planBadges(plan: PromptPlan): string[] {
  const out: string[] = [];
  if (plan.start != null && plan.end != null) {
    out.push(`${fmtTime(plan.start, false)}–${fmtTime(plan.end, false)}`);
  } else if (plan.start != null) {
    out.push(`at ${fmtTime(plan.start, false)}`);
  }
  if (plan.format) out.push(plan.format.toUpperCase());
  if (plan.aspect && plan.aspect !== "source") out.push(plan.aspect);
  if (plan.captions.length === 1) out.push(`"${plan.captions[0].text}"`);
  else if (plan.captions.length > 1) out.push(`${plan.captions.length} captions`);
  if (plan.auto_captions) out.push(plan.gpu_ok ? "Auto-captions" : "Auto-captions (GPU offline)");
  return out;
}
