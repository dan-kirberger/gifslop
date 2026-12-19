---
name: ui-check
description: Look at the gifslop UI in a throwaway headless Chrome (screenshots, clicks, box-drags, reading page text) to verify a UI change or reproduce a user's report, desktop or phone-sized. Use after any web/src change that affects what users see.
---

# Check the UI headlessly

`tools/ui-check.mjs` drives a fresh headless Chrome/Edge profile over the DevTools protocol.
It never touches anyone's real browser state. Steps run in order; see the header of the
script for all of them.

```sh
node tools/ui-check.mjs --url "http://localhost:8000/#/?q=kamp%20krusty" \
  --eval "document.querySelector('.search-results')?.innerText" --shot /tmp/search.png
```

Then **look at the screenshot** (read the PNG) — don't just trust that it saved.

## Recipes

**Editor with a clip and a sticker** — seed the browser's saved clip, then load the edit route:

```sh
cat > /tmp/clip.json <<'JSON'
{"inT": 339.84, "outT": 349.85, "t": 341, "captions": [],
 "layers": [{"id": "L1", "asset": "<asset id from /api/assets>", "name": "pal",
             "keyframes": [{"t": 341, "x": 0.2, "y": 0.7, "scale": 0.25, "rotation": 0}],
             "animate": false, "flip": false, "opacity": 1}]}
JSON
P="TV/The Simpsons/Season 4/The Simpsons - S04E01 - Kamp Krusty.avi"
node tools/ui-check.mjs \
  --url "http://localhost:8000/" --clip "$P" /tmp/clip.json \
  --url "http://localhost:8000/#/edit/$(node -p 'encodeURIComponent(process.argv[1])' "$P")?t=341&in=339.84&out=349.85&panel=stickers" \
  --click "Stick it to something" --drag .aim 0.5,0.08,0.66,0.34 \
  --wait-gone ".follow .spinner" --wheel .thumbs -1200 --shot /tmp/followed.png
```

- Navigating to a different `?t=` on the *same* clip doesn't move the playhead (the editor
  ignores same-path hash changes); every `--url` here is a full page load, which does.
- `--drag .aim u0,v0,u1,v1` boxes something in "pick what to follow" mode (fractions of the
  picture). Following needs the GPU worker (`/api/status` → `gpu.ok`).
- `--wheel .thumbs -1200` zooms the timeline in so bars/hatching are visible.
- Phone layout: `--size 390x844m`.

## Clean up

If a check exported something, delete just that export (`curl -X DELETE
localhost:8000/api/exports/<id>`); list `data/exports` before and after. Never delete or edit
the users' own exports or stickers.
