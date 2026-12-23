import { useEffect, useRef, useState } from "react";
import { api, episodeLabel, fmtBytes, fmtTime, urls, type Listing, type SearchHit, type UploadItem } from "./api";
import { href } from "./App";
import PromptBar from "./PromptBar";

const hitHref = (h: SearchHit) =>
  h.kind === "show" || h.kind === "folder" ? href({ name: "browse", path: h.path }) : href({ name: "edit", path: h.path });

const uploadEditHref = (u: UploadItem, autoMark = false) =>
  autoMark && u.duration > 0.05 && u.duration <= 30
    ? href({ name: "edit", path: u.path, t: 0, in: 0, out: u.duration })
    : href({ name: "edit", path: u.path });

export default function Browse({ path, q }: { path: string; q: string }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState(q);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [sel, setSel] = useState(0);
  const [uploads, setUploads] = useState<UploadItem[] | null>(null);
  const [uploading, setUploading] = useState<{ name: string; progress: number } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => setQuery(q), [q, path]);

  // keep the query in the URL so refresh / Back from the editor brings the results back
  useEffect(() => {
    const text = query.trim();
    const next = href({ name: "browse", path, q: text || undefined });
    if (location.hash !== next) history.replaceState(null, "", next);
  }, [query, path]);
  const searchRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setListing(null);
    setError(null);
    api.browse(path).then(setListing, (e) => setError(String(e.message ?? e)));
  }, [path]);

  const loadUploads = () => api.uploads().then(setUploads, () => setUploads([]));
  useEffect(() => {
    if (!path) loadUploads();
  }, [path]);

  const handleUpload = async (file: File | undefined | null) => {
    if (!file || uploading) return;
    setUploadError(null);
    setUploading({ name: file.name, progress: 0 });
    try {
      const created = await api.uploadMedia(file, (p) => setUploading({ name: file.name, progress: p }));
      setUploads((prev) => [created, ...(prev ?? []).filter((x) => x.id !== created.id)]);
      location.hash = uploadEditHref(created, true);
    } catch (e) {
      setUploadError(String((e as Error).message ?? e));
    } finally {
      setUploading(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const removeUpload = async (u: UploadItem) => {
    if (!confirm(`Delete uploaded clip "${u.name}"?`)) return;
    try {
      await api.deleteUpload(u.id);
      setUploads((prev) => (prev ?? []).filter((x) => x.id !== u.id));
    } catch (e) {
      setUploadError(String((e as Error).message ?? e));
    }
  };

  useEffect(() => {
    const text = query.trim();
    if (!text) {
      setHits(null);
      return;
    }
    const id = setTimeout(
      () =>
        api.search(text).then(
          (h) => {
            setHits(h);
            setSel(0);
          },
          () => setHits([]),
        ),
      150,
    );
    return () => clearTimeout(id);
  }, [query]);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "/" && document.activeElement?.tagName !== "INPUT") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  const crumbs = path ? path.split("/") : [];

  return (
    <div className="browse">
      <PromptBar />

      <div className="search">
        <input
          ref={searchRef}
          type="search"
          placeholder="Search shows, movies, episode titles…  ( / )"
          value={query}
          autoFocus={!!q}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && hits?.length) {
              e.preventDefault();
              setSel((s) => Math.min(hits.length - 1, s + 1));
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => Math.max(0, s - 1));
            }
            if (e.key === "Enter" && hits?.[sel]) location.hash = hitHref(hits[sel]);
            if (e.key === "Escape") setQuery("");
          }}
        />
        {hits && (
          <div className="search-results">
            {hits.length === 0 && <div className="muted pad">No matches</div>}
            {hits.map((h, i) => (
              <a
                key={h.path}
                className={`hit hit-${h.kind}${i === sel ? " sel" : ""}`}
                href={hitHref(h)}
                onMouseEnter={() => setSel(i)}
              >
                <span className="hit-ep">
                  {h.kind === "episode" ? episodeLabel(h) : h.kind === "movie" ? "🎬" : h.kind === "video" ? "▶" : "▸"}
                </span>
                <span className="hit-main">
                  <span className="hit-title">{h.title}</span>
                  {h.show && <span className="muted small"> · {h.show}</span>}
                  {h.snippet && <span className="hit-snippet muted small">{h.snippet}</span>}
                </span>
                <span className="muted small hit-lib">
                  {h.kind === "show" || h.kind === "folder" ? `${h.count ?? ""} videos` : h.library}
                </span>
              </a>
            ))}
          </div>
        )}
      </div>

      {!path && (
        <div
          className={`upload-drop${dragOver ? " over" : ""}${uploading ? " busy" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) setDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            handleUpload(e.dataTransfer.files?.[0]);
          }}
        >
          <input
            ref={fileRef}
            type="file"
            accept="video/*,image/gif,.mp4,.mov,.webm,.mkv,.avi,.m4v,.gif"
            hidden
            onChange={(e) => handleUpload(e.target.files?.[0])}
          />
          {uploading ? (
            <div className="upload-status">
              <div className="row">
                <strong>
                  {uploading.progress < 1
                    ? `Uploading ${uploading.name}… ${Math.round(uploading.progress * 100)}%`
                    : `Processing ${uploading.name}…`}
                </strong>
              </div>
              <div className="upload-bar">
                <div className="upload-bar-fill" style={{ width: `${Math.max(4, Math.round(uploading.progress * 100))}%` }} />
              </div>
            </div>
          ) : (
            <>
              <div className="upload-copy">
                <strong>Edit your own video or GIF</strong>
                <span className="muted small">Drop an MP4, MOV, WebM, MKV or animated GIF here to caption, sticker, track and export.</span>
              </div>
              <button type="button" className="primary" onClick={() => fileRef.current?.click()}>
                ↑ Upload video / GIF
              </button>
            </>
          )}
          {uploadError && <div className="error small upload-err">{uploadError}</div>}
        </div>
      )}

      <div className="crumbs">
        <a href="#/">Library</a>
        {crumbs.map((c, i) => (
          <span key={i}>
            <span className="sep">/</span>
            <a href={href({ name: "browse", path: crumbs.slice(0, i + 1).join("/") })}>{c}</a>
          </span>
        ))}
      </div>

      {error && <div className="error">{error}</div>}
      {!listing && !error && <div className="muted pad">Loading…</div>}

      {listing && (
        <>
          {listing.dirs.length > 0 && (
            <div className={path ? "dir-grid" : "dir-grid big"}>
              {listing.dirs.map((d) => (
                <a key={d.path} className="dir" href={href({ name: "browse", path: d.path })}>
                  <span className="dir-icon" aria-hidden>
                    {path ? "▸" : "▣"}
                  </span>
                  <span className="dir-name">{d.name}</span>
                </a>
              ))}
            </div>
          )}
          {listing.files.length > 0 && (
            <div className="files">
              {listing.files.map((f) => (
                <a key={f.path} className="file" href={href({ name: "edit", path: f.path })}>
                  <span className="ep">{episodeLabel(f) || "▶"}</span>
                  <span className="file-title">
                    {f.title}
                    <span className="muted small file-name">{f.name}</span>
                  </span>
                  <span className="muted small">{fmtBytes(f.size)}</span>
                </a>
              ))}
            </div>
          )}
          {listing.dirs.length === 0 && listing.files.length === 0 && (
            <div className="muted pad">Nothing playable here.</div>
          )}
        </>
      )}

      {!path && uploads && uploads.length > 0 && (
        <section className="uploads-section">
          <h3 className="section-title">Uploaded clips</h3>
          <div className="upload-grid">
            {uploads.map((u) => {
              const canDelete = u.mine || !u.owner;
              return (
                <div key={u.id} className="upload-card">
                  <a className="upload-thumb" href={uploadEditHref(u)}>
                    <img
                      src={urls.frame(u.path, Math.min(0.5, u.duration / 2), 320)}
                      alt={u.name}
                      loading="lazy"
                    />
                    <span className="upload-badge">{u.codec === "gif" ? "GIF" : fmtTime(u.duration, false)}</span>
                  </a>
                  <div className="upload-meta">
                    <a className="upload-title" href={uploadEditHref(u)} title={u.name}>
                      {u.title}
                    </a>
                    <div className="muted small">
                      {u.mine ? "you" : (u.owner?.name ?? "someone")} · {fmtTime(u.duration, false)} · {u.width}×{u.height} · {fmtBytes(u.size)}
                    </div>
                    <div className="row">
                      <a className="button small" href={uploadEditHref(u)}>
                        Open in editor
                      </a>
                      {canDelete && (
                        <button type="button" className="small link danger" onClick={() => removeUpload(u)}>
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
