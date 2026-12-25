// QQ 音乐 QRC：解密后的 XML 里 LyricContent 属性的正文。每行 `[行始ms,行长ms]` 后跟若干 `词(词始ms,词长ms)`——
// 跟 yrc 相反，词在前、时间标记在后，只有两个数字。
//
// 移植自 Yudaotor/lyrimuse 的 lyrimuse-engine/qq.go：
//   extractQRCLyricContent、qrcToYRC（按时间标记的位置切词）、qrcToLineLRC、qqAuxiliaryPlainToLRC、cleanQQAuxiliaryLRC、
//   splitQRCKanaLine；以及 qqfallback.go 里 lyric_download.fcg 的应答抠取。

import type { LyricLine, LyricWord } from "../model.ts";
import { isTimedLrc, isTranslationNotice, lrcStampSource, lrcTimestampRe } from "./lrc.ts";
import { mergeWhitespaceWords } from "./yrc.ts";

const lineHeadRe = /^\[(\d+),(\d+)\]/;
const hasLrcStampRe = new RegExp(lrcStampSource);
const wordTimingRe = /\((\d+),(\d+)\)/g;

// XML 预定义实体和数字实体反转义（Go 版用 html.UnescapeString；这里只会遇到 XML 那几个，外加最常见的 &nbsp;）。
// 数字实体超出 Unicode 范围（&#99999999;）、落在代理区时原样留着：String.fromCodePoint 对越界的直接抛 RangeError，
// 一个坏实体就让这首的逐字整份没了。
export function unescapeXml(s: string): string {
  return s.replace(/&(lt|gt|amp|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);/g, (m, e: string) => {
    switch (e) {
      case "lt": return "<";
      case "gt": return ">";
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
      case "nbsp": return " ";
    }
    const code = e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    const valid = Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return valid ? String.fromCodePoint(code) : m;
  });
}

// extractQRCLyricContent（qq.go）：从解密后的 XML 取第一轨 LyricContent。不用 XML 解析器：QQ 不转义正文里的字面双引号
// （`you say "What have I got to lose"`），标准解析器吃不下；非贪婪匹配又会在第一个引号处截断正文。
// 做法：先截到下一个 `<Lyric_` 之前（有多轨时别吞进第二轨），再贪婪匹配到最后一个 `"/>`。
export function extractQrcLyricContent(xml: string): string {
  const start = xml.indexOf('LyricContent="');
  if (start < 0) return "";
  let seg = xml.slice(start);
  const next = seg.indexOf("<Lyric_");
  if (next >= 0) seg = seg.slice(0, next);
  const m = /LyricContent="([\s\S]*)"\s*\/>/.exec(seg);
  return m ? unescapeXml(m[1]!) : "";
}

// splitQRCKanaLine（qq.go）：日文歌正文里有一行 `[kana:…]` 假名标注，不是歌词，摘掉。
function dropKanaLine(content: string): string {
  return content.split("\n").filter((l) => {
    const t = l.trim();
    return !(t.startsWith("[kana:") && t.endsWith("]"));
  }).join("\n");
}

// parseQrc：QRC 正文 → 带逐字的行。按时间标记的位置切词（qrcToYRC 的做法），词 = 两个标记之间的全部文本，
// 括号、空格一视同仁——用排除括号的字符类去匹配词文本的话，「Adele (阿黛尔)」里的括号词会漏掉。
// 没有词计时的行（[ti:] 这类元数据）跳过；纯空白词并进前一个词（qrcToYRC 末尾在源头归并的那一步）。
export function parseQrc(content: string): LyricLine[] {
  const out: LyricLine[] = [];
  for (const rawLine of dropKanaLine(content).replace(/\r\n?/g, "\n").split("\n")) {
    const head = lineHeadRe.exec(rawLine);
    if (!head) continue;
    const body = rawLine.slice(head[0].length);
    const marks = [...body.matchAll(wordTimingRe)];
    if (marks.length === 0) continue;
    let words: LyricWord[] = [];
    let prev = 0;
    for (const m of marks) {
      // 词在标记前面：这个标记对应的是它前面那段文本。
      const text = body.slice(prev, m.index);
      prev = m.index! + m[0].length;
      if (text === "") continue;
      const start = Number(m[1]);
      words.push({ text, startMs: start, endMs: start + Number(m[2]) });
    }
    // 最后一个标记之后的残留：格式正常时没有，异常数据接到最后一个词上而不是悄悄丢掉。
    const tail = body.slice(prev);
    if (tail.trim() !== "" && words.length > 0) words[words.length - 1]!.text += tail;
    words = mergeWhitespaceWords(words);
    const text = words.map((w) => w.text).join("").trim();
    if (text === "") continue;
    const lineStart = Number(head[1]);
    const lineDur = Number(head[2]);
    out.push({ startMs: lineStart, endMs: lineDur > 0 ? lineStart + lineDur : words[words.length - 1]!.endMs, text, words });
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

function isOffsetTag(line: string): boolean {
  return line.toLowerCase().startsWith("[offset:");
}

function pad(n: number, w: number): string {
  return String(n).padStart(w, "0");
}

// qrcToLineLRC（qq.go）：QRC 压成逐行 LRC。行头 → `[mm:ss.SSS]`，去掉每个词后面的计时，空白折成单个空格。
// 只剩计时没有文字的行、`//` 占位行、版权声明行丢掉；[offset:] 原样保留，其它元数据行丢掉。
export function qrcToLineLrc(qrc: string): string {
  const out: string[] = [];
  for (const raw of qrc.split("\n")) {
    const line = raw.trim();
    if (isOffsetTag(line)) {
      out.push(line);
      continue;
    }
    const m = lineHeadRe.exec(line);
    if (!m) continue;
    const startMs = Number(m[1]);
    const text = line.slice(m[0].length).replace(wordTimingRe, "").split(/\s+/).filter(Boolean).join(" ");
    if (text === "" || text === "//" || isTranslationNotice(text)) continue;
    out.push(`[${pad(Math.floor(startMs / 60000), 2)}:${pad(Math.floor(startMs / 1000) % 60, 2)}.${pad(startMs % 1000, 3)}]${text}`);
  }
  return out.join("\n");
}

// cleanQQAuxiliaryLRC（qq.go）：已经是逐行 LRC 的辅助轨（译文）只留带时间戳、有正文、不是 `//` 占位、不是版权声明的行。
function cleanAuxiliaryLrc(lrc: string): string {
  const out: string[] = [];
  for (const raw of lrc.split("\n")) {
    const t = raw.trim();
    if (isOffsetTag(t)) {
      out.push(t);
      continue;
    }
    if (!t.startsWith("[") || !hasLrcStampRe.test(t)) continue;
    const text = t.replace(lrcTimestampRe, "").trim();
    if (text === "" || text === "//" || isTranslationNotice(text)) continue;
    out.push(t);
  }
  return out.join("\n");
}

// qqAuxiliaryPlainToLRC（qq.go）：GetPlayLyricInfo 的 trans / roma 轨解密后的明文 → 逐行 LRC。
// 两种形态都见过：直接是 LRC（译文常见），或沿用 QRC 的 XML 包装 + 逐字计时（罗马音常见）。清洗完不够逐行歌词的门槛就当没有。
export function auxiliaryToLrc(plain: string): string {
  const content = extractQrcLyricContent(plain) || plain;
  const hasQrcTiming = content.split("\n").some((l) => lineHeadRe.test(l.trim()));
  const lrc = hasQrcTiming ? qrcToLineLrc(content) : cleanAuxiliaryLrc(content);
  return isTimedLrc(lrc) ? lrc : "";
}

// lyric_download.fcg 的应答是包在注释里的类 XML（有 `<miniversion="1" />` 这种不合法的写法），只按标签名抠 CDATA（qqfallback.go）。
export interface LyricDownloadFields {
  result: string | undefined;
  content: string;
  trans: string;
  roma: string;
}

export function parseLyricDownloadBody(body: string): LyricDownloadFields {
  const field = (tag: string): string => {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`).exec(body);
    return m ? m[1]!.trim() : "";
  };
  return {
    result: /<result>(-?\d+)<\/result>/.exec(body)?.[1],
    content: field("content"),
    trans: field("contentts"),
    roma: field("contentroma"),
  };
}
