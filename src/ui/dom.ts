import type { LyricLine } from "../model.ts";
import { wordProgress } from "../plugin/timeline.ts";

// 页面上的小零件：一句歌词的 DOM 和逐字填色、几个图标、中英两份文字。

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// 换图：没有图时把 src 属性拿掉（赋空串的话有的内核会去请求页面自己）
export function setImage(img: HTMLImageElement, src: string | undefined): void {
  if (src) img.src = src;
  else img.removeAttribute("src");
}

// 一句歌词：有逐字时间的每个字一个 span，填色靠 --p（0～1）；没有的整句一个 span。
// 字是外人的歌词，一律当纯文本放进去（textContent），不拼 HTML。
export function lineEl(line: LyricLine, cls: string): HTMLElement {
  const box = el("div", cls);
  const main = el("div", "main");
  if (line.words?.length) {
    for (const w of line.words) main.append(el("span", "w", w.text));
  } else {
    main.append(el("span", "w", line.text));
  }
  box.append(main);
  if (line.translation) box.append(el("div", "tr", line.translation));
  return box;
}

// 给一句填色（Fable 5.2 审查第 12 条：原来每帧查一遍 DOM、给整句每个字都设一遍）：
// 字的 span 建好就缓存；唱过的字设成 1 只做一次，每帧只改正在唱的那一个字。往回拖了进度就整句重来。
export class LinePainter {
  private readonly spans: HTMLElement[];
  private readonly line: LyricLine;
  // 已经设成唱完的最后一个字
  private done = -1;

  constructor(box: HTMLElement, line: LyricLine) {
    this.spans = [...box.querySelectorAll<HTMLElement>(".main .w")];
    this.line = line;
  }

  paint(posMs: number): void {
    const words = this.line.words;
    if (!words?.length) {
      this.spans[0]?.style.setProperty("--p", posMs >= this.line.startMs ? "1" : "0");
      return;
    }
    if (this.done >= 0 && posMs < (words[this.done]?.endMs ?? 0)) this.reset();
    while (this.done + 1 < words.length && posMs >= (words[this.done + 1]?.endMs ?? Infinity)) {
      this.done++;
      this.spans[this.done]?.style.setProperty("--p", "1");
    }
    const current = words[this.done + 1];
    if (current) this.spans[this.done + 1]?.style.setProperty("--p", wordProgress(current, posMs).toFixed(3));
  }

  reset(): void {
    for (const s of this.spans) s.style.removeProperty("--p");
    this.done = -1;
  }
}

const PATHS: Record<string, string> = {
  play: "M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z",
  pause: "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z",
  next: "M5 6.2v11.6a.8.8 0 0 0 1.25.66L14 13.2V17h2.5V7H14v3.8L6.25 5.54A.8.8 0 0 0 5 6.2ZM17.5 7H20v10h-2.5z",
  prev: "M19 6.2v11.6a.8.8 0 0 1-1.25.66L10 13.2V17H7.5V7H10v3.8l7.75-5.26A.8.8 0 0 1 19 6.2ZM4 7h2.5v10H4z",
  refresh: "M20 11a8 8 0 1 0-2.34 5.66M20 4v7h-7",
  minus: "M6 12h12",
  note: "M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm11-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  plus: "M6 12h12M12 6v12",
  locate: "M12 2v3M12 19v3M2 12h3M19 12h3M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Zm0 3a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z",
  translate: "M4 6h9M8.5 4v2M6 6c0 4 2.5 7 6 8.5M11 6c-.5 3.5-3 6.5-6.5 8M14 19l3.5-9 3.5 9M15.2 16h4.6",
};
const FILLED = new Set(["play", "pause", "next", "prev"]);

export function icon(name: keyof typeof PATHS | string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", PATHS[name] ?? "");
  if (FILLED.has(name)) p.setAttribute("fill", "currentColor");
  else {
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "2");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
  }
  svg.append(p);
  return svg;
}

// 图标按钮：用途写进悬停提示和无障碍标签（Deskmate 的规矩，插件也照着做）
export function iconButton(name: string, label: string, onClick: () => void, cls = "btn"): HTMLButtonElement {
  const b = el("button", cls);
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.append(icon(name));
  b.addEventListener("click", onClick);
  return b;
}

const TEXT = {
  zh: {
    idle: "现在没有在放歌",
    loading: "正在找歌词……",
    missing: "没找到这首的歌词",
    error: "歌词没查成（网络不通或歌词源没回应），过一会儿会自动再试，也可以点「重新找歌词」",
    // 桌面小卡片上没有「重新找歌词」这个按钮，不提它
    errorCard: "歌词没查成，过一会儿会自动再试",
    unavailable: "读不到正在播放：这台电脑要先装 media-control",
    refreshing: "正在重新找歌词……",
    kept: "没找到别的，接着用原来这份",
    keptError: "这次没查成，接着用原来这份",
    control: "播放器没响应这个操作",
    doubt: "歌词可能不是这个版本",
    // 后面接配到的那一条（matchedLabel）
    doubtDetail: "时长或版本和正在放的对不上，句子可能对不齐。配到的是：",
    plainOnly: "这首只有不带时间的歌词，在歌词页里看",
    fatal: "歌词页面没连上 Deskmate，关掉重开试试",
    prev: "上一首",
    next: "下一首",
    play: "播放",
    pause: "暂停",
    refresh: "重新找歌词",
    earlier: "歌词提前 0.1 秒",
    later: "歌词推后 0.1 秒",
    offset: "歌词",
    locate: "回到当前实时歌词",
    toggleTr: "显示或隐藏译文",
    seekLine: "点这句跳转播放",
    seekBar: "播放进度（左右键前后 5 秒）",
    lyricsList: "歌词：上下键选一句，回车从那一句播放，Esc 回到正在唱的",
    lyricsPlain: "歌词（这首没有时间轴）",
  },
  en: {
    idle: "Nothing is playing",
    loading: "Looking for lyrics…",
    missing: "No lyrics found for this song",
    error: "Couldn't reach the lyrics services. Retrying shortly, or use \"Find lyrics again\"",
    errorCard: "Couldn't reach the lyrics services. Retrying shortly",
    unavailable: "Can't read what's playing: install media-control first",
    refreshing: "Looking for lyrics again…",
    kept: "Nothing else found, keeping these lyrics",
    keptError: "Couldn't reach the lyrics services, keeping these lyrics",
    control: "The player didn't respond",
    doubt: "These lyrics may be for another version",
    doubtDetail: "Length or version doesn't match what's playing, so lines may be off. Matched: ",
    plainOnly: "Only untimed lyrics for this song. Open the Lyrics page to read them",
    fatal: "Couldn't connect to Deskmate. Close this page and open it again",
    prev: "Previous",
    next: "Next",
    play: "Play",
    pause: "Pause",
    refresh: "Find lyrics again",
    earlier: "Show lyrics 0.1 s earlier",
    later: "Show lyrics 0.1 s later",
    offset: "Lyrics",
    locate: "Jump back to live lyric",
    toggleTr: "Toggle translation",
    seekLine: "Click to jump here",
    seekBar: "Playback position (arrow keys move 5 seconds)",
    lyricsList: "Lyrics: up and down arrows pick a line, Enter plays from it, Esc returns to the current line",
    lyricsPlain: "Lyrics (no timing for this song)",
  },
};

export function texts(locale: string | undefined): (typeof TEXT)["zh"] {
  return locale && !locale.startsWith("zh") ? TEXT.en : TEXT.zh;
}

// 页面起不来（没连上 Deskmate）：别留一张白页，说一句。调用方照样把错抛出去，后面的脚本不再跑。
export function showFatal(): void {
  document.body.replaceChildren(el("div", "fatal", texts(navigator.language).fatal));
}

// 把那句小字写上去：key 是 session.ts noteKey 挑出来的；「可能不是这个版本」带一条悬停说明（配到的是哪一条）
export function setNote(note: HTMLElement, t: (typeof TEXT)["zh"], key: keyof (typeof TEXT)["zh"] | undefined, matched: string): void {
  note.textContent = key ? t[key] : "";
  if (key === "doubt" && matched) note.title = t.doubtDetail + matched;
  else note.removeAttribute("title");
}
