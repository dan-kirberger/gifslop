import { useEffect, useState } from "react";
import { api, groupAssets, urls, type Asset, type StickerKind } from "./api";
import StickerMaker from "./StickerMaker";

const KIND_OPTS: { id: StickerKind; label: string; title: string }[] = [
  { id: "free", label: "Free", title: "No snapping — place freely" },
  { id: "face", label: "Face", title: "Snaps onto detected faces" },
  { id: "body", label: "Body", title: "Snaps onto detected people" },
];

/** Grid of saved stickers, one card per photo with its variations underneath.
 *  In "pick" mode clicking any version hands it back (used from the editor). */
export function StickerGrid({ onPick, flipped }: { onPick?: (a: Asset) => void; flipped?: boolean }) {
  const [items, setItems] = useState<Asset[] | null>(null);
  const [making, setMaking] = useState<{ group?: Asset[] } | null>(null);
  const [activeVar, setActiveVar] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const load = () => api.assets().then(setItems, (e) => setError(String(e.message ?? e)));
  useEffect(() => {
    load();
  }, []);

  const rename = async (a: Asset) => {
    const name = prompt("Rename sticker", a.name);
    if (!name || name === a.name) return;
    await api.renameAsset(a.id, name);
    load();
  };
  const setKind = async (a: Asset, kind: StickerKind) => {
    if ((a.kind ?? "free") === kind) return;
    try {
      const updated = await api.updateAsset(a.id, { kind });
      setItems((prev) => prev?.map((x) => (x.id === updated.id ? updated : x)) ?? null);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  };
  const removeGroup = async (g: Asset[]) => {
    const more = g.length > 1 ? ` and all ${g.length} versions` : "";
    if (!confirm(`Delete “${g[0].name}”${more} from the library?`)) return;
    await api.deleteAsset(g[0].id, true);
    load();
  };
  const removeVersion = async (a: Asset) => {
    if (!confirm(`Delete the “${a.variant || "original"}” version of “${a.name}”?`)) return;
    await api.deleteAsset(a.id);
    load();
  };

  const groups = items ? groupAssets(items) : null;
  return (
    <>
      {error && <div className="error">{error}</div>}
      <div className="sticker-grid">
        <button className="sticker-card new" onClick={() => setMaking({})}>
          <span className="plus">＋</span>
          <span>New sticker</span>
          <span className="muted small">from a photo</span>
        </button>
        {groups?.map((g) => {
          const main = (!onPick && activeVar[g[0].group] ? g.find((v) => v.id === activeVar[g[0].group]) : null) ?? g[0];
          const kind: StickerKind = main.kind ?? "free";
          return (
            <div key={main.group} className={`sticker-card ${onPick ? "pickable" : ""}`}>
              <button className="sticker-img" onClick={() => onPick?.(main)} title={onPick ? `Add “${main.name}”${main.variant ? ` (${main.variant})` : ""} to the clip` : main.variant || main.name}>
                <img src={urls.asset(main.id)} alt={main.name} loading="lazy" className={flipped ? "mirrored" : ""} />
                {kind !== "free" && <span className={`kind-badge kind-${kind}`}>{kind}</span>}
              </button>
              <div className="variants">
                {g.length > 1 &&
                  g.map((v) => (
                    <span key={v.id} className="variant">
                      <button
                        className={`variant-img ${!onPick && v.id === main.id ? "current" : ""}`}
                        onClick={() => (onPick ? onPick(v) : setActiveVar((m) => ({ ...m, [v.group]: v.id })))}
                        title={
                          onPick
                            ? `Add the “${v.variant || "original"}” version${v.kind && v.kind !== "free" ? ` (${v.kind})` : ""}`
                            : `${v.variant || "original"}${v.kind && v.kind !== "free" ? ` · ${v.kind}` : ""}`
                        }
                      >
                        <img src={urls.asset(v.id)} alt={v.variant} loading="lazy" className={flipped ? "mirrored" : ""} />
                      </button>
                      {!onPick && (
                        <button className="variant-x" title="Delete this version" onClick={() => removeVersion(v)}>
                          ✕
                        </button>
                      )}
                    </span>
                  ))}
                <button className="variant-add" onClick={() => setMaking({ group: g })} title="Make another version of this photo: a different shape, background removed, …">
                  ＋ version
                </button>
              </div>
              <div className="sticker-meta">
                <button className="link sticker-name" onClick={() => rename(main)} title="Rename">
                  {main.name}
                </button>
                <button className="link danger small" onClick={() => removeGroup(g)} title="Delete (all versions)">
                  ✕
                </button>
              </div>
              <div className="kind-seg" role="group" aria-label="Snap kind">
                {KIND_OPTS.map((k) => (
                  <button
                    key={k.id}
                    className={`kind-btn ${kind === k.id ? `on kind-${k.id}` : ""}`}
                    title={k.title}
                    onClick={(e) => {
                      e.stopPropagation();
                      setKind(main, k.id);
                    }}
                  >
                    {k.label}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {groups?.length === 0 && <p className="muted small">No stickers yet. Make one from a photo of a friend.</p>}
      {making && (
        <StickerMaker
          group={making.group}
          onChange={load}
          onClose={() => setMaking(null)}
          onSaved={(a) => {
            setMaking(null);
            load();
            onPick?.(a);
          }}
        />
      )}
    </>
  );
}

export function StickerPicker({ onPick, onClose }: { onPick: (a: Asset, flip: boolean) => void; onClose: () => void }) {
  const [flip, setFlip] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <h2>Add a sticker</h2>
          <label className="check picker-flip" title="Mirror it so it faces the other way">
            <input type="checkbox" checked={flip} onChange={(e) => setFlip(e.target.checked)} />⇋ Facing the other way
          </label>
          <button className="link muted" onClick={onClose}>
            ✕
          </button>
        </div>
        <StickerGrid onPick={(a) => onPick(a, flip)} flipped={flip} />
      </div>
    </div>
  );
}

export default function StickersPage() {
  return (
    <div className="browse">
      <h2 className="page-title">Sticker library</h2>
      <p className="muted">
        Faces, signs and other cut-outs you've made, kept for reuse in any clip. Each photo can have several versions (oval face, whole picture, background removed…).
      </p>
      <StickerGrid />
    </div>
  );
}
