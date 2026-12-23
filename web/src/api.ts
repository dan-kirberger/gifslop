export type DirEntry = { name: string; path: string; library?: string };
export type FileEntry = {
  name: string;
  path: string;
  size: number;
  title: string;
  season?: number;
  episode?: number;
};
export type Listing = { path: string; dirs: DirEntry[]; files: FileEntry[] };
export type SearchHit = {
  kind: "show" | "folder" | "movie" | "episode" | "video";
  path: string;
  title: string;
  show: string;
  library: string;
  season?: number;
  episode?: number;
  count?: number;
  snippet?: string;
};

export type PromptCaption = { text: string; position: "top" | "bottom" };
export type PromptMoment = {
  episode: string;
  timestamp_ms: number;
  timestamp: number;
  quote: string;
  thumb_url: string;
};
export type PromptSource = SearchHit & { duration?: number; fps?: number; moment?: PromptMoment };
export type PromptPlan = {
  prompt: string;
  query: string;
  source: PromptSource | null;
  ambiguous: boolean;
  candidates: PromptSource[];
  search_source?: "library" | "frinkiac";
  frinkiac_query?: string;
  frinkiac_seasons?: string;
  start: number | null;
  end: number | null;
  format: "gif" | "mp4" | null;
  aspect: Aspect | null;
  captions: PromptCaption[];
  auto_captions: boolean;
  gpu_ok: boolean;
  warnings: string[];
  summary: string;
};

export type ThumbLayout = {
  interval: number;
  count: number;
  cols: number;
  rows: number;
  perTile: number;
  tiles: number;
  thumbW: number;
  thumbH: number;
};

export type MediaInfo = {
  key: string;
  path: string;
  name: string;
  title: string;
  season?: number;
  episode?: number;
  duration: number;
  fps: number;
  width: number;
  height: number;
  dar: number;
  codec: string;
  hdr: boolean;
  dv_profile: number | null;
  has_audio: boolean;
  tonemap: string;
  thumbs: ThumbLayout;
};

export type Caption = {
  id: string;
  text: string;
  x: number;
  y: number;
  size: number;
  color: string;
  stroke: string;
  uppercase: boolean;
  /** absolute source seconds; null/undefined = whole clip */
  start?: number | null;
  end?: number | null;
};

export type Segments = { cuts: number[]; pauses: [number, number][]; segments: [number, number][] };

export const isActive = (c: { start?: number | null; end?: number | null }, t: number) => c.start == null || c.end == null || (t >= c.start - 1e-3 && t < c.end);

export type StickerKind = "face" | "body" | "free";

export type Asset = {
  id: string;
  /** variations of one photo share a group (the first variation's id) */
  group: string;
  variant: string; // e.g. "Oval head, no background"
  name: string;
  width: number;
  height: number;
  created: number;
  sources: ("photo" | "cutout")[]; // originals kept for making more variations
  /** how this sticker snaps onto detected regions ("free" = no snapping, default for older stickers) */
  kind?: StickerKind;
  /** [x0, y0, x1, y1] fractions of the face inside the sticker image (for face-to-face alignment) */
  face_box?: number[] | null;
};

export type Region = { box: [number, number, number, number]; score: number };
export type RegionsResponse = {
  ok: boolean;
  t: number;
  faces: Region[];
  people: Region[];
  reason?: string;
};

/** Stickers grouped by photo, newest group first, variations oldest first. */
export function groupAssets(items: Asset[]): Asset[][] {
  const groups = new Map<string, Asset[]>();
  for (const a of [...items].sort((x, y) => x.created - y.created)) {
    const g = groups.get(a.group) ?? [];
    g.push(a);
    groups.set(a.group, g);
  }
  return [...groups.values()].sort((a, b) => Math.max(...b.map((x) => x.created)) - Math.max(...a.map((x) => x.created)));
}

export type Keyframe = {
  t: number; // absolute source seconds
  x: number; // centre, fraction of output width
  y: number; // centre, fraction of output height
  scale: number; // sticker height, fraction of output height
  rotation: number; // degrees clockwise
};

export type Layer = {
  id: string;
  /** appearances of the same sticker share a group (default: own id); the sticker card
   *  and timeline lane show them together, each keeps its own time, placement and follow */
  group?: string;
  asset: string;
  name: string;
  keyframes: Keyframe[];
  animate: boolean;
  flip: boolean;
  opacity: number;
  /** absolute source seconds; null/undefined = whole clip */
  start?: number | null;
  end?: number | null;
  /** moments where the sticker turns to face the other way (on top of `flip`) */
  flips?: number[];
  /** what the sticker follows, one entry per followed stretch (usually a camera shot),
   *  from the GPU worker (see layers.ts). Hidden wherever none of them has the object. */
  tracks?: Track[];
  /** @deprecated single follow from older saves; normalizeLayer() moves it into `tracks` */
  track?: Track | null;
};

/** One sample per tracked frame. x/y: object centre, s: object size (both fractions of the
 *  source frame / its height), r: rotation since the reference frame (deg clockwise),
 *  b: the object's bounding box (source fractions x0,y0,x1,y1). */
export type TrackFrame = { x: number; y: number; s: number; r: number; ok: boolean; b?: number[] };
export type Track = {
  start: number; // source seconds of frames[0]
  fps: number;
  ref_t: number; // the moment the sticker's own placement refers to
  frames: TrackFrame[];
  coverage: number; // share of frames where the object was found
  ref_box?: number[]; // what was found at ref_t (source fractions)
  /** frames are unsmoothed; `smooth` (0 exact … 1 floaty) is applied when reading them */
  raw?: boolean;
  smooth?: number;
  /** the sticker's placement at ref_t (in `crop`); the object's motion is applied to it */
  place?: Keyframe;
  /** hand corrections at other frames (same terms as `place`); it blends between them */
  nudges?: Keyframe[];
  /** part of the follow in use (source seconds); a later follow can take over the rest */
  from?: number;
  to?: number;
  /** crop the sticker's placement was made in, so it stays on the object if the crop changes */
  crop?: { x: number; y: number; w: number; h: number; aspect: number };
};

export type GpuStatus = { configured: boolean; ok: boolean; gpu?: string; error?: string };
export type VersionInfo = {
  version: string; // UTC build date-time, e.g. 2026.12.19-1717 (= image tag), or "dev"
  commit: string;
  built: string;
  repo: string;
  previous: { version: string; commit: string } | null;
  since: number | null; // when this version first started here
  changes: string; // link to what changed since `previous`
};
export type Status = { gifski: boolean; vulkan: boolean; gpu: GpuStatus; maxUploadMb?: number; webBuild?: string; version?: VersionInfo };

export type UploadItem = {
  id: string;
  file: string;
  path: string;
  name: string;
  title: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  has_audio: boolean;
  created: number;
  owner?: { id: string; name: string } | null;
  mine?: boolean;
};

export type Aspect = "source" | "1:1" | "9:16" | "16:9" | "4:3";

export type ExportSettings = {
  format: "gif" | "mp4";
  width: number;
  fps: number;
  aspect: Aspect;
  crop_pos: number;
  quality: number;
  /** only the person who made an export sees it */
  private?: boolean;
};

export type Job<R = ExportMeta> = {
  id: string;
  status: "queued" | "running" | "done" | "error";
  progress: number;
  stage: string;
  error: string | null;
  result: R | null;
};

export type ExportMeta = {
  id: string;
  file: string;
  format: "gif" | "mp4";
  name: string;
  source: string;
  start: number;
  end: number;
  width: number;
  height: number;
  size: number;
  created: number;
  owner?: { id: string; name: string } | null;
  private?: boolean;
  /** made by the person asking */
  mine?: boolean;
};

/** What the editor needs to reopen an export exactly as it was. */
export type ClipState = {
  inT: number | null;
  outT: number | null;
  t: number;
  captions: Caption[];
  layers: Layer[];
  settings?: Partial<ExportSettings>;
};

/** Who the server thinks you are (tailnet login, or your address). */
export type Me = { id: string; name: string; via: string; device: string; ip: string; pic?: string };

const q = (params: Record<string, string | number>) =>
  new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.detail) msg = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail);
    } catch {
      /* not json */
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export const api = {
  browse: (path: string) => json<Listing>(`/api/browse?${q({ path })}`),
  search: (text: string) => json<SearchHit[]>(`/api/search?${q({ q: text })}`),
  prompt: (prompt: string, path?: string, moment?: Pick<PromptMoment, "episode" | "timestamp_ms" | "quote">) =>
    json<PromptPlan>("/api/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt,
        ...(path ? { path } : {}),
        ...(moment ? { moment: { episode: moment.episode, timestamp_ms: moment.timestamp_ms, quote: moment.quote } } : {}),
      }),
    }),
  info: (path: string) => json<MediaInfo>(`/api/media/info?${q({ path })}`),
  shots: (path: string, start: number, dur: number) =>
    json<number[]>(`/api/media/shots?${q({ path, start, dur })}`),
  segments: (path: string, start: number, end: number) =>
    json<Segments>(`/api/media/segments?${q({ path, start: start.toFixed(3), end: end.toFixed(3) })}`),
  export: (body: object) =>
    json<Job>("/api/exports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  assets: () => json<Asset[]>("/api/assets"),
  uploadAsset: (name: string, blob: Blob, group = "", variant = "", kind: StickerKind | "" = "") =>
    json<Asset>(`/api/assets?${q(kind ? { name, group, variant, kind } : { name, group, variant })}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: blob,
    }),
  putAssetSource: (id: string, kind: "photo" | "cutout", blob: Blob) =>
    json(`/api/assets/${id}/source/${kind}`, { method: "PUT", body: blob }),
  renameAsset: (id: string, name: string) => json<Asset>(`/api/assets/${id}?${q({ name })}`, { method: "PATCH" }),
  updateAsset: (id: string, patch: { name?: string; kind?: StickerKind; face_box?: number[] | null }) =>
    json<Asset>(`/api/assets/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  deleteAsset: (id: string, wholeGroup = false) => json(`/api/assets/${id}?${q({ group: String(wholeGroup) })}`, { method: "DELETE" }),
  job: <R = ExportMeta>(id: string) => json<Job<R>>(`/api/jobs/${id}`),
  status: () => json<Status>("/api/status"),
  regions: (path: string, t: number) => json<RegionsResponse>(`/api/regions?${q({ path, t: t.toFixed(3) })}`),
  track: (body: { path: string; start: number; end: number; ref_t: number; box?: number[]; point?: number[]; raw?: boolean }) =>
    json<Job<Track>>("/api/track", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  transcribe: (path: string, start: number, end: number) =>
    json<Job<{ segments: { start: number; end: number; text: string }[] }>>("/api/transcribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, start, end }),
    }),
  cutout: async (image: Blob): Promise<Blob> => {
    const res = await fetch("/api/cutout", { method: "POST", body: image });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.detail ?? `${res.status} ${res.statusText}`);
    }
    return res.blob();
  },
  exports: () => json<ExportMeta[]>("/api/exports"),
  exportDetail: (id: string) => json<ExportMeta & { clip: ClipState }>(`/api/exports/${id}`),
  updateExport: (id: string, patch: { private?: boolean; name?: string }) =>
    json(`/api/exports/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }),
  uploads: () => json<UploadItem[]>("/api/uploads"),
  uploadMedia: (file: File, onProgress?: (frac: number) => void): Promise<UploadItem> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/uploads?${q({ filename: file.name })}`);
      if (file.type) xhr.setRequestHeader("content-type", file.type);
      xhr.upload.onprogress = (e) => {
        if (onProgress && e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
      };
      xhr.onerror = () => reject(new Error("upload failed (network error)"));
      xhr.onload = () => {
        let body: unknown = null;
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          /* not json */
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(body as UploadItem);
          return;
        }
        const detail = (body as { detail?: unknown } | null)?.detail;
        const msg =
          typeof detail === "string"
            ? detail
            : detail
              ? JSON.stringify(detail)
              : `${xhr.status} ${xhr.statusText}`;
        reject(new Error(msg));
      };
      xhr.send(file);
    }),
  deleteUpload: (id: string) => json(`/api/uploads/${id}`, { method: "DELETE" }),
  me: () => json<Me>("/api/me"),
  setMyName: (name: string) => json<Me>("/api/me", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) }),
  deleteExport: (id: string) => json(`/api/exports/${id}`, { method: "DELETE" }),
};

export const urls = {
  tile: (path: string, k: number) => `/api/media/tile?${q({ path, k })}`,
  frame: (path: string, t: number, w: number) => `/api/media/frame?${q({ path, t: t.toFixed(3), w })}`,
  proxy: (path: string, start: number, dur: number) =>
    `/api/media/proxy?${q({ path, start: start.toFixed(3), dur: dur.toFixed(3) })}`,
  asset: (id: string) => `/api/assets/${id}.png`,
  assetSource: (id: string, kind: "photo" | "cutout") => `/api/assets/${id}/source/${kind}`,
  exportFile: (id: string, download = false) => `/api/exports/${id}/file${download ? "?download=true" : ""}`,
};

export function fmtTime(t: number, withFrac = true): string {
  if (!isFinite(t)) return "--:--";
  const sign = t < 0 ? "-" : "";
  t = Math.abs(t);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = withFrac ? s.toFixed(2).padStart(5, "0") : String(Math.floor(s)).padStart(2, "0");
  return h ? `${sign}${h}:${String(m).padStart(2, "0")}:${ss}` : `${sign}${m}:${ss}`;
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function episodeLabel(f: { season?: number; episode?: number }): string {
  if (f.season == null || f.episode == null) return "";
  return `S${String(f.season).padStart(2, "0")}E${String(f.episode).padStart(2, "0")}`;
}

/** localStorage that never throws (private windows, blocked storage). */
export const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* ignore */
    }
  },
};

/** A time point the user can grab and move with the playhead. "cap" = any timed item (caption or sticker). */
export type AdjustTarget = { kind: "in" } | { kind: "out" } | { kind: "cap"; id: string; edge: "start" | "end" };

export const sameTarget = (a: AdjustTarget | null | undefined, b: AdjustTarget) =>
  !!a && a.kind === b.kind && (a.kind !== "cap" || (b.kind === "cap" && a.id === b.id && a.edge === b.edge));

/** Poll a job until it finishes. */
export async function waitJob<R>(job: Job<R>, onProgress?: (j: Job<R>) => void): Promise<R> {
  let j = job;
  while (j.status === "queued" || j.status === "running") {
    onProgress?.(j);
    await new Promise((r) => setTimeout(r, 500));
    j = await api.job<R>(j.id);
  }
  if (j.status === "error" || !j.result) throw new Error(j.error ?? "failed");
  return j.result;
}

let gpuCache: Promise<GpuStatus> | null = null;
/** GPU worker reachability (re-checked at most every 20 s). */
export function gpuStatus(): Promise<GpuStatus> {
  if (!gpuCache) {
    gpuCache = api.status().then((s) => s.gpu, () => ({ configured: false, ok: false }));
    setTimeout(() => (gpuCache = null), 20000);
  }
  return gpuCache;
}

/** Recent notable events/errors, included in debug snapshots. */
export const debugLog: { at: string; what: string; detail?: unknown }[] = [];
export function logDebug(what: string, detail?: unknown) {
  debugLog.push({ at: new Date().toISOString(), what, detail });
  if (debugLog.length > 50) debugLog.shift();
}
