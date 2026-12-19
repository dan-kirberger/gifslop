import { useEffect, useState } from "react";
import { debugLog, store } from "./api";
import { href } from "./App";

/** The current page can register a function returning its state for debug snapshots. */
export const debugState: { get?: () => Record<string, unknown> } = {};

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text); // only on https / localhost
    return true;
  } catch {
    const ta = document.createElement("textarea"); // plain-http fallback (e.g. over Tailscale)
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

/** 🐞 in the top bar: saves everything needed to reproduce a problem and copies it. */
export function DebugButton() {
  const [msg, setMsg] = useState<string | null>(null);
  const snap = async () => {
    const client = {
      url: location.href,
      userAgent: navigator.userAgent,
      viewport: [innerWidth, innerHeight, devicePixelRatio],
      page: debugState.get?.() ?? null,
      settings: store.get("settings", null),
      log: debugLog,
    };
    try {
      const res = await fetch("/api/debug", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(client) });
      const { id } = (await res.json()) as { id: string };
      const copied = await copyText(`gifslop debug snapshot ${id}\n${location.origin}/#/debug/${id}`);
      setMsg(`Saved snapshot ${id}${copied ? " (copied to clipboard)" : ""}. Paste it to whoever's fixing things.`);
    } catch (e) {
      const copied = await copyText(JSON.stringify(client, null, 1));
      setMsg(`Couldn't save on the server (${(e as Error).message})${copied ? "; copied the details to the clipboard instead" : ""}.`);
    }
  };
  useEffect(() => {
    if (!msg) return;
    const id = setTimeout(() => setMsg(null), 9000);
    return () => clearTimeout(id);
  }, [msg]);
  return (
    <>
      <button className="link muted debug-btn" onClick={snap} title="Something odd? Save a debug snapshot (what's on screen, your clip, recent errors) so it can be reproduced exactly">
        🐞 Report a problem
      </button>
      {msg && <div className="toast">{msg}</div>}
    </>
  );
}

/** #/debug/<id>: load a snapshot's clip into this browser and open it in the editor. */
export function DebugRestore({ id }: { id: string }) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetch(`/api/debug/${id}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`snapshot ${id} not found`))))
      .then((snap) => {
        const page = snap.client?.page;
        if (snap.client?.settings) store.set("settings", snap.client.settings);
        if (!page?.path) throw new Error("that snapshot wasn't taken in the editor");
        store.set(`clip:${page.path}`, { inT: page.inT, outT: page.outT, captions: page.captions, layers: page.layers, t: page.t });
        location.replace(href({ name: "edit", path: page.path, t: page.t, in: page.inT ?? undefined, out: page.outT ?? undefined }));
      })
      .catch((e) => setError(String(e.message ?? e)));
  }, [id]);
  return <div className={error ? "error pad" : "muted pad"}>{error ?? `Loading snapshot ${id}…`}</div>;
}
