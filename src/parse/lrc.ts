// LRC 解析：逐行 LRC、一行多时间戳（压缩写法）、增强 LRC（`<mm:ss.xx>` 逐字）、行内方括号逐字。
//
// 移植自 Yudaotor/lyrimuse：
//   - lyrimuse/Sources/LyrimuseCore/Lyrics/LRCParser.swift（逐行、多时间戳、去段落标记、[offset:]）
//   - lyrimuse-engine/wordtimedlrc.go（parseWordTimedLine / splitWordTimedLRC：逐字写法拆成逐行 + 逐字）
//   - lyrimuse-engine/match.go（isTimedLRC、lrcTimestampRe、lrcFracMs）
//   - shared/lyric-notices.json（源塞进歌词里的声明行判据）

import type { LyricLine, LyricWord } from "../model.ts";

// 小数部分可选：`[mm:ss]` 也是合法 LRC 时间戳（match.go lrcTimestampRe）。
export const lrcTimestampRe = /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g;
const lrcTimestampCaptureRe = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/;

// lrcFracMs（match.go）：小数位 1~3 位，右补零取前 3 位当毫秒（.5 / .50 / .500 都是 500ms）。1 位小数不能读成 ×10ms。
export function lrcFracMs(frac: string | undefined): number {
  if (!frac) return 0;
  return Number((frac + "00").slice(0, 3));
}

export function stripLrcTimestamps(line: string): string {
  return line.replace(lrcTimestampRe, "");
}

// isTimedLRC（match.go）：是不是真的逐行带时间戳，而不是源偶尔返回的纯文本（带 [Verse 1] 这类段落标签，
// 或只有开头一行署名挂了孤立时间戳）。要求至少 3 行、过半的非空行带时间戳，且时间戳至少有 3 个不同的值
// （QQ 偶尔回一份全是 [00:00.00] 的歌词，实际是纯文本）。空行不进分母：「每句之间空一行」的 LRC 一半是空行。
export function isTimedLrc(s: string): boolean {
  if (s === "" || s.length >= 20000) return false;
  let nonEmpty = 0;
  let timed = 0;
  const distinct = new Set<number>();
  for (const l of s.split("\n")) {
    if (l.trim() === "") continue;
    nonEmpty++;
    const m = lrcTimestampCaptureRe.exec(l);
    if (!m) continue;
    timed++;
    if (distinct.size < 3) distinct.add((Number(m[1]) * 60 + Number(m[2])) * 1000 + lrcFracMs(m[3]));
  }
  return timed >= 3 && timed * 2 >= nonEmpty && distinct.size >= 3;
}

// lrcTimestamp：毫秒写回 `[mm:ss.cc]`，网易云 v1 署名行换回老写法时用（netease.go 的 lrcTimestamp 同格式）。
export function formatLrcTimestamp(ms: number): string {
  const m = Math.floor(ms / 60000);
  const s = Math.floor(ms / 1000) % 60;
  const cs = Math.floor((ms % 1000) / 10);
  return `[${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}]`;
}

// ---- 声明行（shared/lyric-notices.json）----
// 源塞进歌词里的版权 / 授权 / 译文来源声明。translation 面清洗译文轨；body 面在打分取末句、数正文行时跳过。

interface NoticeRule {
  re: RegExp;
  translation: boolean;
}

const noticeRules: NoticeRule[] = [
  { re: /翻[译譯]作品的?著作[权權]/, translation: true },
  { re: /QQ音[乐樂].*著作[权權]|著作[权權].*QQ音[乐樂]/, translation: true },
  { re: /歌[词詞]翻[译譯]由.*提供|提供.*歌[词詞]翻[译譯]由/, translation: true },
  { re: /未[经經][^。]{0,12}(许可|許可|授权|授權|同意)/i, translation: false },
  { re: /不得(翻录|翻錄|翻唱|复制|複製|转载|轉載|使用|下载|下載)/i, translation: false },
  { re: /版[权權]所有|保留(所有)?[权權]利/i, translation: false },
  { re: /(专辑|專輯)所?涉及的?(任何|所有|全部)作品|包括但不限[于於][^。]{0,4}(词曲|詞曲|录音|錄音|录像|錄像|錄影)|(摄影|攝影)[^。]{0,3}(美术|美術)等?作品/, translation: false },
  { re: /all rights reserved|unauthor(i[sz]ed)? (copying|reproduction|duplication)/i, translation: false },
  { re: /(已获|已獲|获得|獲得|取得|经过|經過|通过|通過|获授|獲授)[^。]{0,10}授[权權]/i, translation: false },
  { re: /(正版|正式|独家|獨家|官方)授[权權]/i, translation: false },
  { re: /字幕由.{0,24}(技术|技術)生成/i, translation: false },
  { re: /^由.{1,30}(公司|Co\.?,? ?Ltd\.?)提供$/i, translation: false },
  { re: /^contains (an? )?(interpolations?|samples?|elements?) (of|from)([^A-Za-z]|$)/i, translation: false },
];

// isTranslationNotice（qq.go）：译文轨开头的版权 / 译者声明，挂在第一句之前的时间戳上，不剔会被贴成第一句的译文。
export function isTranslationNotice(text: string): boolean {
  const t = text.trim();
  return noticeRules.some((r) => r.translation && r.re.test(t));
}

// isBodyNoticeLine（lyricnotices.go）：正文里的声明行。
export function isBodyNoticeLine(text: string): boolean {
  const t = text.trim();
  return noticeRules.some((r) => r.re.test(t));
}

// ---- 解析 ----

// [offset:±毫秒]：正数 = 歌词整体提前显示（LRC 规范，LRCParser.swift parseOffsetMs）。超过 10 秒当畸形数据不认。
const offsetRe = /\[offset:\s*([+-]?\d+)\s*\]/i;
const maxOffsetMs = 10_000;

export function parseLrcOffsetMs(text: string): number {
  const m = offsetRe.exec(text);
  if (!m) return 0;
  const v = Number(m[1]);
  return Math.abs(v) <= maxOffsetMs ? v : 0;
}

// wordtimedlrc.go 的三条正则。行首连着的方括号时间戳是行起点；正文里的尖括号 / 方括号时间标记是逐字时间。
const leadingTagRe = /^(?:\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/;
const wordTagRe = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>|\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
// 包了两层的段落标记 `[[Verse 1]]` 和其余方括号标签（LRCParser.swift）：纯文本正文里去掉。
const doubleBracketRe = /\s*(?:\[\[[^[\]]*\]\]\s*)+/g;
const bracketRe = /\[[^\]]*\]/g;

// wordTimedTailCapMs（wordtimedlrc.go）：最后一个词 / 最后一行没有结束时间时，延到下一行起点，最多这么长。
export const tailCapMs = 5000;

function tagMs(min: string | undefined, sec: string | undefined, frac: string | undefined): number {
  return (Number(min ?? 0) * 60 + Number(sec ?? 0)) * 1000 + lrcFracMs(frac);
}

interface RawWord {
  text: string;
  start: number;
  end: number; // -1 = 没给，按下一个词 / 下一行补
}

interface ParsedLine {
  starts: number[];
  text: string;
  words: RawWord[]; // 空 = 这一行没有逐字
}

// parseWordTimedLine（wordtimedlrc.go）：拆一行。返回 undefined 表示不是带时间戳的歌词行（元信息标签、空行、纯文本）。
function parseLine(line: string): ParsedLine | undefined {
  const lead = leadingTagRe.exec(line)?.[0] ?? "";
  const starts: number[] = [];
  for (const m of lead.matchAll(wordTagRe)) starts.push(tagMs(m[4], m[5], m[6]));
  const rest = line.slice(lead.length);
  const tags = [...rest.matchAll(wordTagRe)];
  if (tags.length === 0) {
    if (starts.length === 0) return undefined;
    const text = rest.replace(doubleBracketRe, " ").replace(bracketRe, "").trim();
    return { starts, text, words: [] };
  }
  // 正文里有时间标记：逐字行。行首第一个时间戳是行起点，没有就用第一个标记。
  const at = (m: RegExpMatchArray): number => (m[1] !== undefined ? tagMs(m[1], m[2], m[3]) : tagMs(m[4], m[5], m[6]));
  const first = tags[0]!;
  const lineStart = starts[0] ?? at(first);
  const words: RawWord[] = [];
  const head = rest.slice(0, first.index);
  if (head.trim() !== "") words.push({ text: head, start: lineStart, end: -1 });
  tags.forEach((t, i) => {
    const segStart = t.index! + t[0].length;
    const segEnd = i + 1 < tags.length ? tags[i + 1]!.index! : rest.length;
    const seg = rest.slice(segStart, segEnd);
    const ms = at(t);
    if (seg.trim() === "") {
      // 后面没有字的标记：上一个词的终点；夹在两个词中间的空白挂到上一个词尾巴上。
      const prev = words[words.length - 1];
      if (prev) {
        if (prev.end < 0) prev.end = ms;
        prev.text += seg;
      }
      return;
    }
    words.push({ text: seg, start: ms, end: -1 });
  });
  const text = words.map((w) => w.text).join("").trim();
  if (text === "") return { starts: [lineStart], text: "", words: [] };
  // 词的起点倒退：不是可信的逐字，当整行。只有一个词的行（只在行尾写结束时间的逐行写法）也不算逐字。
  const backwards = words.some((w, i) => i > 0 && w.start < words[i - 1]!.start);
  return { starts: [lineStart], text, words: backwards || words.length < 2 ? [] : words };
}

interface TimedEntry {
  start: number;
  text: string;
  words: RawWord[];
  marker: boolean; // 只有时间戳没有字：只当上一句的终点，不出行
}

// parseLrc：LRC 文本 → 统一模型的行。不带时间戳的行（元信息、纯文本）丢掉；判断整份是不是逐行歌词用 isTimedLrc。
// 逐字的行占带时间戳的行不到一半时整份不给逐字（splitWordTimedLRC 同一条：零星几行逐字不能让整份算逐字歌词）。
export function parseLrc(text: string): LyricLine[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const offset = parseLrcOffsetMs(normalized);
  const entries: TimedEntry[] = [];
  let wordLines = 0;
  for (const raw of normalized.split("\n")) {
    const p = parseLine(raw.trim());
    if (!p) continue;
    if (p.text === "") {
      for (const s of p.starts) entries.push({ start: s, text: "", words: [], marker: true });
      continue;
    }
    if (p.words.length > 0) wordLines++;
    for (const s of p.starts) entries.push({ start: s, text: p.text, words: p.words, marker: false });
  }
  const lyricLines = entries.filter((e) => !e.marker).length;
  const keepWords = wordLines > 0 && wordLines * 2 >= lyricLines;
  // 稳定排序：压缩写法展开的行、原文和译文同时间戳的行保持原来先后。
  entries.sort((a, b) => a.start - b.start);

  // 往后找第一条起点晚于 from 的（同一时间戳的紧挨着那条不算下一句），延到它为止。
  // 逐字歌词照 wordtimedlrc.go 封顶 tailCapMs（最后一个词没写终点时别一直亮到间奏后）；
  // 逐行歌词跟 App 的 LRCParser 一样亮到下一句开始，只有最后一句没有下一句时才用 tailCapMs。
  const nextStart = (i: number, from: number): number => {
    for (let j = i + 1; j < entries.length; j++) {
      const s = entries[j]!.start;
      if (s > from) return keepWords ? Math.min(s, from + tailCapMs) : s;
    }
    return from + tailCapMs;
  };

  const out: LyricLine[] = [];
  entries.forEach((e, i) => {
    if (e.marker) return;
    const shift = (ms: number): number => Math.max(0, ms - offset);
    if (keepWords && e.words.length > 0) {
      const words: LyricWord[] = e.words.map((w, k) => {
        let end = w.end;
        if (end < w.start) end = k + 1 < e.words.length ? e.words[k + 1]!.start : nextStart(i, w.start);
        return { text: w.text, startMs: shift(w.start), endMs: shift(end) };
      });
      const startMs = Math.min(shift(e.start), words[0]!.startMs);
      out.push({ startMs, endMs: words[words.length - 1]!.endMs, text: e.text, words });
      return;
    }
    out.push({ startMs: shift(e.start), endMs: shift(nextStart(i, e.start)), text: e.text });
  });
  return out;
}
