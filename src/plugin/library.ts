import { searchLyrics } from "../index.ts";
import type { HttpFn } from "../http.ts";
import type { Lyrics, SourceName } from "../model.ts";
import type { NowPlaying, PluginContext } from "./deskmate.ts";

// 歌词的取和存。只有后台去各源查、写缓存（插件的数据里 lyrics 这个键）；
// 页面只读缓存，没有就等后台查完（waitLyrics），主人点「重新找歌词」时页面才自己查一次。
// 这样同一首歌不会三处同时查三遍，也不会几处同时写把彼此盖掉（Fable 5.2 审查第 11 条）。

const MAX_CACHED = 30;
const LYRICS_KEY = "lyrics";
const OFFSETS_KEY = "offsets";
// 查过没有的，过这么久再查一次：那一次可能只是断网，不能一直当成「这首没有歌词」
const MISS_TTL_MS = 30 * 60_000;

interface Cached {
  lyrics: Lyrics | null;
  at: number;
}

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

// 宿主代发 http：不受跨域限制，能带 Referer、User-Agent、Cookie（数据层各源需要）
export function hostHttp(ctx: PluginContext): HttpFn {
  return (req) =>
    ctx.http.fetch(req.url, {
      method: req.method ?? "GET",
      headers: req.headers ?? {},
      ...(req.body !== undefined ? { body: req.body } : {}),
    });
}

// 缓存里的一首：歌词；null 是查过、没有；undefined 是没查过或「没有」已经过期
export async function cachedLyrics(ctx: PluginContext, key: string, now = Date.now()): Promise<Lyrics | null | undefined> {
  const hit = record(await ctx.data.read(LYRICS_KEY))[key] as Cached | undefined;
  if (!hit) return undefined;
  if (hit.lyrics === null && now - hit.at > MISS_TTL_MS) return undefined;
  return hit.lyrics;
}

// 去各源查并写进缓存。后台换歌时调；页面只在主人点「重新找歌词」时调（fresh）
export async function loadLyrics(
  ctx: PluginContext,
  np: NowPlaying,
  sources: SourceName[],
  opts: { signal?: AbortSignal; fresh?: boolean } = {},
): Promise<Lyrics | null> {
  if (!opts.fresh) {
    const hit = await cachedLyrics(ctx, np.trackKey);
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
  const all = { ...record(await ctx.data.read(LYRICS_KEY)), [np.trackKey]: { lyrics, at: Date.now() } satisfies Cached };
  // 只留最近的 MAX_CACHED 首
  const kept = Object.entries(all)
    .sort((a, b) => (record(b[1]).at as number) - (record(a[1]).at as number))
    .slice(0, MAX_CACHED);
  await ctx.data.write(LYRICS_KEY, Object.fromEntries(kept));
  return lyrics;
}

// 页面等后台查完：隔一会儿读一次缓存，最多等 timeoutMs；等不到回 null（显示「没找到」，主人可以点重新找）
export async function waitLyrics(
  ctx: PluginContext,
  key: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; everyMs?: number } = {},
): Promise<Lyrics | null> {
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  for (;;) {
    opts.signal?.throwIfAborted();
    const hit = await cachedLyrics(ctx, key);
    if (hit !== undefined) return hit;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, opts.everyMs ?? 800));
  }
}

// 这一首单独调的偏移（毫秒）：桌面卡片上的 − / + 调的是它，叠在设置里的整体偏移上
export async function trackOffset(ctx: PluginContext, key: string): Promise<number> {
  const v = record(await ctx.data.read(OFFSETS_KEY))[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export async function saveTrackOffset(ctx: PluginContext, key: string, ms: number): Promise<void> {
  const offsets = { ...record(await ctx.data.read(OFFSETS_KEY)), [key]: ms };
  // 偏移只留最近的一百首，别让它慢慢把 1MB 吃掉
  const kept = Object.entries(offsets).slice(-100);
  await ctx.data.write(OFFSETS_KEY, Object.fromEntries(kept));
}
