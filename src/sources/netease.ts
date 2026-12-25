// 网易云音乐：搜索 + 取歌词（逐行 lrc、译文 tlyric、逐字 yrc 明文）。
//
// 移植自 Yudaotor/lyrimuse 的 lyrimuse-engine：
//   netease.go          resolveNeteaseInfo 的搜索词顺序与取词（/api/song/lyric/v1 → 老接口 /api/song/lyric）、
//                       stripNeteaseEscapedApostrophes、「HTTP 200 但 body 里 code 非 200 = 被限流」的判据
//   neteasefallback.go  neteaseSearchSongs 的 cloudsearch 字段归一、neteaseV1LyricLines、请求头
// 没搬：eapi 加密写法、备用主机轮换、按端点分桶的退避节流、本地客户端曲库、封面与专辑。

import { asArray, asNumber, asRecord, asString, noteFailed, requestJson, type SourceContext } from "../http.ts";
import type { LyricsPayload, LyricSource, SongCandidate } from "../match.ts";
import { isCreditOnlyLrc, rankSongCandidates } from "../match.ts";
import type { Track } from "../model.ts";
import { stripParens } from "../names.ts";
import { formatLrcTimestamp, isTimedLrc } from "../parse/lrc.ts";
import { parseYrc } from "../parse/yrc.ts";

const headers = { Referer: "https://music.163.com/", "User-Agent": "Mozilla/5.0" };

// 网易云限流时照样回 HTTP 200，拒绝写在 body 的 code 里（实测 {"result":{},"code":405}）。
// 只看状态码会把限流当成「零首歌」，所以 code 非 0 / 200 一律当没问成。
async function get(ctx: SourceContext, url: string): Promise<Record<string, unknown> | undefined> {
  const data = asRecord(await requestJson(ctx, { url, headers }));
  if (!data) return undefined;
  const code = data.code;
  if (typeof code === "number" && code !== 0 && code !== 200) {
    // 被限流：记成没问成，不然一无所获时会被当成「查无」缓存 30 分钟
    noteFailed(ctx);
    return undefined;
  }
  return data;
}

// search/get 一类（artists / album / duration）和 cloudsearch（ar / al / dt）两种字段名归一（neteaseSearchSongs）。
// 应答是外面来的：逐项看类型，id 不是数字的整条不要，别的字段类型不对就当没有（以前硬转，name 是数字、artists 是字符串就抛 TypeError）。
export function songsFromSearch(data: unknown): SongCandidate[] {
  const out: SongCandidate[] = [];
  for (const raw of asArray(asRecord(asRecord(data)?.result)?.songs)) {
    const s = asRecord(raw);
    const id = asNumber(s?.id);
    if (!s || id === undefined) continue;
    const artists = Array.isArray(s.artists) ? s.artists : asArray(s.ar);
    const c: SongCandidate = {
      source: "netease",
      songId: String(id),
      title: asString(s.name),
      artists: artists.map((a) => asString(asRecord(a)?.name)).filter(Boolean),
      album: asString((asRecord(s.album) ?? asRecord(s.al))?.name),
    };
    const durationMs = asNumber(s.duration) ?? asNumber(s.dt);
    if (durationMs !== undefined) c.durationMs = durationMs;
    out.push(c);
  }
  return out;
}

async function searchOnce(ctx: SourceContext, q: string): Promise<SongCandidate[]> {
  const query = "?type=1&limit=30&s=" + encodeURIComponent(q);
  const primary = await get(ctx, "https://music.163.com/api/search/get" + query);
  const songs = songsFromSearch(primary);
  if (songs.length > 0) return songs;
  // 主路径没问成、或答了空：问 cloudsearch（另一个限流桶，字段名不同）。
  return songsFromSearch(await get(ctx, "https://music.163.com/api/cloudsearch/pc" + query));
}

// 搜索词顺序照 resolveNeteaseInfo：网易云对括号噪声敏感，用去括号的歌名；本地有专辑时先带上专辑名（提高旧版本的召回排名）；
// 不中再换「原样歌名」「歌名在前」。歌手名也去掉括号别名（「溫嵐 (Landy Wen)」整串拼进去会把召回带偏）。
// 每条搜索词都扫完整页再排序挑，所以版本选择不靠搜索词的写法；有一条搜出过门的候选就收工，少打请求。
export function searchQueries(track: Track): string[] {
  const ct = stripParens(track.title) || track.title;
  const ca = stripParens(track.artist) || track.artist;
  const out: string[] = [];
  if (track.album) out.push(`${ca} ${ct} ${track.album}`);
  out.push(`${ca} ${ct}`);
  if (ct !== track.title) out.push(`${ca} ${track.title}`);
  out.push(`${ct} ${ca}`);
  return [...new Set(out)];
}

// neteaseV1LyricLines（neteasefallback.go）：v1 接口把署名行写成 JSON（`{"t":1000,"c":[{"tx":"作词: "},{"tx":"某某"}]}`），
// 换回老接口的 `[00:01.00] 作词 : 某某`。t 为负按 0 算；没有 t（纯文本歌词）时也不带时间戳。
export function neteaseV1LyricLines(s: string): string {
  if (!s.includes("\n{") && !s.startsWith("{")) return s;
  const out: string[] = [];
  for (const l of s.split("\n")) {
    const t = l.trim();
    if (!t.startsWith("{")) {
      out.push(l);
      continue;
    }
    let credit: Record<string, unknown> | undefined;
    try {
      credit = asRecord(JSON.parse(t) as unknown);
    } catch {
      continue;
    }
    if (!credit) continue;
    let text = asArray(credit.c).map((c) => asString(asRecord(c)?.tx)).join("").trim();
    const i = text.indexOf(":");
    if (i >= 0) text = `${text.slice(0, i).trim()} : ${text.slice(i + 1).trim()}`;
    if (text === "") continue;
    out.push(typeof credit.t === "number" ? `${formatLrcTimestamp(Math.max(credit.t, 0))} ${text}` : text);
  }
  return out.join("\n");
}

// stripNeteaseEscapedApostrophes（netease.go）：一小撮曲目的数据库里躺着字面的 `\'`。
function unescapeApostrophes(s: string): string {
  return s.replaceAll("\\'", "'");
}

function lyricField(data: Record<string, unknown>, key: string): string {
  return unescapeApostrophes(asString(asRecord(data[key])?.lyric));
}

// 逐字 yrc 最多认这么长：正常一首几 KB 到三四十 KB，再长的当畸形数据，只用整行
const MAX_YRC_CHARS = 40_000;

// 把一份歌词接口的应答拼成 LyricsPayload。纯音乐（pureMusic 或只剩占位）留给打分层按「只有署名」判废。
export function payloadFromLyricResponse(data: Record<string, unknown>): LyricsPayload {
  const lrc = neteaseV1LyricLines(lyricField(data, "lrc"));
  const yrc = lyricField(data, "yrc");
  const words = yrc.includes("[") && yrc.length < MAX_YRC_CHARS ? parseYrc(yrc) : [];
  const translation = neteaseV1LyricLines(lyricField(data, "tlyric"));
  const payload: LyricsPayload = { lrc };
  if (words.length > 0) payload.words = words;
  if (translation) payload.translation = translation;
  // 不是逐行带时间的歌词（纯文本歌词不带时间戳）留作「无时间」兜底；整份只是署名 / 纯音乐占位的不要。
  if (lrc.trim() !== "" && !isTimedLrc(lrc) && !isCreditOnlyLrc(lrc)) payload.plain = lrc;
  return payload;
}

export const neteaseSource: LyricSource = {
  name: "netease",

  async search(track, ctx) {
    for (const q of searchQueries(track)) {
      const songs = await searchOnce(ctx, q);
      const ranked = rankSongCandidates(songs, track);
      if (ranked.length > 0) return ranked;
    }
    return [];
  },

  // 一个 v1 请求拿齐整行 + 译文 + 逐字；没问成退到老接口（另一个限流桶，没有逐字）。
  async fetchLyrics(cand, _track, ctx) {
    const id = encodeURIComponent(cand.songId);
    const v1 = await get(ctx, `https://music.163.com/api/song/lyric/v1?id=${id}&lv=-1&tv=-1&rv=-1&yv=-1`);
    if (v1) return payloadFromLyricResponse(v1);
    const old = await get(ctx, `https://music.163.com/api/song/lyric?id=${id}&lv=-1&kv=-1&tv=-1&rv=-1`);
    return old ? payloadFromLyricResponse(old) : undefined;
  },
};
