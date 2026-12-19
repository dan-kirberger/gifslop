import { fmtTime } from "./api";

/** A time you can jump to (the underlined part) or grab to adjust (✎). */
export default function TimeChip({
  t,
  onJump,
  onAdjust,
  adjusting,
  small,
}: {
  t: number;
  onJump: () => void;
  onAdjust: () => void;
  adjusting?: boolean;
  small?: boolean;
}) {
  return (
    <span className={`timechip ${adjusting ? "adjusting" : ""} ${small ? "small" : ""}`}>
      <a className="timelink" role="button" tabIndex={0} onClick={onJump} title="Jump here">
        {fmtTime(t)}
      </a>
      <button
        className="nudge"
        onClick={onAdjust}
        title="Adjust: this point follows the playhead. Nudge with ‹ › or play, then Done"
        aria-label="Adjust this time"
      >
        ✎
      </button>
    </span>
  );
}
