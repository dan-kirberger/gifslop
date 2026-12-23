import { useEffect, useRef, useState } from "react";
import { api, episodeLabel, fmtTime, type PromptMoment, type PromptPlan, type PromptSource } from "./api";
import { href } from "./App";
import { initialPanelForPlan, planBadges, savePromptDraft } from "./promptDraft";

const EXAMPLES = [
  "steamed hams gif with subtitles",
  "make a gif from 14:03 to 14:12 of Simpsons Kamp Krusty with subtitles",
  'clip 0:30 to 0:38 of S04E01 saying "hello"',
  "square mp4 at 1:00 for 8s of A Few Good Men",
];

function openPlanInEditor(plan: PromptPlan, onDone?: () => void) {
  if (!plan.source) return;
  const promptId = savePromptDraft(plan);
  const target = href({
    name: "edit",
    path: plan.source.path,
    t: plan.start ?? 0,
    in: plan.start ?? undefined,
    out: plan.end ?? undefined,
    panel: initialPanelForPlan(plan),
    prompt: promptId,
  });
  onDone?.();
  location.hash = target;
}

export default function PromptBar({
  autoFocus = false,
  compact = false,
  onDone,
}: {
  autoFocus?: boolean;
  compact?: boolean;
  onDone?: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<PromptPlan | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  const run = async (raw: string, pickedPath?: string, pickedMoment?: PromptMoment) => {
    const q = raw.trim();
    if (!q) {
      setError("Describe the clip you want — include a Simpsons quote or a show/episode and timestamps.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.prompt(q, pickedPath, pickedMoment);
      if (res.source && !res.ambiguous) {
        setPlan(null);
        openPlanInEditor(res, onDone);
      } else {
        setPlan(res);
      }
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const pickCandidate = (c: PromptSource) => {
    if (busy) return;
    void run(plan?.prompt ?? text, c.path, c.moment);
  };

  const badges = plan ? planBadges(plan) : [];

  return (
    <div className={`prompt-bar${compact ? " compact" : ""}`}>
      <form
        className="prompt-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(text);
        }}
      >
        <span className="prompt-icon" aria-hidden>
          ✨
        </span>
        <input
          ref={inputRef}
          type="text"
          className="prompt-input"
          value={text}
          disabled={busy}
          placeholder='Describe a clip or Simpsons quote… e.g. "steamed hams gif" or "14:03 to 14:12 of Kamp Krusty"'
          aria-label="Describe a clip"
          onChange={(e) => {
            setText(e.target.value);
            if (error) setError(null);
            if (plan) setPlan(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              if (plan || error) {
                setPlan(null);
                setError(null);
              } else if (text) {
                setText("");
              }
            }
          }}
        />
        <button type="submit" className="primary prompt-submit" disabled={busy || !text.trim()}>
          {busy ? (
            <>
              <span className="spinner" /> Opening…
            </>
          ) : (
            "Open draft →"
          )}
        </button>
      </form>

      {!plan && !error && (
        <div className="prompt-chips">
          <span className="muted small">Try:</span>
          {EXAMPLES.map((ex) => (
            <button
              key={ex}
              type="button"
              className="prompt-chip"
              onClick={() => {
                setText(ex);
                setError(null);
                setPlan(null);
                inputRef.current?.focus();
              }}
            >
              {ex}
            </button>
          ))}
        </div>
      )}

      {error && <div className="prompt-panel error small">{error}</div>}

      {plan && (
        <div className="prompt-panel" role="region" aria-label="Prompt matches">
          <div className="prompt-panel-head">
            <div className="prompt-panel-title">
              {plan.ambiguous && plan.search_source === "frinkiac" ? (
                <>
                  <strong>Simpsons moments for “{plan.frinkiac_query ?? plan.query}”</strong>{" "}
                  <span className="prompt-source-pill">Frinkiac · {plan.frinkiac_seasons ?? "S2–S9"}</span> — pick one to open:
                </>
              ) : plan.ambiguous ? (
                <>
                  <strong>Multiple matches for “{plan.query}”</strong> — pick one to open:
                </>
              ) : (
                <strong className="warn">{plan.warnings[0] ?? "Couldn't resolve a video from that prompt."}</strong>
              )}
            </div>
            <button type="button" className="link muted small" onClick={() => setPlan(null)} title="Dismiss">
              ✕
            </button>
          </div>

          {badges.length > 0 && (
            <div className="prompt-badges">
              <span className="muted small">Parsed:</span>
              {badges.map((b) => (
                <span key={b} className="prompt-badge">
                  {b}
                </span>
              ))}
            </div>
          )}

          {plan.ambiguous && plan.warnings.length > 0 && (
            <div className="prompt-warnings small">
              {plan.warnings.map((w, i) => (
                <div key={i} className="warn">
                  ⚠ {w}
                </div>
              ))}
            </div>
          )}

          {!plan.ambiguous && plan.warnings.length > 1 && (
            <div className="prompt-warnings small">
              {plan.warnings.slice(1).map((w, i) => (
                <div key={i} className="warn">
                  ⚠ {w}
                </div>
              ))}
            </div>
          )}

          {plan.candidates.length > 0 && (
            <div className="prompt-candidates">
              {plan.candidates.map((c) =>
                c.moment ? (
                  <button
                    key={`${c.path}@${c.moment.timestamp_ms}`}
                    type="button"
                    className="prompt-candidate moment"
                    disabled={busy}
                    onClick={() => pickCandidate(c)}
                  >
                    <img
                      className="moment-thumb"
                      src={c.moment.thumb_url}
                      alt=""
                      loading="lazy"
                      referrerPolicy="no-referrer"
                    />
                    <span className="moment-body">
                      <span className="moment-meta">
                        <span className="hit-ep">{c.moment.episode || episodeLabel(c)}</span>
                        <span className="hit-title">{c.title}</span>
                        <span className="moment-ts">~{fmtTime(c.moment.timestamp, false)}</span>
                      </span>
                      {c.moment.quote && <span className="moment-quote">“{c.moment.quote}”</span>}
                    </span>
                  </button>
                ) : (
                  <button key={c.path} type="button" className="prompt-candidate" disabled={busy} onClick={() => pickCandidate(c)}>
                    <span className="hit-ep">
                      {c.kind === "episode" ? episodeLabel(c) : c.kind === "movie" ? "🎬" : "▶"}
                    </span>
                    <span className="hit-main">
                      <span className="hit-title">{c.title}</span>
                      {c.show && <span className="muted small"> · {c.show}</span>}
                      {c.snippet && <span className="hit-snippet muted small">{c.snippet}</span>}
                    </span>
                    <span className="muted small hit-lib">{c.library}</span>
                  </button>
                ),
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
