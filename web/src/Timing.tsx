import { isActive, sameTarget, type AdjustTarget } from "./api";
import TimeChip from "./TimeChip";

type Timed = { id: string; start?: number | null; end?: number | null };

/**
 * "Whole clip" vs "from A to B" for a caption or sticker, with jump links, ✎ adjust,
 * set-from-playhead buttons and (optionally) snapping to the current shot.
 */
export default function TimingRow({
  item,
  label,
  t,
  fps,
  inT,
  outT,
  adjust,
  busy,
  onAdjust,
  onJump,
  onChange,
  onShot,
}: {
  item: Timed;
  label?: string;
  t: number;
  fps: number;
  inT: number | null;
  outT: number | null;
  adjust: AdjustTarget | null;
  busy?: boolean;
  onAdjust: (target: AdjustTarget) => void;
  onJump: (t: number) => void;
  onChange: (patch: { start: number | null; end: number | null }) => void;
  onShot?: () => void;
}) {
  const timed = item.start != null && item.end != null;
  const onScreen = isActive(item, t);
  const target = (edge: "start" | "end"): AdjustTarget => ({ kind: "cap", id: item.id, edge });
  return (
    <div className="captime">
      <span className={`dot ${onScreen ? "on" : ""}`} title={onScreen ? "On screen at the playhead" : "Not on screen at the playhead"} />
      {timed ? (
        <>
          {label && <span className="muted small">{label}</span>}
          <TimeChip small t={item.start!} onJump={() => onJump(item.start! + 0.01)} onAdjust={() => onAdjust(target("start"))} adjusting={sameTarget(adjust, target("start"))} />
          <span className="muted">→</span>
          <TimeChip
            small
            t={item.end!}
            onJump={() => onJump(Math.max(item.start!, item.end! - 1 / fps))}
            onAdjust={() => onAdjust(target("end"))}
            adjusting={sameTarget(adjust, target("end"))}
          />
          <span className="spacer" />
          <button className="link muted small" title="Show for the whole clip" onClick={() => onChange({ start: null, end: null })}>
            whole clip
          </button>
          <div className="capbtns">
            <button className="small" title="Start at the playhead" onClick={() => onChange({ start: Math.min(t, item.end! - 0.1), end: item.end! })}>
              ⇤ from here
            </button>
            <button className="small" title="End at the playhead" onClick={() => onChange({ start: item.start!, end: Math.max(t, item.start! + 0.1) })}>
              to here ⇥
            </button>
          </div>
        </>
      ) : (
        <>
          <span className="muted small">Whole clip</span>
          <span className="spacer" />
          {onShot && (
            <button className="small" disabled={busy} title="Show only during the camera shot under the playhead" onClick={onShot}>
              ⏱ Only in this shot
            </button>
          )}
          <button
            className="small"
            title="Show only from the playhead onwards"
            onClick={() => {
              const st = inT != null && t < inT ? inT : t;
              onChange({ start: st, end: outT != null && outT > st + 0.1 ? outT : st + 2 });
            }}
          >
            ⏱ From here
          </button>
        </>
      )}
    </div>
  );
}
