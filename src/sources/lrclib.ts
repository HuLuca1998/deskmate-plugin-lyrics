// LRCLIB：社区歌词库，/api/get 精确查 + /api/search 模糊检索。应答里直接带歌词，不用再取一次。
//
// 移植自 Yudaotor/lyrimuse 的 lyrimuse-engine/lrclib.go：resolveLRCLIBLyric 的三级降级、lrclibGet、lrclibDurationParam、
// lrclibSearch（标题变体并发搜）、pickLRCLIBSearchResultDetailed（四道门 + 按时长挑最近）。
// 没搬：503 / 429 按 Retry-After 重试、lyricsfile（YAML 里的逐字与罗马音）、繁简两种写法各查一遍。

import { asNumber, asRecord, requestJson, type SourceContext } from "../http.ts";
import type { LyricsPayload, LyricSource, SongCandidate } from "../match.ts";
import { sourceDurationFits } from "../match.ts";
import type { Track } from "../model.ts";
import { anyArtistMatches, lyricTitleAccepted, searchTitleVariants, versionTagsMismatch } from "../names.ts";
import { isTimedLrc } from "../parse/lrc.ts";

// LRCLIB 的使用规范要求带能标识调用方的 User-Agent。这里给一个通用的；宿主代发请求时可以换成自己的。
const headers = { "User-Agent": "deskmate-plugin-lyrics/0.7 (+https://github.com/HuLuca1998/deskmate-plugin-lyrics)" };

export interface LrclibItem {
  id?: number;
  trackName?: string;
  artistName?: string;
  albumName?: string;
  duration?: number;
  instrumental?: boolean;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

// lrclibDurationParam（lrclib.go）：服务端只收 1～3600 秒，超出范围回 400，不在范围里就不带。
// 带上之后服务端只认时长 ±2 秒内的记录；不带时它按名字取最早入库的那条，常是旧的纯文本条目或别的版本。
export function durationParam(durationMs: number | undefined): string | undefined {
  const s = (durationMs ?? 0) / 1000;
  return s >= 1 && s <= 3600 ? s.toFixed(2) : undefined;
}

// LRCLIB 是社区库，应答里什么都可能有：逐项看类型，读不出来的字段当没有，不是对象的整条不要。
// 以前直接 `as LrclibItem`，一条脏数据（数组里一个 null、syncedLyrics 是个对象）就抛 TypeError，这一源整次没结果。
export function readItem(v: unknown): LrclibItem | undefined {
  const r = asRecord(v);
  if (!r) return undefined;
  const text = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);
  const it: LrclibItem = {};
  const id = asNumber(r.id);
  if (id !== undefined) it.id = id;
  const trackName = text(r.trackName);
  if (trackName !== undefined) it.trackName = trackName;
  const artistName = text(r.artistName);
  if (artistName !== undefined) it.artistName = artistName;
  const albumName = text(r.albumName);
  if (albumName !== undefined) it.albumName = albumName;
  const duration = asNumber(r.duration);
  if (duration !== undefined) it.duration = duration;
  if (r.instrumental === true) it.instrumental = true;
  const synced = text(r.syncedLyrics);
  if (synced !== undefined) it.syncedLyrics = synced;
  const plain = text(r.plainLyrics);
  if (plain !== undefined) it.plainLyrics = plain;
  return it;
}

function toCandidate(it: LrclibItem): SongCandidate | undefined {
  const synced = it.syncedLyrics ?? "";
  const plain = it.plainLyrics ?? "";
  if (it.instrumental || (!synced && !plain)) return undefined;
  const prefetched: LyricsPayload = { lrc: isTimedLrc(synced) ? synced : "" };
  if (!prefetched.lrc && plain.trim()) prefetched.plain = plain;
  const c: SongCandidate = {
    source: "lrclib",
    songId: String(it.id ?? ""),
    title: it.trackName ?? "",
    artists: it.artistName ? [it.artistName] : [],
    album: it.albumName ?? "",
    prefetched,
  };
  if (it.duration) c.durationMs = Math.round(it.duration * 1000);
  return c;
}

async function lrclibGet(ctx: SourceContext, track: Track, album: string | undefined): Promise<LrclibItem | undefined> {
  let url = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(track.artist)}&track_name=${encodeURIComponent(track.title)}`;
  if (album) url += `&album_name=${encodeURIComponent(album)}`;
  const d = durationParam(track.durationMs);
  if (d) url += `&duration=${d}`;
  return readItem(await requestJson(ctx, { url, headers }));
}

async function lrclibSearchItems(ctx: SourceContext, artist: string, title: string): Promise<LrclibItem[]> {
  const url = `https://lrclib.net/api/search?artist_name=${encodeURIComponent(artist)}&track_name=${encodeURIComponent(title)}`;
  const data = await requestJson(ctx, { url, headers });
  if (!Array.isArray(data)) return [];
  return data.map(readItem).filter((it): it is LrclibItem => it !== undefined);
}

// lrclibSearchDurationTolerance：跟打分层时长闸同值，挑一个下游注定因时长对不上而丢掉的候选毫无意义。
const searchDurationTolerance = 0.25;

// pickLRCLIBSearchResultDetailed（lrclib.go）：/api/search 的结果必须挑，绝不能盲取第一条（实测第一条 duration=4.0 秒的脏数据）。
// 四道门：真的逐行带时间戳（allowPlainOnly 时退一步认纯文本）、曲名、歌手、版本限定词不相反；过门后取时长最接近的。
// 本地时长未知时取第一个过门的。
export function pickSearchResult(items: LrclibItem[], track: Track, allowPlainOnly: boolean): LrclibItem | undefined {
  const durationSecs = (track.durationMs ?? 0) / 1000;
  let best: LrclibItem | undefined;
  let bestDiff = -1;
  for (const it of items) {
    const timed = isTimedLrc(it.syncedLyrics ?? "");
    if (!timed && !(allowPlainOnly && (it.plainLyrics ?? "") !== "")) continue;
    if (!lyricTitleAccepted(it.trackName ?? "", track.title) || !anyArtistMatches([it.artistName ?? ""], track.artist)) continue;
    if (versionTagsMismatch(track.title, track.album ?? "", it.trackName ?? "", it.albumName ?? "")) continue;
    if (durationSecs <= 0) {
      best ??= it;
      continue;
    }
    if (!it.duration || it.duration <= 0) continue; // 有本地时长可比时，没报时长的没法核对，脏数据多出在这里
    const diff = Math.abs(it.duration - durationSecs) / durationSecs;
    if (diff > searchDurationTolerance) continue;
    if (bestDiff < 0 || diff < bestDiff) {
      best = it;
      bestDiff = diff;
    }
  }
  return best;
}

export const lrclibSource: LyricSource = {
  name: "lrclib",

  // 三级降级（resolveLRCLIBLyric）：① /api/get 带专辑 ② 去掉专辑（专辑名参与匹配，传一个它没有的写法会直接 404）
  // ③ /api/search 各标题变体并发搜、严格挑。get 只在拿到「带时间轴且自报时长对得上」或「明说纯音乐」时提前收工；
  // 只有纯文本或时长不对的先记作兜底，search 层挑不出带时间轴的再用它。
  async search(track, ctx) {
    const durationSecs = (track.durationMs ?? 0) / 1000;
    let fallback: LrclibItem | undefined;
    const albums = track.album ? [track.album, undefined] : [undefined];
    for (const album of albums) {
      const it = await lrclibGet(ctx, track, album);
      if (!it) continue;
      if (it.instrumental) return [];
      if (isTimedLrc(it.syncedLyrics ?? "") && sourceDurationFits(durationSecs, it.duration ?? 0)) return [toCandidate(it)!];
      if (!fallback && (it.syncedLyrics || it.plainLyrics)) fallback = it;
    }
    const lists = await Promise.all(searchTitleVariants(track.title).map((t) => lrclibSearchItems(ctx, track.artist, t)));
    const items = lists.flat();
    const timed = pickSearchResult(items, track, false);
    const chosen = timed ?? fallback ?? pickSearchResult(items, track, true);
    const c = chosen ? toCandidate(chosen) : undefined;
    return c ? [c] : [];
  },

  // 搜索应答里已经带着歌词（toCandidate 一定填 prefetched），这里不发请求
  async fetchLyrics(cand) {
    return cand.prefetched;
  },
};
