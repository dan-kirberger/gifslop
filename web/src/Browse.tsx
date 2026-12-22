import { useEffect, useRef, useState } from "react";
import { api, episodeLabel, fmtBytes, type Listing, type SearchHit } from "./api";
import { href } from "./App";
import PromptBar from "./PromptBar";

const hitHref = (h: SearchHit) =>
  h.kind === "show" || h.kind === "folder" ? href({ name: "browse", path: h.path }) : href({ name: "edit", path: h.path });

export default function Browse({ path, q }: { path: string; q: string }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState(q);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [sel, setSel] = useState(0);

  useEffect(() => setQuery(q), [q, path]);

  // keep the query in the URL so refresh / Back from the editor brings the results back
  useEffect(() => {
    const text = query.trim();
    const next = href({ name: "browse", path, q: text || undefined });
    if (location.hash !== next) history.replaceState(null, "", next);
  }, [query, path]);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setListing(null);
    setError(null);
    api.browse(path).then(setListing, (e) => setError(String(e.message ?? e)));
  }, [path]);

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
    </div>
  );
}
