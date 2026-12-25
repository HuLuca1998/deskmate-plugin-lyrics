// 候选打分与挑选：各源搜回来的曲目先过身份门（歌名、歌手），取回歌词后按「是不是真的逐行带时间、
// 时长对不对得上、是不是另一次录音、有没有逐字 / 译文」打分，挑出最可信的一份。
//
// 移植自 Yudaotor/lyrimuse 的 lyrimuse-engine/match.go：scoreLyricCandidateDetailed 的核心各档、isCreditOnlyLRC、
// isCreditLine / isRelaxedCreditLine、lastLRCTimestampSecs、durationFits、sourceReportsAnotherRecording、
// sourceDurationFits、usableWordTiming、identityTermPoints、contentLineCount；lyricmarker.go 的 isLyricMarkerLine（简化）；
// netease.go 的 isInstrumentalPlaceholderLyric。跨源共识、印证豁免、语种版本、同源加权等没搬，见 README。

import type { SourceContext } from "./http.ts";
import type { LyricLine, SourceName, Track } from "./model.ts";
import { isBodyNoticeLine, isTimedLrc, lrcFracMs, lrcStampSource, lrcTimestampRe } from "./parse/lrc.ts";
import {
  albumScore, anyArtistMatches, lyricTitleAccepted, recordingVersionTags, titleMatchTierPoints, versionTagsMismatch,
} from "./names.ts";

// 搜索结果里的一条曲目。
export interface SongCandidate {
  source: SourceName;
  songId: string;
  title: string;
  artists: string[];
  album: string;
  durationMs?: number;
  // 源内部的另一种 ID：QQ 搜索结果里的数字 songID（取逐字歌词要用它，songId 放的是 songmid）。
  internalId?: string;
  // 搜索应答里已经带着歌词的源（LRCLIB）直接放这里，取词时不再发请求。
  prefetched?: LyricsPayload;
}

// 从源取回的原始歌词，还没拼成统一模型。
export interface LyricsPayload {
  lrc: string; // 逐行 LRC，没有为空串
  words?: LyricLine[]; // 逐字（yrc / qrc 解析结果）
  translation?: string; // 译文 LRC
  plain?: string; // 只有不带时间戳的歌词时
}

// 一个歌词源：先搜曲目，再按选中的曲目取歌词。两步都只在「没问成」时返回空，「查无」也是空——调用方不区分，换下一条候选。
export interface LyricSource {
  name: SourceName;
  search(track: Track, ctx: SourceContext): Promise<SongCandidate[]>;
  fetchLyrics(cand: SongCandidate, track: Track, ctx: SourceContext): Promise<LyricsPayload | undefined>;
}

// ---- 署名行、标记行 ----

const creditLineRe = /^(作词|作曲|编曲|制作人|演唱|混音|录音|lyrics by|composed by|written by|produced by|arranged by)\s*[:：]/i;
// 「短中文标签 + 冒号」这个结构本身：纯音乐的「歌词」常是一整张职员表（指挥 / 贝斯 / 母带工程师……），枚举堵不完。
const genericHanCreditLineRe = /^\p{Script=Han}{1,8}[:：]/u;
const spacedHanCreditLineRe = /^\p{Script=Han}{1,8}[\s　]+[:：]/u;
const copyrightLabelRe = /^(OP|SP|OA|SA)[\s　]*[:：]/i;
const bilingualCreditLabelRe = /^\p{Script=Han}{1,8}(?:[\s　]*[&/、][\s　]*\p{Script=Han}{1,8})*[\s　]*[A-Za-z][\s&/.'()-]*[A-Za-z][A-Za-z\s&/.'()-]{0,60}[:：]/u;

// 对唱标签（lyricspeaker.go 的已知标记，简化：只认表里这些，不做逐首统计）。「男：」「女：」形状跟「指挥：」一样，
// 不豁免的话一首每句都带标签的对唱歌整份会被当成职员表。
const speakerLabelRe = /^(男声|女声|男合|女合|男女|男|女|合唱|齐唱|伴唱|合|众|齐|旁白|对白|口白|白|念|说|Male|Female|Both|All|Duet|Chorus|Together|M|F|[vV][1-8])[\s\u3000]*[:：]/;

// 「我说：…」「妈妈问：…」是歌词里的对话，不是署名：冒号前以说话的动词收尾，或冒号后面是一句带问号 / 叹号的话。
// 职务名没有以这几个字收尾的（「演唱」「主唱」的「唱」不在内）。Lyrimuse 没有这一条：对话体、书信体的歌整份都是
// 「短中文 + 冒号」，会被当成职员表判废。
const dialogueLabelRe = /^\p{Script=Han}{0,7}[说說问問答喊叫讲講道曰][\s　]*[:：]/u;
const spokenBodyRe = /^[^:：]{1,10}[:：].*[?？!！]/u;

export function isDialogueLine(text: string): boolean {
  if (dialogueLabelRe.test(text)) return true;
  // 明写着职务的不看标点：「演唱：Wham!」「作曲：P!nk」是署名
  return spokenBodyRe.test(text) && !creditLineRe.test(text);
}

// 冒号前是唱的人（对唱标签）或说话的人（对话），不是职务：这一行是歌词。界面认署名行时拿它豁免。
export function isSungLabelLine(text: string): boolean {
  return speakerLabelRe.test(text) || isDialogueLine(text);
}

// isCreditLine（match.go）：严格版，只给「整份只有署名」的判废用——误判代价是整份被扔，宁漏勿多。
export function isCreditLine(text: string): boolean {
  if (speakerLabelRe.test(text) || isDialogueLine(text)) return false;
  return creditLineRe.test(text) || genericHanCreditLineRe.test(text);
}

// isRelaxedCreditLine（match.go）：宽松版，多认「标签 空白 冒号」「OP：」「中文职务 English Role：」，给取末句、数正文行用。
export function isRelaxedCreditLine(text: string): boolean {
  if (speakerLabelRe.test(text) || isDialogueLine(text)) return false;
  return isCreditLine(text) || spacedHanCreditLineRe.test(text) || copyrightLabelRe.test(text) || bilingualCreditLabelRe.test(text);
}

const markerLabels = new Set(["intro", "outro", "verse", "chorus", "prechorus", "bridge", "hook", "interlude", "instrumental",
  "music", "solo", "break", "前奏", "间奏", "尾奏", "副歌", "主歌", "桥段", "纯音乐"]);

// isLyricMarkerLine（lyricmarker.go，简化）：段落标记（[Outro]、(Instrumental)、【间奏】）和只有符号的行（♪、…）。
// 它们挂着时间戳却没有歌词正文，会把一份早唱完的歌词撑进「时长吻合」。
function isLyricMarkerLine(text: string): boolean {
  const t = text.trim();
  if (t === "") return false;
  if (!/[\p{L}\p{N}]/u.test(t)) return true;
  // 只认带括号或冒号的写法：裸的「副歌」「Chorus」可能就是一句歌词。
  const bracketed = /^[[(（【].*[\])）】]$/u.test(t);
  if (!bracketed && !/[:：]$/.test(t)) return false;
  const inner = t.replace(/^[[(（【]\s*/, "").replace(/\s*[\])）】]$/, "").replace(/[:：]$/, "");
  return markerLabels.has(inner.toLowerCase().replace(/[\s\d-]+/g, ""));
}

function lineBodies(lrc: string): string[] {
  return lrc.split("\n").map((l) => l.replace(lrcTimestampRe, "").trim());
}

const metaTagRe = /^\[[A-Za-z_]+:/;

// isInstrumentalPlaceholderLyric（netease.go）：除了署名只剩「纯音乐，请欣赏」这类占位。
function isInstrumentalPlaceholder(lrc: string): boolean {
  let has = false;
  for (const body of lineBodies(lrc)) {
    if (body === "") continue;
    if (body.includes("纯音乐")) {
      has = true;
      continue;
    }
    if (!isRelaxedCreditLine(body)) return false;
  }
  return has;
}

// 同一个「标签：」在一份里出现这么多次就不是职务：职员表里每个职务只写一次，反复出现的是对唱 / 对话的人名（「小明：…」「小红：…」）
const repeatedLabelFloor = 3;

function hanLabel(body: string): string | undefined {
  return /^(\p{Script=Han}{1,8})[:：]/u.exec(body)?.[1];
}

// isCreditOnlyLRC（match.go）：通过了 isTimedLrc、但去掉署名行和元信息行后正文不到 3 行——不是歌词，是职员表。
export function isCreditOnlyLrc(lrc: string): boolean {
  if (isInstrumentalPlaceholder(lrc)) return true;
  const bodies = lineBodies(lrc);
  const seen = new Map<string, number>();
  for (const body of bodies) {
    const label = hanLabel(body);
    if (label) seen.set(label, (seen.get(label) ?? 0) + 1);
  }
  let content = 0;
  for (const body of bodies) {
    if (body === "" || metaTagRe.test(body)) continue;
    const label = hanLabel(body);
    const repeated = label !== undefined && (seen.get(label) ?? 0) >= repeatedLabelFloor;
    if (!repeated && isCreditLine(body)) continue;
    content++;
  }
  return content < 3;
}

// contentLineCount（match.go）：真的在唱的行数。
export function contentLineCount(lrc: string): number {
  return lineBodies(lrc).filter((b) => b !== "" && !metaTagRe.test(b) && !isRelaxedCreditLine(b) && !isBodyNoticeLine(b)).length;
}

// lastLRCTimestampSecs（match.go）：最后一句真歌词的时间（秒）。跳过空白行、署名行、标记行、声明行——网易云常在末句之后
// 补一行「监制：xxx」，时间戳是人工凑的。取所有够格行里所有时间戳的最大值：一行可以挂多个时间戳，还可能倒序。
export function lastLrcTimestampSecs(lrc: string): number | undefined {
  let best: number | undefined;
  for (const line of lrc.split("\n")) {
    const stamps = [...line.matchAll(lrcTimestampRe)];
    if (stamps.length === 0) continue;
    const text = line.replace(lrcTimestampRe, "").trim();
    if (text === "" || isRelaxedCreditLine(text) || isLyricMarkerLine(text) || isBodyNoticeLine(text)) continue;
    for (const m of stamps) {
      const secs = Number(m[1]) * 60 + Number(m[2]) + lrcFracMs(m[3]) / 1000;
      if (best === undefined || secs > best) best = secs;
    }
  }
  return best;
}

// ---- 时长 ----

// durationFitTolerance：末句跟曲长差多少以内算吻合。卡得紧：串了版本的候选跟尾奏长的正确候选有时只差几个百分点。
const durationFitTolerance = 0.25;
// lyricOvershootToleranceSecs：末句比曲长晚这么多以内仍算正常（收尾渐弱、取整）。
const overshootToleranceSecs = 5;
// sourceDurationMismatchTolerance：源自报曲长跟本地差超过 12%（分母取较大者）= 另一次录音。
const sourceDurationTolerance = 0.12;

// durationFits（match.go）：歌词末句跟曲长对得上。末句超过曲长 5 秒以上是物理矛盾，不算吻合。
export function durationFits(lastSecs: number, durationSecs: number): boolean {
  if (durationSecs <= 0) return false;
  if (lastSecs > durationSecs + overshootToleranceSecs) return false;
  return Math.abs(lastSecs - durationSecs) / durationSecs <= durationFitTolerance;
}

// sourceReportsAnotherRecording（match.go）：源自报的曲长说明它挂在另一次录音上。任一方不知道时长时不下结论。
export function sourceReportsAnotherRecording(sourceSecs: number, durationSecs: number): boolean {
  if (durationSecs <= 0 || sourceSecs <= 0) return false;
  return Math.abs(sourceSecs - durationSecs) / Math.max(sourceSecs, durationSecs) > sourceDurationTolerance;
}

// sourceDurationFits（match.go）：检索层挑曲目用，口径同上；任一边不知道时返回 true（没有证据不等于反面证据）。
export function sourceDurationFits(localSecs: number, sourceSecs: number): boolean {
  return !sourceReportsAnotherRecording(sourceSecs, localSecs);
}

// usableWordTiming（match.go）：逐字覆盖到的最后时刻至少要到整行歌词末尾的一半。被截断的逐字残片长得跟完整的一样，
// 不拦的话它照拿逐字加分，用户看到的是「前半段逐字、后面突然没了」。
export const wordTimingCoverageFloor = 0.5;

const leadingStampsRe = new RegExp(String.raw`^(?:\s*${lrcStampSource})+`);

// lastLRCTimestampMs（match.go）：各行行首时间戳里最大的那个，不挑正文（跟 lastLrcTimestampSecs 是两把尺子，这把只给覆盖率用）。
function maxLeadingLrcMs(lrc: string): number {
  let best = 0;
  for (const line of lrc.split("\n")) {
    const head = leadingStampsRe.exec(line)?.[0] ?? "";
    for (const m of head.matchAll(lrcTimestampRe)) {
      best = Math.max(best, (Number(m[1]) * 60 + Number(m[2])) * 1000 + lrcFracMs(m[3]));
    }
  }
  return best;
}

export function usableWordTiming(lrc: string, words: LyricLine[] | undefined): boolean {
  if (!words || words.length === 0) return false;
  // 循环取最大：十万行以上的逐字用 Math.max(...) 展开会爆栈
  let wordEnd = 0;
  for (const l of words) if (l.endMs > wordEnd) wordEnd = l.endMs;
  const lrcEnd = maxLeadingLrcMs(lrc);
  // 两边有一边量不出来时放行：比不了不等于残缺。
  if (lrcEnd <= 0 || wordEnd <= 0) return true;
  return wordEnd >= lrcEnd * wordTimingCoverageFloor;
}

// ---- 打分 ----

export interface ScoreTerm {
  kind: string;
  points: number;
}

export interface ScoreResult {
  score: number; // -1 = 不能用
  terms: ScoreTerm[];
}

// 分值全部照搬 match.go，理由见那边的长注释；这里只记一句话。
export const points = {
  wordTiming: 400, // 逐字是歌词质量的直接证据，压过时长吻合的封顶（300）
  translation: 50,
  durationOff: -500, // 时长明显对不上：重扣而不是否决，「比没有强，但比任何时长对得上的都差」
  overshoot: -700, // 末句超过曲长：物理矛盾，比欠覆盖罚得重
  sourceDurationOff: -400, // 源自报曲长说是另一次录音
  versionTags: -600, // 版本限定词对不上（Live / Demo / 伴奏……）
  linesCap: 200,
} as const;

// identityTermPoints（match.go）：专辑亲和（只加不减）与标题吻合梯度。
function identityPoints(track: Track, cand: SongCandidate): { album: number; title: number } {
  let album = 0;
  if ((track.album ?? "").trim() !== "" && cand.album.trim() !== "") {
    const s = albumScore(cand.album, track.album ?? "");
    album = s >= 200 ? 150 : s >= 100 ? 75 : s >= 1 ? 40 : 0;
  }
  return { album, title: Math.max(titleMatchTierPoints(cand.title, track.title), 0) };
}

// scoreLyricCandidateDetailed（match.go，删减版）：越高越可信；-1 是压根不能用（不管别的候选多差都不选它）。
// 来源本身不加分：同一份歌词换任何一个源，分数一样。
export function scoreCandidate(track: Track, cand: SongCandidate, payload: LyricsPayload): ScoreResult {
  const reject = (kind: string): ScoreResult => ({ score: -1, terms: [{ kind, points: 0 }] });
  const lrc = payload.lrc;
  if (!isTimedLrc(lrc)) return reject(payload.plain ? "rejectPlainTextOnly" : "rejectNotTimed");
  if (isCreditOnlyLrc(lrc)) return reject("rejectCreditOnly");
  const localTags = recordingVersionTags(track.title, track.album ?? "");
  // 本地是伴奏版：人声版的词不配。
  if (localTags.has("instrumental")) return reject("rejectInstrumentalTrack");
  // 本地是 DJ 连续混音里的一段：没有任何源存有 mix 版的轴，换哪份都是错位的原版词。
  if (localTags.has("dj mix") && !recordingVersionTags(cand.title, cand.album).has("dj mix")) return reject("rejectContinuousMix");

  const terms: ScoreTerm[] = [];
  let score = 0;
  const add = (kind: string, p: number): void => {
    if (p === 0) return;
    score += p;
    terms.push({ kind, points: p });
  };
  const durationSecs = (track.durationMs ?? 0) / 1000;
  if (durationSecs > 0) {
    const last = lastLrcTimestampSecs(lrc);
    if (last === undefined) return reject("rejectNoLastTimestamp");
    const ratio = Math.abs(last - durationSecs) / durationSecs;
    if (durationFits(last, durationSecs)) {
      // 连续衰减，封顶 300：时长吻合只是间接代理，会被前奏尾奏系统性带偏。
      add("duration", 100 + Math.trunc(200 * (1 - ratio / durationFitTolerance)));
    } else if (last > durationSecs + overshootToleranceSecs) {
      add("durationOvershoot", points.overshoot);
    } else {
      add("durationOff", points.durationOff);
    }
  }
  // 源自报曲长独立于上一档：上一档量「时间轴铺得够不够长」，这一档量「挂在哪一次录音上」，两者都成立时叠加是有意的。
  if (sourceReportsAnotherRecording((cand.durationMs ?? 0) / 1000, durationSecs)) add("sourceDurationOff", points.sourceDurationOff);
  if (usableWordTiming(lrc, payload.words)) add("wordTiming", points.wordTiming);
  add("lines", Math.min(contentLineCount(lrc), points.linesCap));
  if (versionTagsMismatch(track.title, track.album ?? "", cand.title, cand.album)) add("versionTags", points.versionTags);
  const id = identityPoints(track, cand);
  add("album", id.album);
  add("titleMatch", id.title);
  if (payload.translation && isTimedLrc(payload.translation)) add("translation", points.translation);
  // 扣完夹到 1：重扣表达的是「差」，不是「不能用」。
  return { score: Math.max(score, 1), terms };
}

// 这份歌词可能配的是另一个版本（现场版、重录版、加速版只搜得到原版时）：照样能用，但界面上要提一句。
// 判据是打分里那几档「对不上」：版本限定词不一致、末句超出曲长（物理矛盾）、源自报的曲长说是另一次录音。
// 只是末句离曲尾远（durationOff）不算——尾奏长的歌很常见，源报的曲长对得上就是旁证；源没报曲长、没法旁证时才算。
export function mayBeOtherVersion(terms: readonly ScoreTerm[], sourceDurationKnown: boolean): boolean {
  const has = (kind: string): boolean => terms.some((t) => t.kind === kind);
  if (has("versionTags") || has("durationOvershoot") || has("sourceDurationOff")) return true;
  return has("durationOff") && !sourceDurationKnown;
}

// ---- 检索层挑曲目 ----

// 身份门 + 排序（neteasePickSong / qqPickCandidate / pickLRCLIBSearchResult 的共同骨架）：歌名过 lyricTitleAccepted、
// 歌手对得上才留下；自报曲长对得上的排在前（sourceDurationFits 是第一排序键：差 12% 以上的打分层反正要扣 400），
// 同组内按标题档、专辑分、时长差排。宁可这一源没有，也不要把错的塞给下游。
export function rankSongCandidates(items: SongCandidate[], track: Track): SongCandidate[] {
  const durationSecs = (track.durationMs ?? 0) / 1000;
  const scored = items
    .filter((c) => lyricTitleAccepted(c.title, track.title) && anyArtistMatches(c.artists, track.artist))
    .map((c, i) => {
      const srcSecs = (c.durationMs ?? 0) / 1000;
      return {
        c, i,
        fits: sourceDurationFits(durationSecs, srcSecs) ? 1 : 0,
        title: titleMatchTierPoints(c.title, track.title),
        album: track.album ? albumScore(c.album, track.album) : 0,
        diff: durationSecs > 0 && srcSecs > 0 ? Math.abs(srcSecs - durationSecs) : Number.POSITIVE_INFINITY,
      };
    });
  scored.sort((a, b) => b.fits - a.fits || b.title - a.title || b.album - a.album || a.diff - b.diff || a.i - b.i);
  return scored.map((s) => s.c);
}
