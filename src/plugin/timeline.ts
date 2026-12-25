import { isRelaxedCreditLine, isSungLabelLine } from "../match.ts";
import type { LyricLine } from "../model.ts";
import { normLoose } from "../names.ts";

// 按播放位置找歌词：命令交「歌词」组件、菜单页和桌面卡片的滚动与逐字填色都用这一份，不各写各的。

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

// 一个字填到哪：0～1。还没唱到是 0，唱完是 1。
export function wordProgress(word: { startMs: number; endMs: number }, posMs: number): number {
  if (posMs <= word.startMs) return 0;
  if (posMs >= word.endMs) return 1;
  return (posMs - word.startMs) / (word.endMs - word.startMs);
}

// 这一句的逐字还有没唱完的：有才值得逐帧画。唱过最后一个字以后（间奏、尾奏时「当前句」一直是上一句）
// 每帧进去什么也不改，不该再占着屏幕刷新率空转。
export function wordsPending(line: Pick<LyricLine, "words"> | undefined, posMs: number): boolean {
  const last = line?.words?.at(-1);
  return last !== undefined && posMs < last.endMs;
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
// 认法两条，认上一条就算：
// - 数据层的 isRelaxedCreditLine（中文职务、「written by」这类英文写法、OP / SP、双语职务名）；
// - 冒号前是一个不太长、不带空格的名头，冒号后有内容（「Vocal：某某」「Mix：某某」这类表里没有的）。
// 对唱标签（男：/ 女：/ 合：）和歌词里的对话（我说：/ 妈妈问：）不算——以前头两句是这种句式的歌会被当成署名、变小变灰。
// 只在第一句真歌词之前认，免得误伤歌词里的冒号。
const LABELED = /^[^\s：:]{1,10}\s*[：:]\s*\S/;

function isCredit(text: string): boolean {
  if (isRelaxedCreditLine(text)) return true;
  return LABELED.test(text) && !isSungLabelLine(text);
}

// QQ 的歌词第 0 行固定是「歌名 - 歌手」的抬头，没有冒号：不认它的话后面的「词：/ 曲：」全被它挡住、当成歌词大字显示。
// 「X - Y」也可能就是一句歌词，所以要有旁证才算：后面紧跟着署名行，或者它正好是这首歌的歌名加歌手（song 由调用方给）。
const HEADING = /^\S.*\s-\s.*\S$/;

export interface SongRef {
  title: string;
  artist: string;
}

function isHeading(text: string, next: string | undefined, song: SongRef | undefined): boolean {
  if (!HEADING.test(text)) return false;
  if (next !== undefined && isCredit(next)) return true;
  if (!song) return false;
  const cut = text.lastIndexOf(" - ");
  const title = normLoose(song.title);
  const artist = normLoose(song.artist);
  const tail = normLoose(text.slice(cut + 3));
  if (!title || !artist || !tail || normLoose(text.slice(0, cut)) !== title) return false;
  // 歌手那半边两边写法常不一样（「A/B」对「A」）：一边包含另一边就算
  return tail.includes(artist) || artist.includes(tail);
}

// 开头有几行不是歌词（抬头、署名、夹在中间的空行）。song 是正在放的这首，用来认 QQ 的抬头行。
export function creditCount(lines: readonly LyricLine[], song?: SongRef): number {
  let n = 0;
  let first = true;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!.text.trim();
    if (text === "") {
      n++;
      continue;
    }
    if (first) {
      first = false;
      let next: string | undefined;
      for (let j = i + 1; j < lines.length && next === undefined; j++) next = lines[j]!.text.trim() || undefined;
      if (isHeading(text, next, song)) {
        n++;
        continue;
      }
    }
    if (!isCredit(text)) break;
    n++;
  }
  return n;
}

// 毫秒写成 m:ss，给进度条两头用。
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ---- 键盘 ----

// 进度条上按一下键跳多远（毫秒）：左右键 5 秒，翻页键 30 秒
const SEEK_STEP_MS = 5000;
const SEEK_PAGE_MS = 30_000;

// 进度条（role=slider）上的键：左右 / 上下键挪 5 秒，PageUp / PageDown 挪 30 秒，Home 回到开头。
// 回要跳到的位置（夹在 0 和总长之间）；不认的键、不知道总长时回 undefined（不拦这个键）。
// End 不认：跳到结尾等于切歌，不该是进度条上手一滑就发生的事。
export function seekByKey(key: string, positionMs: number, durationMs: number | undefined): number | undefined {
  if (!durationMs || durationMs <= 0 || !Number.isFinite(positionMs)) return undefined;
  const moves: Record<string, number> = {
    ArrowRight: SEEK_STEP_MS, ArrowUp: SEEK_STEP_MS, ArrowLeft: -SEEK_STEP_MS, ArrowDown: -SEEK_STEP_MS,
    PageUp: SEEK_PAGE_MS, PageDown: -SEEK_PAGE_MS,
  };
  if (key === "Home") return 0;
  const delta = moves[key];
  if (delta === undefined) return undefined;
  return Math.max(0, Math.min(durationMs, positionMs + delta));
}

// 歌词列表里按上下键、Home、End 走到第几句：署名行（前 credits 行）不停，头尾不绕回去。
// 不认的键、没有可停的句子时回 undefined。
export function lineByKey(key: string, index: number, credits: number, count: number): number | undefined {
  const first = Math.min(credits, count);
  const last = count - 1;
  if (last < first) return undefined;
  const at = Math.max(first, Math.min(last, index));
  switch (key) {
    case "ArrowDown": return Math.min(last, at + 1);
    case "ArrowUp": return Math.max(first, at - 1);
    case "Home": return first;
    case "End": return last;
    default: return undefined;
  }
}
