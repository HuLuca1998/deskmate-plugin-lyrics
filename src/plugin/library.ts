import { searchLyrics } from "../index.ts";
import type { HttpFn } from "../http.ts";
import type { Lyrics, SourceName } from "../model.ts";
import type { NowPlaying, PluginContext } from "./deskmate.ts";

// 歌词的取和存：先看插件自己的数据里有没有这首的缓存，没有再去各源查。后台和几个页面都用这一份，
// 谁先查到谁存，别的直接读缓存。插件的数据整份最多 1MB，所以只留最近的几十首。

const MAX_CACHED = 30;
const DATA_KEY = "lyrics";
const OFFSETS_KEY = "offsets";

interface Cached {
  lyrics: Lyrics | null;
  at: number;
}

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

// 宿主代发 http：不受跨域限制，能带 Referer、User-Agent、Cookie（数据层各源需要）
export function hostHttp(ctx: PluginContext): HttpFn {
  return (req) => ctx.http.fetch(req.url, { method: req.method ?? "GET", headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) });
}

// 缓存里的一首：null 是查过、没有歌词；undefined 是没查过
export async function cachedLyrics(ctx: PluginContext, key: string): Promise<Lyrics | null | undefined> {
  const hit = record(record(await ctx.data.get())[DATA_KEY])[key] as Cached | undefined;
  return hit ? hit.lyrics : undefined;
}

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
    { title: np.title, artist: np.artist, ...(np.album ? { album: np.album } : {}), ...(np.durationMs ? { durationMs: np.durationMs } : {}) },
    { http: hostHttp(ctx), sources, ...(opts.signal ? { signal: opts.signal } : {}) },
  );
  const lyrics = result?.lyrics ?? null;
  const data = record(await ctx.data.get());
  const all = { ...record(data[DATA_KEY]), [np.trackKey]: { lyrics, at: Date.now() } satisfies Cached };
  // 只留最近的 MAX_CACHED 首
  const kept = Object.entries(all)
    .sort((a, b) => (record(b[1]).at as number) - (record(a[1]).at as number))
    .slice(0, MAX_CACHED);
  await ctx.data.save({ ...data, [DATA_KEY]: Object.fromEntries(kept) });
  return lyrics;
}

// 这一首单独调的偏移（毫秒）：桌面卡片上的 − / + 调的是它，叠在设置里的整体偏移上
export async function trackOffset(ctx: PluginContext, key: string): Promise<number> {
  const v = record(record(await ctx.data.get())[OFFSETS_KEY])[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export async function saveTrackOffset(ctx: PluginContext, key: string, ms: number): Promise<void> {
  const data = record(await ctx.data.get());
  const offsets = { ...record(data[OFFSETS_KEY]), [key]: ms };
  // 偏移只留最近的一百首，别让它慢慢把 1MB 吃掉
  const kept = Object.entries(offsets).slice(-100);
  await ctx.data.save({ ...data, [OFFSETS_KEY]: Object.fromEntries(kept) });
}
