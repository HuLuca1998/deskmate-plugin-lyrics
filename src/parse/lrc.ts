// LRC 解析：逐行 LRC、一行多时间戳（压缩写法）、增强 LRC（`<mm:ss.xx>` 逐字）、行内方括号逐字。
//
// 移植自 Yudaotor/lyrimuse：
//   - lyrimuse/Sources/LyrimuseCore/Lyrics/LRCParser.swift（逐行、多时间戳、去段落标记、[offset:]）
//   - lyrimuse-engine/wordtimedlrc.go（parseWordTimedLine / splitWordTimedLRC：逐字写法拆成逐行 + 逐字）
//   - lyrimuse-engine/match.go（isTimedLRC、lrcTimestampRe、lrcFracMs）
//   - shared/lyric-notices.json（源塞进歌词里的声明行判据）

import type { LyricLine, LyricWord } from "../model.ts";

// 一个 LRC 时间戳的写法，全仓库只在这里写一遍（捕获组：分、秒、小数）。小数部分可选：`[mm:ss]` 也是合法时间戳（match.go
// lrcTimestampRe）；分钟认到三位、秒认一两位，和下面拆行的 wordTagRe 一个口径——以前判定只认两位分钟，
// 解析却认三位，100 分钟以上的条目（qrcToLineLrc 自己就会写出 `[100:00.000]`）解得出来、过不了门。
export const lrcStampSource = String.raw`\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]`;
// 带 g 的只拿去 replace / matchAll（它们每次从头来）；要 test / exec 的各自用 lrcStampSource 新建，别共用这个的 lastIndex。
export const lrcTimestampRe = new RegExp(lrcStampSource, "g");
const lrcTimestampCaptureRe = new RegExp(lrcStampSource);

// 一份歌词最多认这么长、一行最多认这么长：对面回畸形或超大的数据时，下面几处按行、按起点扫的正则是平方级的
// （实测单行 10 万个空格 5.7 秒、10 MB 同一个时间戳 82 秒），命令会卡到宿主的 60 秒上限、连别的源的结果一起丢。
// 正常歌词远到不了：700 行的逐字增强 LRC 约 20 KB，一行几十到几百字。
export const MAX_LRC_CHARS = 200_000;
export const MAX_LRC_LINE_CHARS = 2000;
// isTimedLrc 的整份上限（match.go 原值）：再长的当不是歌词
const TIMED_LRC_MAX_CHARS = 20_000;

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
  if (s === "" || s.length >= TIMED_LRC_MAX_CHARS) return false;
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

// 声明行都是一两句话；再长的不是声明，也别拿去跑带 `.*` 的那几条规则（三万个「QQ音乐」要 2 秒多）
const MAX_NOTICE_CHARS = 300;

// isTranslationNotice（qq.go）：译文轨开头的版权 / 译者声明，挂在第一句之前的时间戳上，不剔会被贴成第一句的译文。
export function isTranslationNotice(text: string): boolean {
  const t = text.trim();
  if (t.length > MAX_NOTICE_CHARS) return false;
  return noticeRules.some((r) => r.translation && r.re.test(t));
}

// isBodyNoticeLine（lyricnotices.go）：正文里的声明行。
export function isBodyNoticeLine(text: string): boolean {
  const t = text.trim();
  if (t.length > MAX_NOTICE_CHARS) return false;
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
const leadingTagRe = new RegExp(String.raw`^(?:\s*${lrcStampSource})+`);
const wordTagRe = new RegExp(String.raw`<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>|${lrcStampSource}`, "g");
// 包了两层的段落标记 `[[Verse 1]]` 和其余方括号标签（LRCParser.swift）：纯文本正文里去掉。
const doubleBracketRe = /\s*(?:\[\[[^[\]]*\]\]\s*)+/g;
const bracketRe = /\[[^\]]*\]/g;

// 去掉正文里的段落标记和方括号标签。两条正则在畸形输入上都是平方级的（一长串空白、一长串没有右括号的 `[`），
// 所以先看用不用得着：没有 `[[` 不跑第一条；第二条只跑到最后一个 `]` 为止——那之前的每个 `[` 都找得到右括号。
export function stripBracketTags(rest: string): string {
  let s = rest.includes("[[") ? rest.replace(doubleBracketRe, " ") : rest;
  const end = s.lastIndexOf("]");
  if (end >= 0) s = s.slice(0, end + 1).replace(bracketRe, "") + s.slice(end + 1);
  return s.trim();
}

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
    return { starts, text: stripBracketTags(rest), words: [] };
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

// 原文和译文写成「同一个时间戳的两行」的双语 LRC（LRCLIB 上中日韩歌曲常见）：不并的话两行各算一句，
// 「现在唱到哪一句」永远落在后面那行（译文），原文一帧都轮不到。成对的时间戳占多数时才并：
// 偶尔两句撞了同一个时间戳的普通歌词不动。返回并掉的那些下标。
function bilingualPairs(entries: readonly TimedEntry[]): Set<number> {
  const seconds: number[] = [];
  let groups = 0;
  for (let i = 0; i < entries.length; ) {
    let j = i;
    while (j < entries.length && entries[j]!.start === entries[i]!.start) j++;
    const real: number[] = [];
    for (let k = i; k < j; k++) if (!entries[k]!.marker) real.push(k);
    if (real.length > 0) groups++;
    if (real.length === 2 && entries[real[0]!]!.text !== entries[real[1]!]!.text) seconds.push(real[1]!);
    i = j;
  }
  return seconds.length >= 3 && seconds.length * 2 > groups ? new Set(seconds) : new Set();
}

// parseLrc：LRC 文本 → 统一模型的行。不带时间戳的行（元信息、纯文本）丢掉；判断整份是不是逐行歌词用 isTimedLrc。
// 逐字的行占带时间戳的行不到一半时整份不给逐字（splitWordTimedLRC 同一条：零星几行逐字不能让整份算逐字歌词）。
// opts.offsetMs：不用这份自己的 [offset:]，用给的——译文轨要跟着原文的偏移走（见 index.ts attachTranslation）。
export function parseLrc(text: string, opts: { offsetMs?: number } = {}): LyricLine[] {
  const capped = text.length > MAX_LRC_CHARS ? text.slice(0, MAX_LRC_CHARS) : text;
  const normalized = capped.replace(/\r\n?/g, "\n");
  const offset = opts.offsetMs ?? parseLrcOffsetMs(normalized);
  const entries: TimedEntry[] = [];
  let wordLines = 0;
  for (const raw of normalized.split("\n")) {
    const p = parseLine((raw.length > MAX_LRC_LINE_CHARS ? raw.slice(0, MAX_LRC_LINE_CHARS) : raw).trim());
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
  const translations = bilingualPairs(entries);

  // 第 i 条之后第一条起点晚于 from 的（同一时间戳的紧挨着那条不算下一句），延到它为止。排过序了，二分找：
  // 以前对每一行都往后一条条扫，整份全是同一个时间戳时是平方级的。
  // 逐字歌词照 wordtimedlrc.go 封顶 tailCapMs（最后一个词没写终点时别一直亮到间奏后）；
  // 逐行歌词跟 App 的 LRCParser 一样亮到下一句开始，只有最后一句没有下一句时才用 tailCapMs。
  const nextStart = (i: number, from: number): number => {
    let lo = i + 1;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid]!.start > from) hi = mid;
      else lo = mid + 1;
    }
    const s = entries[lo]?.start;
    if (s === undefined) return from + tailCapMs;
    return keepWords ? Math.min(s, from + tailCapMs) : s;
  };

  const out: LyricLine[] = [];
  entries.forEach((e, i) => {
    if (e.marker) return;
    if (translations.has(i)) {
      // 紧挨着的上一句就是它的原文（bilingualPairs 保证这一组正好两行）
      const origin = out[out.length - 1];
      if (origin) origin.translation = e.text;
      return;
    }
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
