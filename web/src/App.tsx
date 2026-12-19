import { useEffect, useState } from "react";
import { api, type Me } from "./api";
import Browse from "./Browse";
import { DebugButton, DebugRestore } from "./Debug";
import Editor from "./Editor";
import Exports from "./Exports";
import StickersPage from "./StickerLibrary";

export type Route =
  | { name: "browse"; path: string; q?: string }
  | { name: "edit"; path: string; t?: number; in?: number; out?: number; panel?: string; from?: string }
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
    return { name: "edit", path, t: num("t"), in: num("in"), out: num("out"), panel: qs.get("panel") || undefined, from: qs.get("from") || undefined };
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
      return prev.name === "edit" && next.name === "edit" && prev.path === next.path ? prev : next;
    });
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);

  // offer a reload when the UI has been rebuilt since this page loaded
  const [stale, setStale] = useState(false);
  useEffect(() => {
    let first: string | null = null;
    const check = () =>
      fetch("/api/status")
        .then((r) => r.json())
        .then((st: { webBuild?: string }) => {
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
      <header className="topbar">
        <a className="brand" href="#/">
          <img src="/icon.svg" alt="" width={24} height={24} />
          gifslop
        </a>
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
        <MeChip />
        <DebugButton />
      </header>
      <main>
        {route.name === "browse" && <Browse path={route.path} q={route.q ?? ""} />}
        {route.name === "edit" && <Editor key={route.path} path={route.path} initialT={route.t} initialIn={route.in} initialOut={route.out} initialPanel={route.panel} fromExport={route.from} />}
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
