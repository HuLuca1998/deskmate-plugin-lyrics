import { searchLyrics } from "../index.ts";
import type { HttpFn } from "../http.ts";
import type { Lyrics, SourceName } from "../model.ts";
import type { BackendContext, NowPlaying, PageContext } from "./deskmate.ts";

// 歌词的取和存：
// - 歌词存在 ctx.cache（~/.deskmate/cache/plugins/lyrics/cache.json，上限 16 MB），与用户配置/偏移完全隔离；
// - 单曲按哈希槽（s:<规范歌名歌手> / t:<trackKey>）独立键读写，避免每次切歌全量读写整包缓存；
// - 最多留 MAX_CACHED（500）首，命中有歌词时永不过期并刷新 LRU 时间，常听的歌几乎永远不用重拉；
// - 跨播放器播放同一首歌（歌名+歌手+相近时长一致）也能直接命中同一份本地缓存；
// - 查不到（null）只保留 MISS_TTL_MS（30 分钟），避免偶发断网后一直当成没词；
// - 升级后首次读取会自动把旧版 ctx.data("lyrics") 里的缓存迁到 ctx.cache 并释放 data.json 空间。

const MAX_CACHED = 500;
const LEGACY_LYRICS_KEY = "lyrics";
const OFFSETS_KEY = "offsets";
const LRU_KEY = "lru";
// 查过没有的，过这么久再查一次：那一次可能只是断网，不能一直当成「这首没有歌词」
const MISS_TTL_MS = 30 * 60_000;
// 命中后距离上次触碰超过 1 小时再更新 LRU，免得暂停/续播反复写盘
const LRU_TOUCH_INTERVAL_MS = 60 * 60_000;

interface Cached {
  lyrics: Lyrics | null;
  at: number;
}

type TrackRef = Pick<NowPlaying, "trackKey" | "title" | "artist" | "durationMs">;

type StorageContext = Pick<PageContext, "data" | "cache">;

const migrated = new WeakSet<StorageContext>();

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

// 双 32 位 FNV-1a 组 64 位十六进制，只含 [0-9a-f]，天然符合 ctx.cache 键名正则 ^[A-Za-z0-9_.:-]{1,128}$
function hash64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + ((i + 1) & 0xff)), 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function normText(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** 规范歌曲槽位：同一首歌换播放器（如 Apple Music → 网易云）也直接命中同一份缓存 */
export function songSlot(ref: TrackRef): string | undefined {
  const title = normText(ref.title);
  if (!title) return undefined;
  const artist = normText(ref.artist);
  const bucket = ref.durationMs && ref.durationMs > 0 ? Math.round(ref.durationMs / 15_000) : 0;
  return `s:${hash64(`${title}\n${artist}\n${bucket}`)}`;
}

/** 按 trackKey 哈希的精确槽位（向后兼容只传 trackKey 的调用） */
export function trackSlot(trackKey: string): string {
  return `t:${hash64(trackKey)}`;
}

function candidateSlots(keyOrRef: string | TrackRef): string[] {
  if (typeof keyOrRef === "string") return [trackSlot(keyOrRef)];
  const slots: string[] = [];
  const s = songSlot(keyOrRef);
  if (s) slots.push(s);
  slots.push(trackSlot(keyOrRef.trackKey));
  return slots;
}

function primarySlot(ref: TrackRef): string {
  return songSlot(ref) ?? trackSlot(ref.trackKey);
}

function isCached(v: unknown): v is Cached {
  const r = record(v);
  return typeof r.at === "number" && (r.lyrics === null || (typeof r.lyrics === "object" && r.lyrics !== null));
}

function readLruMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(record(raw))) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** 一次性把旧版存在 data.json("lyrics") 里的缓存迁到独立 ctx.cache，不丢用户已缓存歌词 */
async function ensureMigrated(ctx: StorageContext): Promise<void> {
  if (migrated.has(ctx)) return;
  migrated.add(ctx);
  try {
    const legacy = record(await ctx.data.read(LEGACY_LYRICS_KEY));
    const entries = Object.entries(legacy);
    if (!entries.length) return;
    const lru = readLruMap(await ctx.cache.read(LRU_KEY));
    for (const [trackKey, raw] of entries) {
      if (!isCached(raw)) continue;
      const slot = trackSlot(trackKey);
      if (lru[slot] === undefined) {
        await ctx.cache.write(slot, raw);
        lru[slot] = raw.at;
      }
    }
    await ctx.cache.write(LRU_KEY, lru);
    await ctx.data.write(LEGACY_LYRICS_KEY, null);
  } catch {
    // 迁移失败不影响主流程，下次再试
  }
}

async function touchLru(ctx: StorageContext, slot: string, now: number): Promise<void> {
  const lru = readLruMap(await ctx.cache.read(LRU_KEY));
  if (lru[slot] !== undefined && now - lru[slot] < LRU_TOUCH_INTERVAL_MS) return;
  lru[slot] = now;
  await ctx.cache.write(LRU_KEY, lru);
}

async function evictOverflow(ctx: StorageContext, lru: Record<string, number>, limit: number): Promise<Record<string, number>> {
  const sorted = Object.entries(lru).sort((a, b) => b[1] - a[1]);
  if (sorted.length <= limit) return lru;
  const kept = sorted.slice(0, limit);
  const dropped = sorted.slice(limit);
  for (const [oldSlot] of dropped) {
    await ctx.cache.write(oldSlot, null).catch(() => {});
  }
  return Object.fromEntries(kept);
}

async function writeCacheSlot(ctx: StorageContext, slot: string, entry: Cached, maxEntries = MAX_CACHED): Promise<void> {
  const lru = readLruMap(await ctx.cache.read(LRU_KEY));
  lru[slot] = entry.at;
  const trimmed = await evictOverflow(ctx, lru, maxEntries);
  try {
    await ctx.cache.write(slot, entry);
  } catch {
    // 若接近 16 MB 限额，腾出最旧的 20% 后重试一次
    const reduced = await evictOverflow(ctx, trimmed, Math.max(10, Math.floor(Object.keys(trimmed).length * 0.8)));
    reduced[slot] = entry.at;
    await ctx.cache.write(slot, entry);
    await ctx.cache.write(LRU_KEY, reduced);
    return;
  }
  await ctx.cache.write(LRU_KEY, trimmed);
}

// 后台的 ctx.http.fetch 由 Node fetch 实现，能带各源需要的 Referer、User-Agent、Cookie。
function hostHttp(ctx: BackendContext): HttpFn {
  return (req) =>
    ctx.http.fetch(req.url, {
      method: req.method ?? "GET",
      headers: req.headers ?? {},
      ...(req.body !== undefined ? { body: req.body } : {}),
    });
}

// 缓存里的一首：歌词；null 是查过、没有；undefined 是没查过或「没有」已经过期
export async function cachedLyrics(
  ctx: StorageContext,
  keyOrRef: string | TrackRef,
  now = Date.now(),
): Promise<Lyrics | null | undefined> {
  await ensureMigrated(ctx);
  for (const slot of candidateSlots(keyOrRef)) {
    const hit = await ctx.cache.read(slot);
    if (!isCached(hit)) continue;
    if (hit.lyrics === null && now - hit.at > MISS_TTL_MS) continue;
    if (hit.lyrics !== null) void touchLru(ctx, slot, now).catch(() => {});
    return hit.lyrics;
  }
  return undefined;
}

// 后台换歌时查词并写入隔离缓存，手动刷新时跳过缓存。
export async function loadLyrics(
  ctx: BackendContext,
  np: NowPlaying,
  sources: SourceName[],
  opts: { signal?: AbortSignal; fresh?: boolean; maxCached?: number } = {},
): Promise<Lyrics | null> {
  if (!opts.fresh) {
    const hit = await cachedLyrics(ctx, np);
    if (hit !== undefined) return hit;
  }
  const result = await searchLyrics(
    {
      title: np.title,
      artist: np.artist,
      ...(np.album ? { album: np.album } : {}),
      ...(np.durationMs ? { durationMs: np.durationMs } : {}),
    },
    { http: hostHttp(ctx), sources, ...(opts.signal ? { signal: opts.signal } : {}) },
  );
  opts.signal?.throwIfAborted();
  const lyrics = result?.lyrics ?? null;
  const entry: Cached = { lyrics, at: Date.now() };
  await ensureMigrated(ctx);
  await writeCacheSlot(ctx, primarySlot(np), entry, opts.maxCached ?? MAX_CACHED);
  return lyrics;
}

// 页面按缓存事件等待后台查词。返回、超时、取消时释放订阅。
export async function waitLyrics(
  ctx: StorageContext,
  keyOrRef: string | TrackRef,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Lyrics | null> {
  opts.signal?.throwIfAborted();
  const cache = ctx.cache;
  return new Promise<Lyrics | null>((resolve, reject) => {
    let done = false;
    let reading = false;
    let dirty = false;
    let unsubscribe: (() => void) | undefined;
    const finish = (value: Lyrics | null, error?: unknown): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe?.();
      opts.signal?.removeEventListener("abort", abort);
      if (error !== undefined) reject(error);
      else resolve(value);
    };
    const abort = (): void => finish(null, opts.signal?.reason);
    const timer = setTimeout(() => finish(null), opts.timeoutMs ?? 20_000);
    const read = async (): Promise<void> => {
      dirty = true;
      if (reading || done) return;
      reading = true;
      try {
        while (dirty && !done) {
          dirty = false;
          const hit = await cachedLyrics(ctx, keyOrRef);
          if (hit !== undefined) finish(hit);
        }
      } catch (error) {
        finish(null, error);
      } finally {
        reading = false;
      }
    };
    // 先订阅再读，避免首次读取期间的写入被漏掉。
    const slots = candidateSlots(keyOrRef);
    unsubscribe = cache.onChange((key) => {
      if (key === null || slots.includes(key)) void read();
    });
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
    else void read();
  });
}

// 这一首单独调的偏移（毫秒）：桌面卡片上的 − / + 调的是它，存在 data.json（清理缓存时保留）
export async function trackOffset(ctx: Pick<StorageContext, "data">, key: string): Promise<number> {
  const v = record(await ctx.data.read(OFFSETS_KEY))[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export async function saveTrackOffset(ctx: Pick<StorageContext, "data">, key: string, ms: number): Promise<void> {
  const offsets = { ...record(await ctx.data.read(OFFSETS_KEY)), [key]: ms };
  // 偏移只留最近的两百首，免得把 1MB data.json 吃掉
  const kept = Object.entries(offsets).slice(-200);
  await ctx.data.write(OFFSETS_KEY, Object.fromEntries(kept));
}
