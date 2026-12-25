// 歌词插件数据层的入口：各源并发搜索 → 过身份门的候选取歌词 → 打分 → 挑最可信的一份拼成统一模型。
//
// 编排对应 Yudaotor/lyrimuse 的 lyrimuse-engine/enrich.go（各源并发、收齐后统一打分挑冠军），
// 只保留核心：没有缓存、重试轮、跨源共识与印证。

import { isAbort, type HttpFn, type KeyValue, type SearchStats, type SourceContext } from "./http.ts";
import {
  isCreditOnlyLrc, isRelaxedCreditLine, mayBeOtherVersion, scoreCandidate, usableWordTiming, type LyricsPayload, type LyricSource,
  type SongCandidate,
} from "./match.ts";
import { allSources, type LyricLine, type Lyrics, type SourceName, type Track } from "./model.ts";
import { anyArtistMatches, lyricTitleAccepted } from "./names.ts";
import { isTranslationNotice, lrcTimestampRe, parseLrc, parseLrcOffsetMs } from "./parse/lrc.ts";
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
  // 时长或版本对不上、可能配的是另一个版本（match.ts mayBeOtherVersion）：照样交出去，界面据此提一句。
  doubt: boolean;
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
  doubt: boolean;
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
      const { score, terms } = scoreCandidate(track, cand, payload);
      const doubt = score > 0 && mayBeOtherVersion(terms, (cand.durationMs ?? 0) > 0 && (track.durationMs ?? 0) > 0);
      out.push({ cand, payload, score, doubt, order });
      // 排第一的能用、也不像另一个版本就收工；像另一个版本（扣到只剩几分）时把下一条也取回来比，
      // 以前只要分数大于 0 就停，排第二的才是对的那一版时交出去的是错的那份。
      if (score > 0 && !doubt) break;
    }
  } catch (e) {
    // 取消要往外抛；别的错误（网络、源改了接口）只算这一源没结果，不拖累别的源——但记一行，不然和「没找到」分不清。
    if (isAbort(ctx, e)) throw e;
    ctx.log?.("lyrics", src.name, (e as { name?: string })?.name ?? "error", (e as { message?: string })?.message ?? "");
  }
  return out;
}

// 把译文轨贴到行上。originOffsetMs 是原文那套时间已经减掉的 [offset:]——译文轨照同一个偏移解析：
// 两条轨的时间戳是一一对应抄的，各按各的 [offset:] 平移的话，只有一边带标签时整首译文都对不上。
// 每句译文只贴给离它最近的那一行、每行只收最近的一句（以前每行各找各的最近，两句原文挨得近时同一句译文贴两遍）；
// 落在署名行上的不贴（网易云译文轨开头的「翻译：某人」会贴到「作词 : x」上），版权声明行先滤掉。
export function attachTranslation(lines: LyricLine[], translationLrc: string | undefined, originOffsetMs = 0): void {
  if (!translationLrc) return;
  const tr = parseLrc(translationLrc, { offsetMs: originOffsetMs }).filter((l) => l.text !== "" && !isTranslationNotice(l.text));
  if (tr.length === 0 || lines.length === 0) return;
  // 起点相同的几行（两句同时唱）算一组，译文按先后一句配一行。groupFirst[k] 是第 k 行那一组的第一行。
  const groupFirst: number[] = [];
  lines.forEach((l, k) => groupFirst.push(k > 0 && lines[k - 1]!.startMs === l.startMs ? groupFirst[k - 1]! : k));
  const nextFree = new Map<number, number>();
  const hasRoom = (first: number): boolean => groupFirst[nextFree.get(first) ?? first] === first;
  const owned: ({ text: string; d: number } | undefined)[] = [];
  // 两边都按起点升序：i 跟着译文往前走，整趟是线性的
  let i = 0;
  for (const t of tr) {
    while (i + 1 < lines.length && lines[i + 1]!.startMs <= t.startMs) i++;
    // 最近的不是第 i 行那一组就是下一行那一组；一样近时先给还有空位的
    const here = groupFirst[i]!;
    const dHere = Math.abs(t.startMs - lines[i]!.startMs);
    const next = lines[i + 1];
    const dNext = next ? Math.abs(next.startMs - t.startMs) : Number.POSITIVE_INFINITY;
    const useNext = dNext < dHere || (dNext === dHere && !hasRoom(here) && hasRoom(i + 1));
    const first = useNext ? i + 1 : here;
    const d = useNext ? dNext : dHere;
    if (d > translationToleranceMs) continue;
    const slot = nextFree.get(first) ?? first;
    if (groupFirst[slot] === first) {
      owned[slot] = { text: t.text, d };
      nextFree.set(first, slot + 1);
    } else if (slot === first + 1 && d < owned[first]!.d) {
      // 这一组只有一行、已经有译文了：更近的那句顶掉先来的
      owned[first] = { text: t.text, d };
    }
  }
  owned.forEach((o, k) => {
    const line = lines[k]!;
    if (o && o.text !== line.text && !isRelaxedCreditLine(line.text)) line.translation = o.text;
  });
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
  // 逐字那套时间是源里的绝对毫秒，没减过 [offset:]；整行 LRC 那套减过
  let offsetMs = 0;
  if (usableWordTiming(payload.lrc, payload.words)) {
    lines = payload.words!.map((l) => ({ ...l, words: l.words?.map((w) => ({ ...w })) }));
  } else if (payload.lrc) {
    lines = parseLrc(payload.lrc).filter((l) => l.text !== "");
    offsetMs = parseLrcOffsetMs(payload.lrc);
  } else {
    lines = plainLines(payload.plain ?? "");
    synced = false;
  }
  if (lines.length === 0) return undefined;
  if (synced) attachTranslation(lines, payload.translation, offsetMs);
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
    if (lyrics) return { lyrics, score: r.score, matched: matchedOf(r.cand), doubt: r.doubt };
  }
  const plain = results
    .filter((r) => r.payload.plain && !r.payload.lrc && !isCreditOnlyLrc(r.payload.plain))
    .filter((r) => lyricTitleAccepted(r.cand.title, track.title) && anyArtistMatches(r.cand.artists, track.artist))
    .sort((a, b) => a.order - b.order);
  for (const r of plain) {
    const lyrics = buildLyrics(r.cand.source, r.cand.songId, { lrc: "", plain: r.payload.plain! });
    if (lyrics) return { lyrics, score: 0, matched: matchedOf(r.cand), doubt: false };
  }
  return undefined;
}

function matchedOf(c: SongCandidate): SearchResult["matched"] {
  const m: SearchResult["matched"] = { title: c.title, artists: c.artists, album: c.album };
  if (c.durationMs !== undefined) m.durationMs = c.durationMs;
  return m;
}
