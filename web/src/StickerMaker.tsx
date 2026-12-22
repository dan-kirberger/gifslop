import { useCallback, useEffect, useRef, useState } from "react";
import { api, gpuStatus, urls, type Asset, type GpuStatus, type StickerKind } from "./api";

type Shape = "oval" | "circle" | "square" | "whole";
type KindChoice = "" | StickerKind;
const KINDS: { id: KindChoice; label: string; title: string }[] = [
  { id: "", label: "Auto", title: "Guess automatically (picks Face if a face fills the sticker, otherwise Free)" },
  { id: "face", label: "Face", title: "Snaps onto detected faces in the video (face-to-face alignment)" },
  { id: "body", label: "Body", title: "Snaps onto detected people, fitted to their height" },
  { id: "free", label: "Free", title: "No snapping — place anywhere by hand" },
];
const SHAPES: { id: Shape; label: string }[] = [
  { id: "oval", label: "Oval head" },
  { id: "circle", label: "Circle" },
  { id: "square", label: "Square" },
  { id: "whole", label: "Whole image" },
];
const OUTLINES = [
  { id: 0, label: "None" },
  { id: 0.025, label: "Thin" },
  { id: 0.05, label: "Thick" },
];
const STAGE = 420;
const OUT_H = 600;

function frameSize(shape: Shape, img: HTMLImageElement | null) {
  if (shape === "oval") return { w: 240, h: 320 };
  if (shape === "whole" && img) {
    const k = Math.min(340 / img.naturalWidth, 340 / img.naturalHeight);
    return { w: img.naturalWidth * k, h: img.naturalHeight * k };
  }
  return { w: 300, h: 300 };
}

function shapePath(ctx: CanvasRenderingContext2D, shape: Shape, cx: number, cy: number, w: number, h: number) {
  ctx.beginPath();
  if (shape === "oval" || shape === "circle") ctx.ellipse(cx, cy, w / 2, h / 2, 0, 0, Math.PI * 2);
  else ctx.roundRect(cx - w / 2, cy - h / 2, w, h, shape === "square" ? Math.min(w, h) * 0.06 : 0);
}

/** Draw `img` with a white border hugging its silhouette (die-cut sticker look). */
function drawOutlined(ctx: CanvasRenderingContext2D, img: HTMLImageElement, x: number, y: number, w: number, h: number, b: number) {
  if (b > 0) {
    const sil = document.createElement("canvas");
    sil.width = Math.ceil(w);
    sil.height = Math.ceil(h);
    const sx = sil.getContext("2d")!;
    sx.drawImage(img, 0, 0, w, h);
    sx.globalCompositeOperation = "source-in";
    sx.fillStyle = "#fff";
    sx.fillRect(0, 0, w, h);
    for (const r of [b, b * 0.5]) {
      for (let i = 0; i < 32; i++) {
        const a = (i / 32) * Math.PI * 2;
        ctx.drawImage(sil, x + Math.cos(a) * r, y + Math.sin(a) * r);
      }
    }
  }
  ctx.drawImage(img, x, y, w, h);
}

/** Upload / paste / drop a photo, frame it in a head-shaped cut-out, save it to the sticker library.
 *  With `group`, it reopens that sticker's kept photo to make more versions of it. */
export default function StickerMaker({
  onClose,
  onSaved,
  onChange,
  group,
}: {
  onClose: () => void;
  onSaved: (a: Asset) => void;
  onChange?: () => void;
  group?: Asset[];
}) {
  const [photo, setPhoto] = useState<HTMLImageElement | null>(null);
  const [cut, setCut] = useState<{ img: HTMLImageElement; blob: Blob | null } | null>(null); // background removed
  const [useCut, setUseCut] = useState(false);
  const img = useCut && cut ? cut.img : photo;
  const [shape, setShape] = useState<Shape>("oval");
  const [kind, setKind] = useState<KindChoice>("");
  const [outline, setOutline] = useState(0.025);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [name, setName] = useState(group?.[0].name ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cutting, setCutting] = useState(false);
  const [gpu, setGpu] = useState<GpuStatus | null>(null);
  // the group this photo's versions are saved into (set after the first save of a new sticker)
  const [groupId, setGroupId] = useState<string | null>(group?.[0].group ?? null);
  const [versions, setVersions] = useState<Asset[]>(group ?? []);
  const stored = useRef({ photo: group?.[0].sources.includes("photo") ?? false, cutout: group?.[0].sources.includes("cutout") ?? false });
  const fileBlob = useRef<Blob | null>(null);
  useEffect(() => {
    gpuStatus().then(setGpu);
  }, []);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const loadImage = (blob: Blob) =>
    new Promise<HTMLImageElement>((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error("couldn't read that image"));
      im.src = URL.createObjectURL(blob);
    });

  const loadFile = useCallback((file: File | Blob | null | undefined) => {
    if (!file || !file.type.startsWith("image/")) return;
    loadImage(file).then((im) => {
      fileBlob.current = file;
      setCut(null);
      setUseCut(false);
      setPhoto(im);
      setZoom(1);
      setPan({ x: 0, y: 0 });
      if ("name" in file && file.name) setName((n) => n || file.name.replace(/\.[^.]+$/, "").slice(0, 40));
      setTimeout(() => nameRef.current?.focus(), 0);
    });
  }, []);

  // reopening an existing sticker: its kept photo (or, for old stickers, the sticker itself)
  useEffect(() => {
    if (!group) return;
    const main = group[0];
    if (!main.sources.includes("photo")) setShape("whole"); // older sticker: the cut-out itself is all we have
    const photoUrl = main.sources.includes("photo") ? urls.assetSource(main.id, "photo") : urls.asset(main.id);
    fetch(photoUrl)
      .then((r) => r.blob())
      .then(async (b) => {
        fileBlob.current = b;
        setPhoto(await loadImage(b));
        if (main.sources.includes("cutout")) {
          const cb = await fetch(urls.assetSource(main.id, "cutout")).then((r) => r.blob());
          setCut({ img: await loadImage(cb), blob: null });
        }
      })
      .catch((e) => setError(String(e.message ?? e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (group) return;
      const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith("image/"));
      if (item) loadFile(item.getAsFile());
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("paste", onPaste);
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("paste", onPaste);
      removeEventListener("keydown", onKey);
    };
  }, [loadFile, onClose, group]);

  const fs = frameSize(shape, img);
  const placement = () => {
    if (!img) return null;
    const cover = Math.max(fs.w / img.naturalWidth, fs.h / img.naturalHeight);
    const s = shape === "whole" ? fs.w / img.naturalWidth : cover * zoom;
    return { s, x: shape === "whole" ? 0 : pan.x, y: shape === "whole" ? 0 : pan.y };
  };

  // ---- draw the stage
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = devicePixelRatio || 1;
    c.width = STAGE * dpr;
    c.height = STAGE * dpr;
    const ctx = c.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, STAGE, STAGE);
    const cx = STAGE / 2;
    const cy = STAGE / 2;
    const pl = placement();
    if (img && pl) {
      const dw = img.naturalWidth * pl.s;
      const dh = img.naturalHeight * pl.s;
      if (shape === "whole") {
        drawOutlined(ctx, img, cx - dw / 2, cy - dh / 2, dw, dh, outline * fs.h);
      } else {
      ctx.globalAlpha = 0.3;
      ctx.drawImage(img, cx + pl.x - dw / 2, cy + pl.y - dh / 2, dw, dh);
      ctx.globalAlpha = 1;
      if (outline) {
        const b = outline * fs.h;
        shapePath(ctx, shape, cx, cy, fs.w + 2 * b, fs.h + 2 * b);
        ctx.fillStyle = "#fff";
        ctx.fill();
      }
      ctx.save();
      shapePath(ctx, shape, cx, cy, fs.w, fs.h);
      ctx.clip();
      ctx.drawImage(img, cx + pl.x - dw / 2, cy + pl.y - dh / 2, dw, dh);
      ctx.restore();
      }
    }
    if (shape === "whole" && img) return;
    ctx.setLineDash([6, 5]);
    ctx.strokeStyle = "rgba(255,255,255,0.7)";
    shapePath(ctx, shape, cx, cy, fs.w, fs.h);
    ctx.stroke();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [img, shape, zoom, pan, outline, fs.w, fs.h]);

  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  const removeBackground = async () => {
    if (cut) {
      setUseCut(true); // already made (or kept from before): no GPU needed
      setShape("whole");
      return;
    }
    if (!fileBlob.current) return;
    setCutting(true);
    setError(null);
    try {
      const png = await api.cutout(fileBlob.current);
      setCut({ img: await loadImage(png), blob: png });
      setUseCut(true);
      setShape("whole");
      setOutline((o) => o || 0.025);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setCutting(false);
    }
  };

  const describe = () =>
    [SHAPES.find((x) => x.id === shape)!.label, useCut && "no background", outline === 0 && "no outline"].filter(Boolean).join(", ");

  const save = async (another = false) => {
    const pl = placement();
    if (!img || !pl) return;
    setSaving(true);
    setError(null);
    try {
      const k = OUT_H / fs.h;
      const b = outline * fs.h * k;
      const W = Math.round(fs.w * k + 2 * b);
      const H = Math.round(fs.h * k + 2 * b);
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const ctx = c.getContext("2d")!;
      const cx = W / 2;
      const cy = H / 2;
      const dw = img.naturalWidth * pl.s * k;
      const dh = img.naturalHeight * pl.s * k;
      if (shape === "whole") {
        drawOutlined(ctx, img, b, b, dw, dh, b);
      } else {
        if (outline) {
          shapePath(ctx, shape, cx, cy, W, H);
          ctx.fillStyle = "#fff";
          ctx.fill();
        }
        shapePath(ctx, shape, cx, cy, fs.w * k, fs.h * k);
        ctx.clip();
        ctx.drawImage(img, cx + pl.x * k - dw / 2, cy + pl.y * k - dh / 2, dw, dh);
      }
      const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
      if (!blob) throw new Error("couldn't render the sticker");
      const a = await api.uploadAsset(name.trim() || "sticker", blob, groupId ?? "", describe(), kind);
      setGroupId(a.group);
      // keep the originals so more versions can be made later from the library
      if (!stored.current.photo && fileBlob.current) {
        await api.putAssetSource(a.id, "photo", fileBlob.current);
        stored.current.photo = true;
      }
      if (!stored.current.cutout && cut?.blob) {
        await api.putAssetSource(a.id, "cutout", cut.blob);
        stored.current.cutout = true;
      }
      if (another) {
        setVersions((v) => [...v, a]);
        onChange?.();
      } else onSaved(a);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal maker">
        <div className="modal-head">
          <h2>{group ? `Another version of “${group[0].name}”` : groupId ? `Versions of “${name || "sticker"}”` : "New sticker"}</h2>
          <button className="link muted" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="maker-body">
          <div
            className={`maker-stage ${img ? "" : "empty"}`}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              loadFile(e.dataTransfer.files[0]);
            }}
          >
            <canvas
              ref={canvasRef}
              style={{ width: STAGE, height: STAGE }}
              onPointerDown={(e) => {
                if (!img || shape === "whole") return;
                drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const d = drag.current;
                if (d) setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y });
              }}
              onPointerUp={() => (drag.current = null)}
              onWheel={(e) => img && shape !== "whole" && setZoom((z) => Math.min(6, Math.max(1, z * Math.exp(-e.deltaY * 0.0015))))}
            />
            {!img && (
              <div className="stage-empty">
                <p>Drop a photo here, paste one (Ctrl+V), or</p>
                <button className="primary" onClick={() => fileRef.current?.click()}>
                  Choose a photo…
                </button>
              </div>
            )}
          </div>
          <div className="maker-side">
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => loadFile(e.target.files?.[0])} />
            {img && !groupId && (
              <button className="small" onClick={() => fileRef.current?.click()}>
                Use a different photo
              </button>
            )}
            {img &&
              (useCut ? (
                <button className="small" onClick={() => setUseCut(false)}>
                  ↺ Put the background back
                </button>
              ) : (
                <button
                  className="cutout-btn"
                  disabled={cutting || (!cut && !gpu?.ok)}
                  title={cut ? "Use the cut-out made earlier" : gpu?.ok ? "Cut the person/thing out of the photo" : "Needs the GPU worker to be running"}
                  onClick={removeBackground}
                >
                  {cutting ? (
                    <>
                      <span className="spinner" /> Cutting out… (first time takes a minute)
                    </>
                  ) : (
                    "✨ Remove background"
                  )}
                </button>
              ))}
            <label className="block">
              Cut-out shape
              <div className="seg">
                {SHAPES.map((s) => (
                  <button key={s.id} className={shape === s.id ? "active" : ""} onClick={() => setShape(s.id)}>
                    {s.label}
                  </button>
                ))}
              </div>
            </label>
            {shape !== "whole" && (
              <label className="block">
                Zoom
                <input type="range" min={1} max={6} step={0.01} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} />
              </label>
            )}
            <label className="block">
              Sticker outline
              <div className="seg">
                {OUTLINES.map((o) => (
                  <button key={o.id} className={outline === o.id ? "active" : ""} onClick={() => setOutline(o.id)}>
                    {o.label}
                  </button>
                ))}
              </div>
            </label>
            <label className="block">
              Snaps to
              <div className="seg">
                {KINDS.map((k) => (
                  <button key={k.id || "auto"} className={kind === k.id ? "active" : ""} title={k.title} onClick={() => setKind(k.id)}>
                    {k.label}
                  </button>
                ))}
              </div>
            </label>
            <label className="block">
              Name
              <input
                ref={nameRef}
                type="search"
                placeholder="e.g. Dave's face"
                value={name}
                disabled={!!groupId}
                title={groupId ? "Versions share the sticker's name (rename it in the library)" : undefined}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && img && save()}
              />
            </label>
            <p className="muted small">
              {!img
                ? "Tip: a straight-on face photo works best."
                : shape === "whole"
                  ? "The whole picture becomes the sticker. Pick a shape to frame just the face."
                  : "Drag the photo to line the face up inside the dashed shape; scroll to zoom."}
            </p>
            {versions.length > 0 && (
              <div className="block">
                <span className="muted small">Versions saved so far</span>
                <div className="maker-versions">
                  {versions.map((v) => (
                    <img key={v.id} src={urls.asset(v.id)} alt={v.variant} title={v.variant || "original"} />
                  ))}
                </div>
              </div>
            )}
            {error && <div className="error small">{error}</div>}
            <button className="primary wide" disabled={!img || saving} onClick={() => save()}>
              {saving ? "Saving…" : groupId ? `Save this version (${describe()})` : "Save to sticker library"}
            </button>
            <button className="wide" disabled={!img || saving} onClick={() => save(true)} title="Keep this one and stay here to make another version: different shape, with/without background…">
              ＋ Save, then make another version
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
