#!/usr/bin/env node
// Drive a throwaway headless Chrome over the DevTools protocol to look at the gifslop UI.
// No dependencies (Node 22+: global fetch + WebSocket). Fresh browser profile each run, so
// it never touches anyone's saved clips.
//
//   node tools/ui-check.mjs --url "http://localhost:8000/#/?q=kamp" --shot search.png
//   node tools/ui-check.mjs --url "http://localhost:8000/#/edit/<path>?t=12&in=10&out=14&panel=stickers" \
//        --clip "<path>" clip.json --click "Stick it to something" --drag .aim 0.5,0.1,0.65,0.35 \
//        --wait-gone ".follow .spinner" --shot followed.png --eval "document.querySelector('.follow').innerText"
//
// Steps run in the order given:
//   --url URL                 navigate (full page load)
//   --clip PATH FILE.json     seed localStorage["clip:PATH"] from a JSON file, then reload
//   --size WxH                viewport (default 1500x1050); add "m" for mobile, e.g. 390x844m
//   --sleep MS                wait
//   --click TEXT              click the first visible button/link whose text contains TEXT
//   --drag SEL x0,y0,x1,y1    mouse-drag across element SEL (coordinates as fractions of it)
//   --wheel SEL DELTA         scroll-wheel over element SEL (negative = zoom in on the timeline)
//   --wait-for SEL / --wait-gone SEL   poll (up to 120 s) until SEL exists / no longer exists
//   --eval JS                 evaluate JS in the page and print the result
//   --shot FILE.png           screenshot
// Env: CHROME=path to Chrome/Edge/Chromium if it isn't found automatically.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CANDIDATES = [
  process.env.CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);
const chrome = CANDIDATES.find((p) => existsSync(p));
if (!chrome) {
  console.error("No Chrome/Edge/Chromium found; set CHROME=/path/to/browser");
  process.exit(2);
}

const args = process.argv.slice(2);
if (!args.length || args.includes("--help")) {
  console.log(readFileSync(new URL(import.meta.url)).toString().split("\n").slice(1, 24).join("\n"));
  process.exit(0);
}

const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), "gifslop-ui-"));
const proc = spawn(chrome, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const done = (code) => {
  try {
    proc.kill();
  } catch {}
  setTimeout(() => {
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {}
    process.exit(code);
  }, 300);
};

let target;
for (let i = 0; i < 60 && !target; i++) {
  try {
    target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
  } catch {}
  if (!target) await sleep(250);
}
if (!target) {
  console.error("Chrome didn't start");
  done(2);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0;
const pending = new Map();
ws.addEventListener("message", (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d), pending.delete(d.id);
});
const send = (method, params = {}) =>
  new Promise((r) => {
    const id = ++seq;
    pending.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });
const ev = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "eval failed");
  return r.result?.result?.value;
};
const rect = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return {x:r.left,y:r.top,w:r.width,h:r.height}; })()`);
const setSize = (spec) => {
  const m = /^(\d+)x(\d+)(m?)$/.exec(spec);
  if (!m) throw new Error(`bad --size ${spec}`);
  return send("Emulation.setDeviceMetricsOverride", { width: +m[1], height: +m[2], deviceScaleFactor: m[3] ? 2 : 1, mobile: !!m[3] });
};
const load = async (url) => {
  await send("Page.navigate", { url: "about:blank" });
  await sleep(200);
  await send("Page.navigate", { url });
  await sleep(4000);
};

await setSize("1500x1050");
let lastUrl = null;
try {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => args[++i];
    switch (a) {
      case "--url":
        lastUrl = next();
        await load(lastUrl);
        break;
      case "--clip": {
        const path = next();
        const json = readFileSync(next(), "utf8");
        await ev(`localStorage.setItem(${JSON.stringify("clip:" + path)}, ${JSON.stringify(json)})`);
        if (lastUrl) await load(lastUrl);
        break;
      }
      case "--size":
        await setSize(next());
        break;
      case "--sleep":
        await sleep(+next());
        break;
      case "--click": {
        const text = next();
        const r = await ev(`(() => { const els = [...document.querySelectorAll('button, a')].filter(e => e.offsetParent && e.textContent.includes(${JSON.stringify(text)})); const b = els[0]; if (!b) return 'missing'; if (b.disabled) return 'disabled: ' + (b.title || ''); b.click(); return 'clicked'; })()`);
        console.log(`click "${text}": ${r}`);
        await sleep(600);
        break;
      }
      case "--drag": {
        const sel = next();
        const [u0, v0, u1, v1] = next().split(",").map(Number);
        const r = await rect(sel);
        if (!r) {
          console.log(`drag: ${sel} not found`);
          break;
        }
        const p = (u, v) => ({ x: r.x + u * r.w, y: r.y + v * r.h });
        const s = p(u0, v0);
        const e = p(u1, v1);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: s.x, y: s.y });
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: s.x, y: s.y, button: "left", clickCount: 1 });
        for (let k = 1; k <= 8; k++)
          await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: s.x + ((e.x - s.x) * k) / 8, y: s.y + ((e.y - s.y) * k) / 8, button: "left", buttons: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: e.x, y: e.y, button: "left", clickCount: 1 });
        await sleep(400);
        break;
      }
      case "--wheel": {
        const r = await rect(next());
        const d = +next();
        if (r)
          for (let k = 0; k < 6; k++) {
            await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: r.x + r.w * 0.33, y: r.y + r.h / 2, deltaX: 0, deltaY: d / 6 });
            await sleep(120);
          }
        await sleep(1200);
        break;
      }
      case "--wait-for":
      case "--wait-gone": {
        const sel = next();
        const want = a === "--wait-for";
        const t0 = Date.now();
        while (Date.now() - t0 < 120000 && !!(await ev(`!!document.querySelector(${JSON.stringify(sel)})`)) !== want) await sleep(500);
        await sleep(500);
        break;
      }
      case "--eval":
        console.log(JSON.stringify(await ev(next()), null, 1));
        break;
      case "--shot": {
        const file = next();
        const r = await send("Page.captureScreenshot", { format: "png" });
        writeFileSync(file, Buffer.from(r.result.data, "base64"));
        console.log(`saved ${file}`);
        break;
      }
      default:
        throw new Error(`unknown step ${a}`);
    }
  }
} catch (e) {
  console.error(String(e));
  ws.close();
  done(1);
}
ws.close();
done(0);
