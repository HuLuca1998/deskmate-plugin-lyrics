import { searchLyrics, type SearchResult } from "../index.ts";
import type { HttpFn, KeyValue } from "../http.ts";
import { allSources, type LyricLine, type Lyrics, type LyricWord, type MatchedSong, type SourceName } from "../model.ts";
import type { CommandContext, NowPlaying, PageContext } from "./deskmate.ts";

// 歌词的取和存：
// - 歌词存在 ctx.cache（~/.deskmate/cache/plugins/lyrics/cache.json，上限 16 MB），与用户配置/偏移完全隔离；
// - 单曲按哈希槽（s:<规范歌名歌手> / t:<trackKey>）独立键读写，避免每次切歌全量读写整包缓存；
// - 最多留 MAX_CACHED（500）首，命中有歌词时永不过期并刷新 LRU 时间，常听的歌几乎永远不用重拉；
// - 跨播放器播放同一首歌（歌名+歌手+相近时长一致）也能直接命中同一份本地缓存；
// - 查不到（null）只保留 MISS_TTL_MS（30 分钟），避免偶发断网后一直当成没词；
// - 差一档的结果（不带时间轴的、可能配的是另一个版本的）留 WEAK_TTL_MS（7 天）再查一次，查不到更好的就接着用；
// - 读回来的每一条都逐项检查（readLyrics）：盘上坏了、以后模型改了字段的当没缓存，不把怪东西交给页面；
// - 升级后首次读取会自动把旧版 ctx.data("lyrics") 里的缓存迁到 ctx.cache 并释放 data.json 空间。
// 命令和页面都用这一份：命令查词、写缓存，页面先读缓存，没有才 ctx.call 让命令去查。

const MAX_CACHED = 500;
const LEGACY_LYRICS_KEY = "lyrics";
const OFFSETS_KEY = "offsets";
const LRU_KEY = "lru";
// 查过没有的，过这么久再查一次：那一次可能只是断网，不能一直当成「这首没有歌词」
const MISS_TTL_MS = 30 * 60_000;
// 命中后距离上次触碰超过 1 小时再更新 LRU，免得暂停/续播反复写盘
const LRU_TOUCH_INTERVAL_MS = 60 * 60_000;
// 不带时间轴的、可能配的是另一个版本的：过这么久再查一次，说不定曲库里补上好的了
const WEAK_TTL_MS = 7 * 24 * 3_600_000;
// 单曲偏移最多留几首
const MAX_OFFSETS = 200;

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

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function readWord(v: unknown): LyricWord | undefined {
  const r = record(v);
  if (typeof r.text !== "string" || !finite(r.startMs) || !finite(r.endMs)) return undefined;
  return { text: r.text, startMs: r.startMs, endMs: r.endMs };
}

function readLine(v: unknown): LyricLine | undefined {
  const r = record(v);
  if (typeof r.text !== "string" || !finite(r.startMs) || !finite(r.endMs)) return undefined;
  const line: LyricLine = { startMs: r.startMs, endMs: r.endMs, text: r.text };
  if (Array.isArray(r.words) && r.words.length > 0) {
    const words: LyricWord[] = [];
    for (const raw of r.words) {
      const w = readWord(raw);
      if (!w) return undefined;
      words.push(w);
    }
    line.words = words;
  }
  if (typeof r.translation === "string") line.translation = r.translation;
  return line;
}

function readMatched(v: unknown): MatchedSong | undefined {
  const r = record(v);
  if (typeof r.title !== "string" || typeof r.album !== "string" || !Array.isArray(r.artists)) return undefined;
  const m: MatchedSong = { title: r.title, artists: r.artists.filter((a): a is string => typeof a === "string"), album: r.album };
  if (finite(r.durationMs)) m.durationMs = r.durationMs;
  return m;
}

/**
 * 存盘读回来的一份歌词：逐项看类型，照模型重新拼一份干净的；有一项不对整份不要（当没缓存，重查）。
 * 以前只看「lyrics 是个对象」，盘上坏了的数据会一路走到页面的 lines.map 才抛错。行必须按起点升序（lineIndexAt 靠它二分）。
 */
export function readLyrics(v: unknown): Lyrics | undefined {
  const r = record(v);
  if (!allSources.includes(r.source as SourceName) || typeof r.songId !== "string" || !Array.isArray(r.lines)) return undefined;
  if (typeof r.synced !== "boolean" || typeof r.wordByWord !== "boolean") return undefined;
  const lines: LyricLine[] = [];
  for (const raw of r.lines) {
    const line = readLine(raw);
    if (!line || line.startMs < (lines.at(-1)?.startMs ?? 0)) return undefined;
    lines.push(line);
  }
  const out: Lyrics = { source: r.source as SourceName, songId: r.songId, lines, synced: r.synced, wordByWord: r.wordByWord };
  const matched = readMatched(r.matched);
  if (matched) out.matched = matched;
  if (r.doubt === true) out.doubt = true;
  return out;
}

function readCached(v: unknown): Cached | undefined {
  const r = record(v);
  if (!finite(r.at)) return undefined;
  if (r.lyrics === null) return { lyrics: null, at: r.at };
  const lyrics = readLyrics(r.lyrics);
  return lyrics ? { lyrics, at: r.at } : undefined;
}

// 差一档的结果：能用，但值得过一阵再查查有没有更好的
const isWeak = (lyrics: Lyrics): boolean => !lyrics.synced || lyrics.doubt === true;

function expired(entry: Cached, now: number): boolean {
  if (entry.lyrics === null) return now - entry.at > MISS_TTL_MS;
  return isWeak(entry.lyrics) && now - entry.at > WEAK_TTL_MS;
}

// 同一个进程里并发的几条命令（页面要歌词、组件触发器）各自读改写 LRU 表、偏移表会互相盖掉：排成一条链，一个做完再做下一个。
// 跨进程、页面和命令之间管不到（各是各的模块实例），那边丢一次 LRU 时间不要紧。
let writeQueue: Promise<unknown> = Promise.resolve();

function queued<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.catch(() => {});
  return run;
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
      const entry = readCached(raw);
      if (!entry) continue;
      const slot = trackSlot(trackKey);
      if (lru[slot] === undefined) {
        await ctx.cache.write(slot, entry);
        lru[slot] = entry.at;
      }
    }
    await ctx.cache.write(LRU_KEY, lru);
    await ctx.data.write(LEGACY_LYRICS_KEY, null);
  } catch {
    // 迁移失败不影响主流程，下次再试
  }
}

function touchLru(ctx: StorageContext, slot: string, now: number): Promise<void> {
  return queued(async () => {
    const lru = readLruMap(await ctx.cache.read(LRU_KEY));
    if (lru[slot] !== undefined && now - lru[slot] < LRU_TOUCH_INTERVAL_MS) return;
    lru[slot] = now;
    await ctx.cache.write(LRU_KEY, lru);
  });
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

function writeCacheSlot(ctx: StorageContext, slot: string, entry: Cached, maxEntries = MAX_CACHED): Promise<void> {
  return queued(async () => {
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
  });
}

// 命令的 ctx.http.fetch 由 Node fetch 实现，能带各源需要的 Referer、User-Agent、Cookie。
function hostHttp(ctx: Pick<CommandContext, "http">): HttpFn {
  return (req) =>
    ctx.http.fetch(req.url, {
      method: req.method ?? "GET",
      headers: req.headers ?? {},
      ...(req.body !== undefined ? { body: req.body } : {}),
    });
}

// 查词那层要留过进程的小东西（QQ 的匿名会话）放 ctx.cache：主人清缓存时一起清掉
function cacheStore(ctx: Pick<StorageContext, "cache">): KeyValue {
  return { read: (key) => ctx.cache.read(key), write: (key, value) => ctx.cache.write(key, value) };
}

// 缓存里的一首：歌词；null 是查过、没有；undefined 是没查过、过期了、或读回来的不成样子
export async function cachedLyrics(
  ctx: StorageContext,
  keyOrRef: string | TrackRef,
  now = Date.now(),
): Promise<Lyrics | null | undefined> {
  await ensureMigrated(ctx);
  for (const slot of candidateSlots(keyOrRef)) {
    const hit = readCached(await ctx.cache.read(slot));
    if (!hit || expired(hit, now)) continue;
    // 等它写完再回：命令回了进程就可能被收掉，不能留没写完的
    if (hit.lyrics !== null) await touchLru(ctx, slot, now).catch(() => {});
    return hit.lyrics;
  }
  return undefined;
}

// 缓存里这首原来有过的那份歌词，不管过没过期：重查没查到更好的时候接着用它
async function keptLyrics(ctx: StorageContext, ref: TrackRef): Promise<Lyrics | undefined> {
  for (const slot of candidateSlots(ref)) {
    const hit = readCached(await ctx.cache.read(slot).catch(() => undefined));
    if (hit?.lyrics) return hit.lyrics;
  }
  return undefined;
}

// 查到的结果拼成要存、要交给页面的那一份：把「配的是哪一条」「可能不是这个版本」并进歌词里
function withMatch(result: SearchResult): Lyrics {
  return { ...result.lyrics, matched: result.matched, ...(result.doubt ? { doubt: true } : {}) };
}

// 歌词源没问成（不是查无）：页面据此显示「没查成，再试一次」，组件照没有歌词处理、下次触发再查
export class LyricsUnreachable extends Error {
  constructor() {
    super("lyrics sources unreachable");
    this.name = "LyricsUnreachable";
  }
}

type LoadContext = Pick<CommandContext, "data" | "cache" | "http"> & Partial<Pick<CommandContext, "log">>;

// 命令里查词并写入隔离缓存，手动刷新时跳过缓存。
export async function loadLyrics(
  ctx: LoadContext,
  np: NowPlaying,
  sources: SourceName[],
  opts: { signal?: AbortSignal; fresh?: boolean; maxCached?: number } = {},
): Promise<Lyrics | null> {
  if (!opts.fresh) {
    const hit = await cachedLyrics(ctx, np);
    if (hit !== undefined) return hit;
  }
  // 设置里把歌词源都关了：不去查，也不把「没有」记进缓存（不然重新打开源以后这首还要等 30 分钟）；原来有的接着用
  if (sources.length === 0) return (await keptLyrics(ctx, np)) ?? null;
  const stats = { failed: 0 };
  const result = await searchLyrics(
    {
      title: np.title,
      artist: np.artist,
      ...(np.album ? { album: np.album } : {}),
      ...(np.durationMs ? { durationMs: np.durationMs } : {}),
    },
    {
      http: hostHttp(ctx),
      sources,
      stats,
      store: cacheStore(ctx),
      ...(ctx.log ? { log: ctx.log } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
  );
  opts.signal?.throwIfAborted();
  let lyrics = result ? withMatch(result) : null;
  if (lyrics === null) {
    // 这次没查到：原来那份（过期该重查的差结果、或主人点了「重新找歌词」想换一份）留着，不拿「没有」把它盖掉
    const had = await keptLyrics(ctx, np);
    if (stats.failed > 0) {
      // 一无所获而且有请求没问成（断网、超时、限流）：不是「查无」，不写缓存，不然这首 30 分钟内都显示没找到。
      // 自动重查碰上的，原来那份照旧交回去、下次再试；主人点的「重新找」要让他知道这次没查成
      if (had && !opts.fresh) return had;
      throw new LyricsUnreachable();
    }
    lyrics = had ?? null;
  }
  // 写不进缓存（配额满了、盘满了）不该连累这一次：歌词已经在手里，照样交回去，只是下次还得再查
  try {
    await ensureMigrated(ctx);
    await writeCacheSlot(ctx, primarySlot(np), { lyrics, at: Date.now() }, opts.maxCached ?? MAX_CACHED);
  } catch (e) {
    ctx.log?.("lyrics cache write failed:", (e as { message?: string })?.message ?? String(e));
  }
  return lyrics;
}

// 这一首单独调的偏移（毫秒）：桌面卡片上的 − / + 调的是它，存在 data.json（清理缓存时保留）
export async function trackOffset(ctx: Pick<StorageContext, "data">, key: string): Promise<number> {
  const v = record(await ctx.data.read(OFFSETS_KEY))[key];
  return finite(v) ? v : 0;
}

// 偏移只留最近的两百首，免得把 1MB data.json 吃掉；调回 0 的不占位置。
// 刚存的这一首一定留下：对象里长得像整数的键永远排最前，以前按「最后 200 个」裁，trackKey 是纯数字的播放器存满以后
// 刚存进去的那条当场就被裁掉。
export function saveTrackOffset(ctx: Pick<StorageContext, "data">, key: string, ms: number): Promise<void> {
  return queued(async () => {
    const others = Object.entries(record(await ctx.data.read(OFFSETS_KEY))).filter(([k, v]) => k !== key && finite(v) && v !== 0);
    const kept = others.slice(-(MAX_OFFSETS - 1));
    if (finite(ms) && ms !== 0) kept.push([key, ms]);
    await ctx.data.write(OFFSETS_KEY, Object.fromEntries(kept));
  });
}
