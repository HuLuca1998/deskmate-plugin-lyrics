import type { LyricLine } from "../model.ts";

// 按播放位置找歌词：后台交「歌词」组件、菜单页和桌面卡片的滚动与逐字填色都用这一份，不各写各的。

// 现在唱到第几句：起点不晚于 posMs 的最后一句；第一句还没开始时回 -1。
// lines 按 startMs 升序（数据层保证）；二分查找，每帧调也不费事。
export function lineIndexAt(lines: readonly LyricLine[], posMs: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const line = lines[mid];
    if (line && line.startMs <= posMs) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

// 下一句开始还差多少实际毫秒；同一时刻的行一起跳过，暂停或无效倍速不唤醒。
export function msToNextLine(lines: readonly LyricLine[], posMs: number, rate: number): number | undefined {
  if (!Number.isFinite(posMs) || !Number.isFinite(rate) || rate <= 0) return undefined;
  const next = lines[lineIndexAt(lines, posMs) + 1];
  return next ? (next.startMs - posMs) / rate : undefined;
}

// 一个字填到哪：0～1。还没唱到是 0，唱完是 1。
export function wordProgress(word: { startMs: number; endMs: number }, posMs: number): number {
  if (posMs <= word.startMs) return 0;
  if (posMs >= word.endMs) return 1;
  return (posMs - word.startMs) / (word.endMs - word.startMs);
}

// 一句下面那一行放什么：要译文且有译文就放译文，否则放下一句（跳过空行）。
export function secondLine(
  lines: readonly LyricLine[],
  index: number,
  prefer: "translation" | "next",
): string | undefined {
  const line = lines[index];
  if (prefer === "translation" && line?.translation) return line.translation;
  for (let i = index + 1; i < lines.length; i++) {
    const text = lines[i]?.text.trim();
    if (text) return text;
  }
  return undefined;
}

// 当前句之前的上一句非空歌词（跳过署名行），供 6×3 / 8×3 三行歌词舞台作淡化上下文。
export function previousLine(lines: readonly LyricLine[], index: number, credits: number): string | undefined {
  for (let i = Math.min(index - 1, lines.length - 1); i >= credits; i--) {
    const text = lines[i]?.text.trim();
    if (text) return text;
  }
  return undefined;
}

// 署名行：QQ、网易云的歌词开头常带「词：某某」「编曲：某某」这类行，它们不是歌词。
// 认法：冒号前是一个不太长、不带空格的名头，冒号后有内容。只在第一句真歌词之前认，免得误伤歌词里的冒号。
const CREDIT = /^[^\s：:]{1,10}\s*[：:]\s*\S/;

export function creditCount(lines: readonly LyricLine[]): number {
  let n = 0;
  for (const line of lines) {
    const text = line.text.trim();
    if (text === "" || CREDIT.test(text)) n++;
    else break;
  }
  return n;
}

// 毫秒写成 m:ss，给进度条两头用。
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
