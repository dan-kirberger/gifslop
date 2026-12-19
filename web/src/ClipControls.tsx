import TimeChip from "./TimeChip";
import type { PlayMode } from "./Viewer";

type Props = {
  inT: number | null;
  outT: number | null;
  mode: PlayMode;
  busy: string | null;
  onSetStart: () => void;
  onSetEnd: () => void;
  onGoStart: () => void;
  onGoEnd: () => void;
  onPlayClip: () => void;
  onGrabShot: () => void;
  onClear: () => void;
  onAdjustStart: () => void;
  onAdjustEnd: () => void;
  adjusting: "in" | "out" | null;
};

/** Start/end flags. Buttons *set* a flag at the playhead; the underlined times *jump* to it. */
export function FlagsBar(p: Props) {
  const len = p.inT != null && p.outT != null ? p.outT - p.inT : null;
  return (
    <div className="clipbar">
      <div className={`flagbox ${p.inT != null ? "set" : ""}`}>
        <button className="flag-set" onClick={p.onSetStart} title="Put the start flag at the playhead (I)">
          <span className="flag-icon">⚑</span>
          <strong>Set start here</strong>
          <kbd>I</kbd>
        </button>
        <div className="flag-jump">
          {p.inT != null ? (
            <>
              <span className="muted small">starts at</span>
              <TimeChip t={p.inT} onJump={p.onGoStart} onAdjust={p.onAdjustStart} adjusting={p.adjusting === "in"} />
            </>
          ) : (
            <span className="muted small">no start yet</span>
          )}
        </div>
      </div>

      <div className="clipmid">
        <button
          className={`primary ${p.mode === "loop" ? "active-loop" : ""}`}
          onClick={p.onPlayClip}
          disabled={len == null}
          title="Play the clip on repeat, like the GIF will (L)"
        >
          {p.mode === "loop" ? "■ Stop preview" : "▶ Play clip"}
        </button>
        <div className="muted small center">
          {len != null ? `${len.toFixed(2)}s clip` : p.inT != null ? "now set the end" : "set a start and end"}
          {(p.inT != null || p.outT != null) && (
            <button className="link muted small" onClick={p.onClear}>
              clear
            </button>
          )}
        </div>
        <button className="ghost small" onClick={p.onGrabShot} disabled={!!p.busy} title="Set start and end to the camera cuts around the playhead (S)">
          {p.busy ?? "✂ Auto-pick this shot"}
        </button>
      </div>

      <div className={`flagbox ${p.outT != null ? "set" : ""}`}>
        <button className="flag-set" onClick={p.onSetEnd} title="Put the end flag at the playhead (O)">
          <span className="flag-icon">⚑</span>
          <strong>Set end here</strong>
          <kbd>O</kbd>
        </button>
        <div className="flag-jump">
          {p.outT != null ? (
            <>
              <span className="muted small">ends at</span>
              <TimeChip t={p.outT} onJump={p.onGoEnd} onAdjust={p.onAdjustEnd} adjusting={p.adjusting === "out"} />
            </>
          ) : (
            <span className="muted small">no end yet</span>
          )}
        </div>
      </div>
    </div>
  );
}
