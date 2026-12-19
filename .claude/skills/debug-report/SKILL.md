---
name: debug-report
description: Diagnose a gifslop problem a user reports — from a 🐞 snapshot id, a pasted URL, a screenshot, or "X didn't work" — by reading the snapshot, server log, job results and identity info, then reproducing it. Use whenever the user describes a quirk or error in the app.
---

# Diagnose a user report

Work from evidence on the server before guessing. Users are often on another device
(phone/laptop over Tailscale) and may be running a stale page.

## 1. Gather

- **🐞 snapshot** ("gifslop debug snapshot 20261218-…"): `data/debug/<id>.json` has the
  page URL, editor state (t, in/out, captions, layers incl. tracks), recent client log,
  recent server requests with error details, failed jobs, GPU health. `#/debug/<id>` in a
  browser restores that state.
- **A pasted URL**: the edit route carries `t`, `in`, `out`, `panel`; open it with the
  `ui-check` skill. Saved clip drafts are in *their* browser's localStorage, not on the server.
- **Server log**: `data/server.log` (uvicorn access log). Requests show the caller's tailnet IP;
  `curl -s 'localhost:8000/api/me?debug=true'` lists recent callers and who they resolved to.
- **Jobs** stay in memory until restart: `curl -s localhost:8000/api/jobs/<id>` (ids appear in
  the log as `GET /api/jobs/<id>`). For tracking jobs, print the found/lost pattern:

```sh
curl -s localhost:8000/api/jobs/<id> | uv run --project server python -c "
import json,sys; r=json.load(sys.stdin)['result']
print(r['start'], r['fps'], r['ref_t'], r['coverage']); print(''.join('#' if f['ok'] else '.' for f in r['frames']))"
```

- **Shot cuts** around a time: `curl -s "localhost:8000/api/media/shots?path=<urlenc path>&start=330&dur=30"`
- **Frames** to see what's on screen: `/api/media/frame?path=…&t=…&w=320`; tile several with
  `ffmpeg -i f%d.jpg -vf tile=4x2 sheet.jpg` and look at it.

## 2. Check the usual suspects

- Stale UI: does the error text/UI they show exist in the current source? If not, they need
  a reload (the update banner should offer it).
- Off-grid times (shot cuts from proxy chunks), false cuts from fast motion.
- One-follow-per-stretch rules (`insertTrack`), appearances (`group`), hidden spans.
- GPU worker down → features should say so, not fail mysteriously.

## 3. Reproduce, fix, verify

Reproduce with `ui-check` on the same clip/times, fix, add a test where the logic is pure
(`server/tests`, `web/src/*.test.ts`), rebuild/restart (`run-gifslop`), re-run the repro.
Explain the cause to the user in plain terms, including what they'll need to redo (old saved
state doesn't change by itself).
