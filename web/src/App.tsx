import { useEffect, useState } from "react";
import { api, type Me, type Status, type VersionInfo } from "./api";
import Browse from "./Browse";
import { DebugButton, DebugRestore } from "./Debug";
import Editor from "./Editor";
import Exports from "./Exports";
import PromptBar from "./PromptBar";
import StickersPage from "./StickerLibrary";

export type Route =
  | { name: "browse"; path: string; q?: string }
  | { name: "edit"; path: string; t?: number; in?: number; out?: number; panel?: string; from?: string; prompt?: string }
  | { name: "exports"; mine?: boolean }
  | { name: "stickers" }
  | { name: "debug"; id: string };

export function parseRoute(hash: string): Route {
  const [h, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const [head, ...rest] = h.split("/");
  const tail = rest.join("/");
  const path = decodeURIComponent(tail || "");
  if (head === "edit" && path) {
    const qs = new URLSearchParams(query);
    const num = (k: string) => {
      const v = qs.get(k);
      const n = v == null || v === "" ? NaN : Number(v);
      return isFinite(n) && n >= 0 ? n : undefined;
    };
    return {
      name: "edit",
      path,
      t: num("t"),
      in: num("in"),
      out: num("out"),
      panel: qs.get("panel") || undefined,
      from: qs.get("from") || undefined,
      prompt: qs.get("prompt") || undefined,
    };
  }
  if (head === "exports") return { name: "exports", mine: new URLSearchParams(query).get("mine") === "1" };
  if (head === "stickers") return { name: "stickers" };
  if (head === "debug" && path) return { name: "debug", id: path };
  const q = new URLSearchParams(query).get("q") || undefined;
  return { name: "browse", path: head === "browse" ? path : "", q };
}

export function href(route: Route): string {
  switch (route.name) {
    case "browse": {
      const qs = route.q ? `?q=${encodeURIComponent(route.q)}` : "";
      return (route.path ? `#/browse/${encodeURIComponent(route.path)}` : "#/") + qs;
    }
    case "edit": {
      const qs = [
        route.t != null ? `t=${route.t.toFixed(2)}` : "",
        route.in != null ? `in=${route.in.toFixed(3)}` : "",
        route.out != null ? `out=${route.out.toFixed(3)}` : "",
        route.panel ? `panel=${route.panel}` : "",
        route.from ? `from=${route.from}` : "",
        route.prompt ? `prompt=${encodeURIComponent(route.prompt)}` : "",
      ].filter(Boolean);
      return `#/edit/${encodeURIComponent(route.path)}${qs.length ? `?${qs.join("&")}` : ""}`;
    }
    case "exports":
      return route.mine ? "#/exports?mine=1" : "#/exports";
    case "stickers":
      return "#/stickers";
    case "debug":
      return `#/debug/${route.id}`;
  }
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  useEffect(() => {
    // the editor rewrites its own query (t/in/out) with replaceState; only re-route on real navigation
    const on = () => setRoute((prev) => {
      const next = parseRoute(location.hash);
      return prev.name === "edit" && next.name === "edit" && prev.path === next.path && prev.prompt === next.prompt ? prev : next;
    });
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);

  // offer a reload when the UI has been rebuilt since this page loaded
  const [stale, setStale] = useState(false);
  const [ver, setVer] = useState<VersionInfo | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  useEffect(() => {
    if (!promptOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPromptOpen(false);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [promptOpen]);
  useEffect(() => {
    let first: string | null = null;
    const check = () =>
      fetch("/api/status")
        .then((r) => r.json())
        .then((st: Status) => {
          if (first == null && st.version) setVer(st.version);
          if (!st.webBuild) return;
          if (first == null) first = st.webBuild;
          else if (st.webBuild !== first) setStale(true);
        })
        .catch(() => undefined);
    check();
    const id = setInterval(check, 30000);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="app">
      {stale && (
        <div className="update-banner">
          gifslop was updated. <button className="primary small" onClick={() => location.reload()}>Reload</button>
          <span className="muted small">(your clip is saved)</span>
        </div>
      )}
      {ver && !stale && <UpdatedNote v={ver} />}
      <header className="topbar">
        <a className="brand" href="#/">
          <img src="/icon.svg" alt="" width={24} height={24} />
          gifslop
        </a>
        {ver && <VersionTag v={ver} />}
        <nav>
          <a className={route.name === "browse" || route.name === "edit" ? "active" : ""} href="#/">
            Library
          </a>
          <a className={route.name === "stickers" ? "active" : ""} href="#/stickers">
            Stickers
          </a>
          <a className={route.name === "exports" ? "active" : ""} href="#/exports">
            Exports
          </a>
        </nav>
        <span className="spacer" />
        <button
          className="small prompt-nav-btn"
          onClick={() => setPromptOpen(true)}
          title="Describe a clip in plain English to jump straight into a draft"
        >
          ✨ Prompt
        </button>
        <MeChip />
        <DebugButton />
      </header>
      {promptOpen && (
        <div
          className="prompt-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Prompt to clip"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPromptOpen(false);
          }}
        >
          <div className="prompt-modal">
            <div className="prompt-modal-head">
              <strong>✨ Prompt to clip</strong>
              <button className="link muted" onClick={() => setPromptOpen(false)} title="Close">
                ✕
              </button>
            </div>
            <PromptBar autoFocus compact onDone={() => setPromptOpen(false)} />
          </div>
        </div>
      )}
      <main>
        {route.name === "browse" && <Browse path={route.path} q={route.q ?? ""} />}
        {route.name === "edit" && (
          <Editor
            key={route.path}
            path={route.path}
            initialT={route.t}
            initialIn={route.in}
            initialOut={route.out}
            initialPanel={route.panel}
            fromExport={route.from}
            promptId={route.prompt}
          />
        )}
        {route.name === "exports" && <Exports mine={!!route.mine} />}
        {route.name === "stickers" && <StickersPage />}
        {route.name === "debug" && <DebugRestore key={route.id} id={route.id} />}
      </main>
    </div>
  );
}

/** Who the server thinks you are (from Tailscale, no login); click to pick a nickname. */
function MeChip() {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    api.me().then(setMe, () => undefined);
  }, []);
  if (!me) return null;
  const how =
    me.via === "localhost"
      ? "on the computer running gifslop"
      : `via ${me.via}${me.device ? ` from ${me.device}` : ""} (${me.ip})`;
  return (
    <button
      className="link small me-chip"
      title={`You're recognised ${how}. Click to change the name others see on your exports.`}
      onClick={async () => {
        const name = prompt("What should your exports say you're called? (empty = default)", me.name);
        if (name != null) setMe(await api.setMyName(name));
      }}
    >
      👤 {me.name}
    </button>
  );
}

function builtAt(v: VersionInfo): string {
  const d = v.built ? new Date(v.built) : null;
  return d && !isNaN(+d) ? d.toLocaleString() : "";
}

/** Which build this is; links to its commit. */
function VersionTag({ v }: { v: VersionInfo }) {
  const when = builtAt(v);
  const title =
    v.version === "dev"
      ? "Running from a local checkout (not a published image)"
      : `Version ${v.version} (UTC build time${when ? `, ${when} your time` : ""}) · commit ${v.commit}. Same as the Docker image tag.`;
  const link = v.repo && v.commit ? `${v.repo}/commit/${v.commit}` : undefined;
  return (
    <a className="version-tag" href={link} target="_blank" rel="noreferrer" title={title}>
      {v.version}
    </a>
  );
}

/** After an upgrade: "updated from X to Y · what changed", once per browser per version. */
function UpdatedNote({ v }: { v: VersionInfo }) {
  const key = "seen-version";
  const [seen, setSeen] = useState(() => localStorage.getItem(key));
  const recent = v.since != null && Date.now() / 1000 - v.since < 14 * 86400;
  if (!v.previous || !recent || seen === v.version || v.version === "dev") return null;
  const dismiss = () => {
    localStorage.setItem(key, v.version);
    setSeen(v.version);
  };
  return (
    <div className="update-banner">
      <span>
        gifslop was updated: <b>{v.previous.version || v.previous.commit || "older build"}</b> → <b>{v.version}</b>
      </span>
      {v.changes && (
        <a href={v.changes} target="_blank" rel="noreferrer" onClick={dismiss}>
          What changed ↗
        </a>
      )}
      <button className="link small" onClick={dismiss} title="Dismiss">
        ✕
      </button>
    </div>
  );
}
