import type { LyricLine, Lyrics } from "../model.ts";
import type { NowPlaying } from "./deskmate.ts";
import type { LyricsSettings } from "./settings.ts";
import { creditCount, lineIndexAt, previousLine, secondLine, type SongRef } from "./timeline.ts";

// 两个歌词组件的内容（插件接口 3.0，adr-034 §2.5）：一次交整首带时间的 lines，
// Deskmate 按 positionMs + (现在 − atMs) × rate 自己挑当前句、上下句并逐字填色，插件不再按句推。
// 偏移折进交出去的时间里（startMs 减去偏移），positionMs 是播放器的真实进度。

export const WIDGET_PLAYER = "two-lines";
export const WIDGET_TRANSPARENT = "transparent-lyrics";

// Deskmate 收组件内容的上限（server contract/plugins/info.ts WIDGET_VIEW_MAX_BYTES，按 JSON 字符数算），
// 超了整份不收；这里留几 KB 余量给 transparent / controls 这些字段。
export const VIEW_BUDGET = 60_000;
// 同 Deskmate client/src/widgets/read-view.ts：整首最多几句、一句最长几个字、一句最多几个逐字时间
const MAX_LINES = 400;
const MAX_TEXT = 500;
const MAX_WORDS = 200;

export interface TimedWord {
  text: string;
  startMs: number;
  endMs: number;
}

export interface TimedLine {
  text: string;
  startMs: number;
  words?: TimedWord[];
  // 这句下面那一行（译文，或跳过空行后的下一句）；和「lines 里的下一句」一样时不写
  next?: string;
  // 这句上面那一行（跳过空行、署名行的上一句，第一句没有就是 ""）；和「lines 里的上一句」一样时不写
  prev?: string;
}

export interface LyricsView {
  shape: "lyrics";
  line: { text: string; words?: TimedWord[] };
  prev?: string;
  next?: string;
  lines?: TimedLine[];
  // 这份是哪首歌的：和正在播放对得上时 Deskmate 用正在播放的实时进度（暂停、拖进度不用插件再交），
  // 对不上（刚换歌、新的还没交）先空着；下面的 positionMs / atMs / rate 是没对上时的兜底
  trackKey?: string;
  positionMs: number;
  atMs: number;
  rate: number;
}

const clip = (s: string): string => (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s);
const shift = (ms: number, offsetMs: number): number => Math.max(0, Math.round(ms - offsetMs));

// 一个字的时间整体挪偏移；太多字的句子宿主不收，就只留句级
function shiftWords(line: LyricLine, offsetMs: number): TimedWord[] | undefined {
  if (!line.words?.length || line.words.length > MAX_WORDS) return undefined;
  return line.words.map((w) => {
    const startMs = shift(w.startMs, offsetMs);
    return { text: clip(w.text), startMs, endMs: Math.max(startMs, shift(w.endMs, offsetMs)) };
  });
}

/**
 * 整首歌词 → 交给宿主的 lines。和 2.x 按句推时显示的一样：
 * 第一句之前、开头的抬头和署名行（歌名 - 歌手、词：某某）、中间的空行都显示歌名（title）；连着的几句歌名并成一句。
 * song 是正在放的这首，用来认 QQ 的「歌名 - 歌手」抬头行。
 */
export function timedLines(
  lines: readonly LyricLine[],
  title: string,
  offsetMs: number,
  second: LyricsSettings["second"],
  song?: SongRef,
): TimedLine[] {
  const credits = creditCount(lines, song);
  const name = clip(title);
  const out: (TimedLine & { want: string; above: string; filler: boolean })[] = [];
  const add = (i: number, line: LyricLine | undefined): void => {
    const text = i >= credits ? (line?.text ?? "") : "";
    const real = text.trim() !== "";
    const last = out.at(-1);
    if (!real && last?.filler) return;
    const startMs = Math.max(last?.startMs ?? 0, line ? shift(line.startMs, offsetMs) : 0);
    // 同一时刻开头的上一句是补的歌名：用不着它
    if (last?.filler && last.startMs === startMs) {
      out.pop();
    }
    const words = real && line ? shiftWords(line, offsetMs) : undefined;
    out.push({
      text: real ? clip(text) : name,
      startMs,
      ...(words ? { words } : {}),
      want: secondLine(lines, Math.max(i, credits - 1), second) ?? "",
      above: (i > credits && previousLine(lines, i, credits)) || "",
      filler: !real,
    });
  };
  add(-1, undefined);
  lines.forEach((line, i) => add(i, line));
  // 宿主默认把 lines 里的上一句、下一句当上下两行；要的不一样（译文、跳过空行和歌名）才写 prev / next
  return out.map(({ want, above, filler: _, ...line }, j) => ({
    ...line,
    ...(above === (out[j - 1]?.text ?? "") ? {} : { prev: clip(above) }),
    ...(want === (out[j + 1]?.text ?? "") ? {} : { next: clip(want) }),
  }));
}

// 现在唱到第几句（宿主同一种挑法：起点不晚于 posMs 的最后一句）
function indexAt(lines: readonly TimedLine[], posMs: number): number {
  let found = 0;
  for (let j = 0; j < lines.length; j++) {
    if ((lines[j]?.startMs ?? 0) <= posMs) found = j;
    else break;
  }
  return found;
}

const size = (v: unknown): number => JSON.stringify(v).length;

// 超过宿主上限时的降级，一步比一步省：
// ① 整首都带逐字；② 当前句之前的不带逐字（往后放用不着，往回拖进度宿主会再跑一次命令）；
// ③ 都只留句级；④ 从上一句起往后截到放得下。每一步都不超过 400 句（从上一句起截）。
export function fitLines(
  base: Record<string, unknown>,
  lines: readonly TimedLine[],
  current: number,
  budget = VIEW_BUDGET,
): TimedLine[] {
  const from = Math.max(0, Math.min(current - 1, lines.length - MAX_LINES));
  const capped = lines.length > MAX_LINES ? lines.slice(from, from + MAX_LINES) : [...lines];
  const cur = current - (lines.length > MAX_LINES ? from : 0);
  const fits = (list: readonly TimedLine[]) => size({ ...base, lines: list }) <= budget;
  if (fits(capped)) return capped;
  const bare = ({ words: _, ...line }: TimedLine): TimedLine => line;
  const ahead = capped.map((line, j) => (j < cur ? bare(line) : line));
  if (fits(ahead)) return ahead;
  const plain = capped.map(bare);
  if (fits(plain)) return plain;
  const start = Math.max(0, cur - 1);
  let used = size({ ...base, lines: [] });
  const kept: TimedLine[] = [];
  for (const line of plain.slice(start)) {
    const n = size(line) + (kept.length ? 1 : 0);
    if (used + n > budget) break;
    used += n;
    kept.push(line);
  }
  return kept;
}

function positionAt(np: NowPlaying, now: number): number {
  const p = np.positionMs + Math.max(0, now - np.atMs) * np.rate;
  return Math.max(0, Math.round(np.durationMs !== undefined ? Math.min(p, np.durationMs) : p));
}

/**
 * 正在放的这首交给「音乐与歌词」的样子；透明歌词在它上面加 transparent（暂停时另交空的，见 main.ts）。
 * lyrics 是 null（没查到、还在查、纯文本）时只交歌名一句，和 2.x 一样。
 */
export function lyricsView(
  np: NowPlaying,
  lyrics: Lyrics | null,
  settings: LyricsSettings,
  extraMs: number,
  now: number,
): LyricsView {
  const offsetMs = settings.offsetMs + extraMs;
  const title = np.artist ? `${np.title} — ${np.artist}` : np.title;
  const positionMs = positionAt(np, now);
  const clock = {
    // 太长的宿主不收（会连整份一起丢），就不带，退回用下面的进度
    ...(np.trackKey.length <= MAX_TEXT ? { trackKey: np.trackKey } : {}),
    positionMs,
    atMs: now,
    rate: np.playing ? Math.max(0, np.rate) : 0,
  };
  const source = lyrics?.synced ? lyrics.lines : [];
  if (!source.length) return { shape: "lyrics", line: { text: clip(title) }, ...clock };
  const timed = timedLines(source, title, offsetMs, settings.second, np);
  const current = indexAt(timed, positionMs);
  const at = timed[current];
  // 署名行之前的上一句、第二行：照 2.x 的算法（宿主有 lines 时自己挑，这几项只是给第一眼）
  const index = lineIndexAt(source, positionMs + offsetMs);
  const credits = creditCount(source, np);
  const prev = index > credits ? previousLine(source, index, credits) : undefined;
  const base = {
    shape: "lyrics" as const,
    line: { text: at?.text ?? clip(title), ...(at?.words ? { words: at.words } : {}) },
    ...(prev ? { prev: clip(prev) } : {}),
    next: clip(secondLine(source, Math.max(index, credits - 1), settings.second) ?? ""),
    ...clock,
  };
  return { ...base, lines: fitLines(base, timed, current) };
}
