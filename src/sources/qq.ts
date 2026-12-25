// QQ 音乐：搜索 + 取歌词（qrc 逐字需 3DES 解密、逐行 lrc、译文 trans）。
//
// 移植自 Yudaotor/lyrimuse 的 lyrimuse-engine：
//   qq.go          qqClientSearchAt / qqClientSearchItems（client_search_cp）、qqSearchQueries、qqMusicuPost、qqEnsureSession、
//                  qqPlayLyricInfo（GetPlayLyricInfo）、qqApplyDecrypted、resolveQQLyricAt（fcg_query_lyric_new）
//   qqfallback.go  qqLyricDownloadAt（lyric_download.fcg，网关没问成时的第二条路）、qqSongDetailWebAt（数字 songID）、主机列表
// 没搬：smartbox 补充搜索、按专辑找曲目、备用主机之外的熔断、本机客户端缓存、假名标注、罗马音（统一模型里没有这个字段）。

import { asArray, asNumber, asRecord, asString, isAbort, noteFailed, request, requestJson, type SourceContext } from "../http.ts";
import type { LyricsPayload, LyricSource, SongCandidate } from "../match.ts";
import { rankSongCandidates } from "../match.ts";
import type { Track } from "../model.ts";
import { searchTitleVariants } from "../names.ts";
import { decryptQrc } from "../crypto/des3.ts";
import { isTimedLrc } from "../parse/lrc.ts";
import { auxiliaryToLrc, extractQrcLyricContent, parseLyricDownloadBody, parseQrc, qrcToLineLrc } from "../parse/qrc.ts";

const webHeaders = {
  Referer: "https://y.qq.com/",
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
};
const searchBases = ["https://shc.y.qq.com/soso/fcgi-bin/client_search_cp", "https://c.y.qq.com/soso/fcgi-bin/client_search_cp"];
const webHosts = ["c.y.qq.com", "shc.y.qq.com", "i.y.qq.com"];
const musicuHosts = ["u.y.qq.com", "u6.y.qq.com", "shu.y.qq.com"];

// 按顺序问几个主机，第一个问成（try 返回非 undefined）的算数。同一接口挂在几个主机上，单个主机会单独下线。
// 抛的错（连不上、超时、解析出错）记一行日志再换下一个：不记的话对面改了接口也只表现成「没找到」。
async function tryHosts<T>(ctx: SourceContext, hosts: string[], attempt: (host: string) => Promise<T | undefined>): Promise<T | undefined> {
  for (const h of hosts) {
    try {
      const v = await attempt(h);
      if (v !== undefined) return v;
    } catch (e) {
      if (isAbort(ctx, e)) throw e;
      ctx.log?.("lyrics qq", h, (e as { name?: string })?.name ?? "error", (e as { message?: string })?.message ?? "");
    }
  }
  return undefined;
}

// 对面答了，但答的是拒绝（风控码、会话失效、不认的格式）：记成没问成，返回 undefined 让调用方换主机 / 换路。
function refused(ctx: SourceContext): undefined {
  noteFailed(ctx);
  return undefined;
}

// ---- 搜索 ----

// 数字 songID：正整数才算（它会拼进取词的请求体，别的类型不往下传）
function songIdOf(v: unknown): number | undefined {
  const n = asNumber(v);
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined;
}

// qqClientSearchItems（qq.go）：new_json=1 的响应。合唱署名拆成多位歌手（Go 版用「/」拼，效果相同）。
// 应答是外面来的：逐项看类型，没有 mid 的整条不要，别的字段类型不对就当没有。
export function songsFromSearch(data: unknown): SongCandidate[] {
  const out: SongCandidate[] = [];
  for (const raw of asArray(asRecord(asRecord(asRecord(data)?.data)?.song)?.list)) {
    const s = asRecord(raw);
    const mid = asString(s?.mid);
    if (!s || !mid) continue;
    const c: SongCandidate = {
      source: "qq",
      songId: mid,
      title: asString(s.title),
      artists: asArray(s.singer).map((x) => asString(asRecord(x)?.name).trim()).filter(Boolean),
      album: asString(asRecord(s.album)?.name),
    };
    const interval = asNumber(s.interval);
    if (interval !== undefined && interval > 0) c.durationMs = interval * 1000;
    const id = songIdOf(s.id);
    if (id !== undefined) c.internalId = String(id);
    out.push(c);
  }
  return out;
}

// new_json=1 不能省：不带它响应里没有 mid / 曲名 / 专辑名。查无结果时 code 仍是 0，非 0 是服务端拒绝。
async function clientSearch(ctx: SourceContext, query: string): Promise<SongCandidate[] | undefined> {
  return tryHosts(ctx, searchBases, async (base) => {
    const url = `${base}?format=json&new_json=1&t=0&aggr=1&cr=1&p=1&n=10&w=${encodeURIComponent(query)}`;
    const data = asRecord(await requestJson(ctx, { url, headers: webHeaders }));
    if (!data) return undefined;
    // 非 0 是服务端拒绝（风控）：没问成，不是「零首歌」
    if (data.code !== 0) return refused(ctx);
    return songsFromSearch(data);
  });
}

// qqSearchQueries（qq.go）：「歌手 歌名变体」。QQ 对括号格外敏感，搜索词按 searchTitleVariants 的顺序试。
export function searchQueries(track: Track): string[] {
  return searchTitleVariants(track.title).map((t) => `${track.artist} ${t}`.trim());
}

// ---- 网关 musicu.fcg ----

// qqCommBase（qq.go）：网关公共参数，照抄 QQ 音乐安卓轻量版的那一组；换成网页版参数会被拒。
const commBase = {
  ct: 11, cv: "1003006", v: "1003006", os_ver: "15", phonetype: "24122RKC7C",
  rom: "Redmi/miro/miro:15/AE3A.240806.005/OS2.0.105.0.VOMCNXM:user/release-keys",
  tmeAppID: "qqmusiclight", nettype: "NETWORK_WIFI", udid: "0",
};

async function musicuPost(ctx: SourceContext, method: string, module: string, param: unknown, comm: object): Promise<Record<string, unknown> | undefined> {
  const body = JSON.stringify({ comm, request: { method, module, param } });
  return tryHosts(ctx, musicuHosts, async (host) => {
    const data = asRecord(await requestJson(ctx, {
      url: `https://${host}/cgi-bin/musicu.fcg`,
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: "tmeLoginType=-1;", "User-Agent": "okhttp/3.14.9" },
      body,
    }));
    if (!data) return undefined;
    const req = asRecord(data.request);
    if (data.code !== 0 || req?.code !== 0) return refused(ctx);
    return asRecord(req.data) ?? {};
  });
}

interface Session {
  uid: string;
  sid: string;
  userip: string;
  at: number;
}

// 匿名会话（qqEnsureSession）：取逐字歌词要带。用满 6 小时换一个（sid 会过期）；没拿到不缓存，下次再试。
// 进程里记一份，另外写进 ctx.store（插件那层是 ctx.cache）：命令进程闲 30 秒就退，只记在内存里的话几乎每首歌都要重拿一次。
let session: Session | undefined;
const sessionMaxAgeMs = 6 * 3600 * 1000;
export const QQ_SESSION_KEY = "qq-session";

// 宿主换了网络、或测试之间要隔离时清掉缓存的会话。
export function clearQqSession(): void {
  session = undefined;
}

const isFresh = (s: Session, now: number): boolean => s.at <= now && now - s.at < sessionMaxAgeMs;

// 存盘读回来的会话：逐项看，形状不对、过期的都当没有
function readSession(v: unknown, now: number): Session | undefined {
  const r = asRecord(v);
  if (!r || typeof r.sid !== "string" || r.sid === "") return undefined;
  if (typeof r.uid !== "string" || typeof r.userip !== "string") return undefined;
  const at = asNumber(r.at);
  if (at === undefined) return undefined;
  const s: Session = { uid: r.uid, sid: r.sid, userip: r.userip, at };
  return isFresh(s, now) ? s : undefined;
}

// reused：这次用的是之前拿的会话（内存或存盘里的），不是刚向对面要来的
async function ensureSession(ctx: SourceContext): Promise<{ sess: Session; reused: boolean } | undefined> {
  const now = Date.now();
  if (session && isFresh(session, now)) return { sess: session, reused: true };
  const stored = readSession(await ctx.store?.read(QQ_SESSION_KEY).catch(() => undefined), now);
  if (stored) {
    session = stored;
    return { sess: stored, reused: true };
  }
  const data = await musicuPost(ctx, "GetSession", "music.getSession.session", { caller: 0, uid: "0", vkey: 0 }, commBase);
  const s = asRecord(data?.session);
  if (!s || typeof s.sid !== "string" || s.sid === "") return undefined;
  const uid = typeof s.uid === "string" || typeof s.uid === "number" ? String(s.uid) : "";
  session = { uid, sid: s.sid, userip: asString(s.userip), at: Date.now() };
  await ctx.store?.write(QQ_SESSION_KEY, session).catch(() => {});
  return { sess: session, reused: false };
}

// 会话被对面作废了：内存和存盘里的都丢掉
async function dropSession(ctx: SourceContext): Promise<void> {
  session = undefined;
  await ctx.store?.write(QQ_SESSION_KEY, null).catch(() => {});
}

// ---- 取词 ----

interface QrcResult {
  words?: LyricsPayload["words"];
  line: string;
  plain: string;
  translation: string;
}

// qqApplyDecrypted（qq.go）：解开的正文是 QRC（XML 里有 LyricContent）→ 逐字 + 压成的整行；没有逐字的歌直接是整行 LRC；
// 再不然是不带时间戳的歌词。
function applyDecrypted(res: QrcResult, decrypted: string): QrcResult {
  if (decrypted === "") return res;
  const content = extractQrcLyricContent(decrypted);
  if (content !== "") {
    const words = parseQrc(content);
    const line = qrcToLineLrc(content);
    return { ...res, words: words.length > 0 ? words : undefined, line: isTimedLrc(line) ? line : res.line };
  }
  if (isTimedLrc(decrypted)) return { ...res, line: decrypted };
  return { ...res, plain: decrypted };
}

function toBase64(s: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

// qqPlayLyricInfo（qq.go）：网关 GetPlayLyricInfo。lyric / trans 都是 3DES + zlib 的 hex 密文。
// qrc_t 与 lrc_t 都是 0 表示这首没有逐字也没有整行（lyric 字段这时不可信）。
// 用旧会话没问成时换一个新的再问一次：会话会被对面提前作废（不止 6 小时到期这一种），不换的话这个进程里、
// 存盘的那份有效期内都拿不到逐字。刚拿的会话也不行就不是会话的事，不再试。
async function playLyricInfo(ctx: SourceContext, songId: number, track: Track, intervalSecs: number): Promise<QrcResult | undefined> {
  let data: Record<string, unknown> | undefined;
  for (let attempt = 0; attempt < 2 && !data; attempt++) {
    const got = await ensureSession(ctx);
    if (!got) return undefined;
    const { sess } = got;
    data = await musicuPost(ctx, "GetPlayLyricInfo", "music.musichallSong.PlayLyricInfo", {
      albumName: toBase64(track.album ?? ""), crypt: 1, ct: 19, cv: 2111, interval: Math.trunc(intervalSecs),
      lrc_t: 0, qrc: 1, qrc_t: 0, roma: 1, roma_t: 0, singerName: toBase64(track.artist), songID: songId,
      songName: toBase64(track.title), trans: 1, trans_t: 0, type: 0,
    }, { ...commBase, uid: sess.uid, sid: sess.sid, userip: sess.userip });
    if (data || !got.reused) break;
    await dropSession(ctx);
  }
  if (!data) return undefined;
  const str = (k: string): string => asString(data[k]);
  const res: QrcResult = { line: "", plain: "", translation: str("trans") ? auxiliaryToLrc(await decryptQrc(str("trans"))) : "" };
  const lyric = str("lyric");
  const t = String(data.qrc_t ?? "0") !== "0" ? String(data.qrc_t) : String(data.lrc_t ?? "0");
  if (lyric === "" || t === "0") return res;
  return applyDecrypted(res, await decryptQrc(lyric));
}

// qqLyricDownloadAt（qqfallback.go）：网页接口 lyric_download.fcg，不要会话。<result> 是 0（有）或 -1（查无）算答了。
// 原文段是加密 QRC（没逐字的歌给明文纯文本），译文段是明文 LRC。
async function lyricDownload(ctx: SourceContext, songId: number): Promise<QrcResult | undefined> {
  return tryHosts(ctx, webHosts, async (host) => {
    const res = await request(ctx, {
      url: `https://${host}/qqmusic/fcgi-bin/lyric_download.fcg`,
      method: "POST",
      headers: { ...webHeaders, "Content-Type": "application/x-www-form-urlencoded" },
      body: `version=15&miniversion=82&lrctype=4&musicid=${songId}`,
    });
    if (res.status !== 200) return refused(ctx);
    const f = parseLyricDownloadBody(res.body);
    if (f.result !== "0" && f.result !== "-1") return refused(ctx);
    const trans = f.trans ? (auxiliaryToLrc(await decryptQrc(f.trans)) || auxiliaryToLrc(f.trans)) : "";
    const base: QrcResult = { line: "", plain: "", translation: trans };
    const dec = f.content ? await decryptQrc(f.content) : "";
    if (dec) return applyDecrypted(base, dec);
    // 解不开的密文（一长串 hex）不是歌词：以前当「纯文本歌词」留着，只因为它是一行、凑不够 3 行才没显示出来
    return { ...base, plain: looksLikeCipher(f.content) ? "" : f.content };
  });
}

function looksLikeCipher(s: string): boolean {
  return s.length >= 16 && /^[0-9a-f\s]+$/i.test(s);
}

// resolveQQLyricAt（qq.go）：整行歌词老接口。响应可能被 JSONP 包着，截第一个 { 到最后一个 }。
// code 只认 0（有）和 -1901（这首没词），别的是风控 / 拒绝。
async function lineLyric(ctx: SourceContext, mid: string): Promise<string | undefined> {
  return tryHosts(ctx, webHosts, async (host) => {
    const res = await request(ctx, {
      url: `https://${host}/lyric/fcgi-bin/fcg_query_lyric_new.fcg?format=json&nobase64=1&g_tk=5381&songmid=${encodeURIComponent(mid)}`,
      headers: webHeaders,
    });
    if (res.status !== 200) return refused(ctx);
    const i = res.body.indexOf("{");
    const j = res.body.lastIndexOf("}");
    if (i < 0 || j <= i) return refused(ctx);
    let out: Record<string, unknown> | undefined;
    try {
      out = asRecord(JSON.parse(res.body.slice(i, j + 1)) as unknown);
    } catch {
      return refused(ctx);
    }
    if (!out) return refused(ctx);
    for (const c of [out.code, out.retcode]) if (typeof c === "number" && c !== 0 && c !== -1901) return refused(ctx);
    return asString(out.lyric);
  });
}

// fcg_play_single_song（qqSongDetailWebAt）：搜索结果里没带数字 songID 时补查。
async function numericSongId(ctx: SourceContext, cand: SongCandidate): Promise<number | undefined> {
  if (cand.internalId) return songIdOf(Number(cand.internalId));
  return tryHosts(ctx, webHosts, async (host) => {
    const url = `https://${host}/v8/fcg-bin/fcg_play_single_song.fcg?format=json&platform=yqq&inCharset=utf8&outCharset=utf-8&songmid=${encodeURIComponent(cand.songId)}`;
    const data = asRecord(await requestJson(ctx, { url, headers: webHeaders }));
    return songIdOf(asRecord(asArray(data?.data)[0])?.id);
  });
}

export const qqSource: LyricSource = {
  name: "qq",

  // 各搜索词变体依次试，有一个搜出过门的候选就收工。
  async search(track, ctx) {
    for (const q of searchQueries(track)) {
      const ranked = rankSongCandidates((await clientSearch(ctx, q)) ?? [], track);
      if (ranked.length > 0) return ranked;
    }
    return [];
  },

  // 逐字优先走网关，网关没问成（拿不到会话、几个主机都不通）走 lyric_download.fcg；两边都没给整行时问整行老接口。
  async fetchLyrics(cand, track, ctx) {
    const id = await numericSongId(ctx, cand);
    let qrc: QrcResult | undefined;
    if (id) {
      const interval = (cand.durationMs ?? track.durationMs ?? 0) / 1000;
      qrc = (await playLyricInfo(ctx, id, track, interval)) ?? (await lyricDownload(ctx, id));
    }
    let lrc = qrc?.line ?? "";
    let plain = qrc?.plain ?? "";
    if (!lrc) {
      const line = await lineLyric(ctx, cand.songId);
      if (line === undefined && !qrc) return undefined;
      if (line && isTimedLrc(line)) lrc = line;
      else if (line && !plain) plain = line;
    }
    const payload: LyricsPayload = { lrc };
    if (qrc?.words) payload.words = qrc.words;
    if (qrc?.translation) payload.translation = qrc.translation;
    if (!lrc && plain.trim()) payload.plain = plain;
    return payload;
  },
};
