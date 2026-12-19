import { useEffect, useState } from "react";
import { api, fmtBytes, urls, type ExportMeta } from "./api";
import { href } from "./App";

function ago(ts: number): string {
  const s = Date.now() / 1000 - ts;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.round(s / 86400)} days ago`;
  return new Date(ts * 1000).toLocaleDateString();
}

export default function Exports({ mine }: { mine: boolean }) {
  const [items, setItems] = useState<ExportMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => api.exports().then(setItems, (e) => setError(String(e.message ?? e)));
  useEffect(() => {
    load();
  }, []);

  const remove = async (id: string) => {
    if (!confirm("Delete this export?")) return;
    try {
      await api.deleteExport(id);
    } catch (e) {
      alert(String((e as Error).message ?? e));
    }
    load();
  };
  const setPrivate = async (m: ExportMeta, on: boolean) => {
    try {
      await api.updateExport(m.id, { private: on });
    } catch (e) {
      alert(String((e as Error).message ?? e));
    }
    load();
  };

  if (error) return <div className="error pad">{error}</div>;
  if (!items) return <div className="muted pad">Loading…</div>;
  const shown = mine ? items.filter((m) => m.mine) : items;
  const canEdit = (m: ExportMeta) => m.mine || !m.owner; // old exports have no owner

  return (
    <div className="exports-page">
      <div className="seg exports-filter">
        <a className={`button ${mine ? "" : "on"}`} href={href({ name: "exports" })}>
          Everyone's
        </a>
        <a className={`button ${mine ? "on" : ""}`} href={href({ name: "exports", mine: true })}>
          Mine
        </a>
      </div>
      {shown.length === 0 ? (
        <div className="empty">
          <p>{mine ? "You haven't exported anything yet." : "No exports yet."}</p>
          <a className="button primary" href="#/">
            Pick something to clip
          </a>
        </div>
      ) : (
        <div className="exports">
          {shown.map((m) => (
            <figure key={m.id} className="export-card">
              <a href={urls.exportFile(m.id)} target="_blank" rel="noreferrer" className="media" style={{ aspectRatio: `${m.width} / ${m.height}` }}>
                {m.format === "gif" ? (
                  <img src={urls.exportFile(m.id)} alt={m.name} loading="lazy" />
                ) : (
                  <video
                    src={urls.exportFile(m.id)}
                    muted
                    loop
                    playsInline
                    preload="metadata"
                    onMouseEnter={(e) => e.currentTarget.play().catch(() => undefined)}
                    onMouseLeave={(e) => e.currentTarget.pause()}
                  />
                )}
              </a>
              <figcaption>
                <div className="export-name" title={m.name}>
                  {m.private && <span title="Only you can see this">🔒 </span>}
                  {m.name}
                </div>
                <div className="muted small">
                  {m.mine ? "you" : (m.owner?.name ?? "someone")} · {ago(m.created)} · {m.format.toUpperCase()} · {(m.end - m.start).toFixed(1)}s · {fmtBytes(m.size)}
                </div>
                <div className="row wrap">
                  <a
                    className="button small"
                    href={href({ name: "edit", path: m.source, t: m.start, in: m.start, out: m.end, from: m.id })}
                    title="Open it in the editor with its captions and stickers, to tweak and export again"
                  >
                    ✎ Edit again
                  </a>
                  <a className="button small" href={urls.exportFile(m.id, true)}>
                    Download
                  </a>
                  {canEdit(m) && (
                    <button className="small" onClick={() => setPrivate(m, !m.private)} title={m.private ? "Let everyone see it" : "Hide it from everyone else"}>
                      {m.private ? "🔓 Share" : "🔒 Make private"}
                    </button>
                  )}
                  {canEdit(m) && (
                    <button className="small link danger" onClick={() => remove(m.id)}>
                      Delete
                    </button>
                  )}
                </div>
              </figcaption>
            </figure>
          ))}
        </div>
      )}
    </div>
  );
}
