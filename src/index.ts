// 歌词插件数据层的入口：各源并发搜索 → 过身份门的候选取歌词 → 打分 → 挑最可信的一份拼成统一模型。
//
// 编排对应 Yudaotor/lyrimuse 的 lyrimuse-engine/enrich.go（各源并发、收齐后统一打分挑冠军），
// 只保留核心：没有缓存、重试轮、跨源共识与印证。

import { isAbort, type HttpFn, type KeyValue, type SearchStats, type SourceContext } from "./http.ts";
import {
  isCreditOnlyLrc, scoreCandidate, usableWordTiming, type LyricsPayload, type LyricSource, type SongCandidate,
} from "./match.ts";
import { allSources, type LyricLine, type Lyrics, type SourceName, type Track } from "./model.ts";
import { anyArtistMatches, lyricTitleAccepted } from "./names.ts";
import { lrcTimestampRe, parseLrc } from "./parse/lrc.ts";
import { lrclibSource } from "./sources/lrclib.ts";
import { neteaseSource } from "./sources/netease.ts";
import { qqSource } from "./sources/qq.ts";

export type { HttpFn, HttpRequest, HttpResponse, KeyValue } from "./http.ts";
export type { LyricLine, LyricWord, Lyrics, SourceName, Track } from "./model.ts";
export { parseLrc } from "./parse/lrc.ts";
export { parseYrc } from "./parse/yrc.ts";
export { parseQrc } from "./parse/qrc.ts";
export { decryptQrc } from "./crypto/des3.ts";

export interface SearchOptions {
  http: HttpFn;
  sources?: SourceName[];
  signal?: AbortSignal;
  // 给了就往里记这一次有几个请求没问成（连不上、超时、限流）；一无所获时调用方据此不把它当「查无」
  stats?: SearchStats;
  // 单个请求、单个源各最多等多久（毫秒），测试里调小
  requestTimeoutMs?: number;
  sourceTimeoutMs?: number;
  // 吞掉的错误记到哪（插件那层给 ctx.log）
  log?: (...args: unknown[]) => void;
  // 能跨进程留住的小抽屉（插件那层给 ctx.cache）：QQ 的匿名会话放这里
  store?: KeyValue;
}

// 一个源里要串行试几个主机、搜完再取词：整个源也限时，超了按这一源没结果算，不拖着别的源
export const SOURCE_TIMEOUT_MS = 15_000;

export interface SearchResult {
  lyrics: Lyrics;
  // 打分（match.ts scoreCandidate）。纯文本兜底没有分数，记 0。
  score: number;
  // 选中的那条曲目在源曲库里的样子，给界面说明「配的是哪一版」。
  matched: { title: string; artists: string[]; album: string; durationMs?: number };
}

const registry: Record<SourceName, LyricSource> = { netease: neteaseSource, qq: qqSource, lrclib: lrclibSource };

// 每个源最多为几条候选取歌词：排第一的取回来不能用（没词、只有署名）时再试下一条，不无限往下翻。
const maxFetchPerSource = 2;

// 译文按起点就近贴到行上（App 的 LyricsSyncEngine 用 700ms）：网易云 / QQ 的译文与整行同一套轴，逐字那套轴会差几十毫秒。
const translationToleranceMs = 700;

interface Scored {
  cand: SongCandidate;
  payload: LyricsPayload;
  score: number;
  order: number; // 源在请求里的先后，同分时稳定
}

async function runSource(
  src: LyricSource,
  track: Track,
  ctx: SourceContext,
  order: number,
  limitMs: number,
): Promise<Scored[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Scored[]>((resolve) => {
    timer = setTimeout(() => {
      if (ctx.stats) ctx.stats.failed += 1;
      resolve([]);
    }, limitMs);
  });
  try {
    return await Promise.race([fetchSource(src, track, ctx, order), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSource(src: LyricSource, track: Track, ctx: SourceContext, order: number): Promise<Scored[]> {
  const out: Scored[] = [];
  try {
    const cands = await src.search(track, ctx);
    for (const cand of cands.slice(0, maxFetchPerSource)) {
      const payload = await src.fetchLyrics(cand, track, ctx);
      if (!payload) continue;
      const { score } = scoreCandidate(track, cand, payload);
      out.push({ cand, payload, score, order });
      if (score > 0) break;
    }
  } catch (e) {
    // 取消要往外抛；别的错误（网络、源改了接口）只算这一源没结果，不拖累别的源——但记一行，不然和「没找到」分不清。
    if (isAbort(ctx, e)) throw e;
    ctx.log?.("lyrics", src.name, (e as { name?: string })?.name ?? "error", (e as { message?: string })?.message ?? "");
  }
  return out;
}

function attachTranslation(lines: LyricLine[], translationLrc: string | undefined): void {
  if (!translationLrc) return;
  const tr = parseLrc(translationLrc).filter((l) => l.text !== "");
  if (tr.length === 0) return;
  for (const line of lines) {
    let best: LyricLine | undefined;
    for (const t of tr) {
      const d = Math.abs(t.startMs - line.startMs);
      if (d <= translationToleranceMs && (!best || d < Math.abs(best.startMs - line.startMs))) best = t;
    }
    if (best && best.text !== line.text) line.translation = best.text;
  }
}

// 不带时间戳的歌词：去掉残留的时间戳和元信息标签，一行一句，时间都记 0。
function plainLines(text: string): LyricLine[] {
  return text.replace(/\r\n?/g, "\n").split("\n")
    .map((l) => l.replace(lrcTimestampRe, "").trim())
    .filter((l) => l !== "" && !/^\[[A-Za-z_]+:[^\]]*\]$/.test(l))
    .map((text) => ({ startMs: 0, endMs: 0, text }));
}

// 拼成统一模型：可用的逐字（覆盖率过线）优先，其次逐行 LRC（可能本身带增强 LRC 逐字），最后纯文本。
export function buildLyrics(source: SourceName, songId: string, payload: LyricsPayload): Lyrics | undefined {
  let lines: LyricLine[];
  let synced = true;
  if (usableWordTiming(payload.lrc, payload.words)) {
    lines = payload.words!.map((l) => ({ ...l, words: l.words?.map((w) => ({ ...w })) }));
  } else if (payload.lrc) {
    lines = parseLrc(payload.lrc).filter((l) => l.text !== "");
  } else {
    lines = plainLines(payload.plain ?? "");
    synced = false;
  }
  if (lines.length === 0) return undefined;
  if (synced) attachTranslation(lines, payload.translation);
  return { source, songId, lines, synced, wordByWord: lines.some((l) => (l.words?.length ?? 0) > 0) };
}

// searchLyrics：查一首歌的歌词。各源并发；都没有过关的返回 undefined。
// 选择顺序：带时间戳且打分 ≥ 1 的里取分最高（逐字 +400，所以同等条件下逐字 > 逐行），同分按 sources 的先后；
// 一份带时间戳的都没有时，才退到歌名、歌手都对得上的纯文本歌词。
export async function searchLyrics(track: Track, opts: SearchOptions): Promise<SearchResult | undefined> {
  const ctx: SourceContext = {
    http: opts.http,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.stats ? { stats: opts.stats } : {}),
    ...(opts.requestTimeoutMs ? { timeoutMs: opts.requestTimeoutMs } : {}),
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.store ? { store: opts.store } : {}),
  };
  const names = opts.sources ?? [...allSources];
  const limit = opts.sourceTimeoutMs ?? SOURCE_TIMEOUT_MS;
  const results = (await Promise.all(names.map((n, i) => runSource(registry[n], track, ctx, i, limit)))).flat();
  opts.signal?.throwIfAborted();

  const synced = results.filter((r) => r.score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
  for (const r of synced) {
    const lyrics = buildLyrics(r.cand.source, r.cand.songId, r.payload);
    if (lyrics) return { lyrics, score: r.score, matched: matchedOf(r.cand) };
  }
  const plain = results
    .filter((r) => r.payload.plain && !r.payload.lrc && !isCreditOnlyLrc(r.payload.plain))
    .filter((r) => lyricTitleAccepted(r.cand.title, track.title) && anyArtistMatches(r.cand.artists, track.artist))
    .sort((a, b) => a.order - b.order);
  for (const r of plain) {
    const lyrics = buildLyrics(r.cand.source, r.cand.songId, { lrc: "", plain: r.payload.plain! });
    if (lyrics) return { lyrics, score: 0, matched: matchedOf(r.cand) };
  }
  return undefined;
}

function matchedOf(c: SongCandidate): SearchResult["matched"] {
  const m: SearchResult["matched"] = { title: c.title, artists: c.artists, album: c.album };
  if (c.durationMs !== undefined) m.durationMs = c.durationMs;
  return m;
}
