import type { LyricLine } from "../model.ts";
import { clock, creditCount, lineIndexAt, secondLine } from "../plugin/timeline.ts";
import { el, icon, iconButton, LinePainter, lineEl, texts } from "./dom.ts";
import { frameLoop, nextWake } from "./loop.ts";
import { css, paletteOf } from "./palette.ts";
import { Session } from "./session.ts";

// 桌面卡片（参考图二）：封面颜色的渐变卡片，上面小封面和歌名，中间两行大字歌词，
// 鼠标移上去才浮出播放控制和这首歌的偏移（− / +）。窗口本身透明无框，由 Deskmate 开（ctx.desktop）。

const s = await Session.start();
const t = () => texts(s.ctx.theme()?.locale ?? navigator.language);

const art = el("img", "art");
art.alt = "";
art.decoding = "async";
const title = el("b", "title");
const artist = el("span", "artist");
const time = el("span", "time");
const text = el("div", "text");
text.append(title, artist, time);
const head = el("header", "head");
head.append(art, text);

const now = el("div", "now");
const next = el("div", "next");
const lines = el("section", "lines");
lines.append(now, next);

const playBtn = iconButton("play", t().play, () => void s.ctx.media.control("toggle"));
const play = el("div", "pill");
play.append(
  iconButton("prev", t().prev, () => void s.ctx.media.control("previous")),
  playBtn,
  iconButton("next", t().next, () => void s.ctx.media.control("next")),
);
const offsetText = el("span", "offset");
const offset = el("div", "pill");
offset.append(
  el("span", "label", t().offset),
  iconButton("minus", t().earlier, () => void s.nudge(-100)),
  offsetText,
  iconButton("plus", t().later, () => void s.nudge(100)),
);
const controls = el("footer", "controls");
controls.append(play, offset);

const progressFill = el("div", "progress-fill");
const progress = el("div", "progress");
progress.append(progressFill);

const card = el("main", "card");
card.append(head, lines, controls, progress);
document.body.append(card);

let lastArt: string | undefined;
let shown: { lyrics: unknown; index: number } = { lyrics: null, index: -2 };
let painter: LinePainter | undefined;
let barAnim: Animation | undefined;

/** 底边进度条交给 Web Animations 线性推 scaleX，暂停或播完时不空转 rAF */
function syncProgress(): void {
  barAnim?.cancel();
  barAnim = undefined;
  const np = s.np;
  const dur = np?.durationMs ?? 0;
  if (!np || dur <= 0) {
    progressFill.style.transform = "scaleX(0)";
    return;
  }
  const p = Math.min(1, Math.max(0, s.ctx.media.positionAt(np) / dur));
  progressFill.style.transform = `scaleX(${p})`;
  if (!np.playing || np.rate <= 0 || p >= 1) return;
  barAnim = progressFill.animate(
    [{ transform: `scaleX(${p})` }, { transform: "scaleX(1)" }],
    { duration: (dur * (1 - p)) / np.rate, easing: "linear", fill: "forwards" },
  );
}

async function swapArt(src: string | undefined): Promise<void> {
  if (src) {
    const img = new Image();
    img.src = src;
    await img.decode().catch(() => {});
    if (s.np?.artwork !== src) return;
  }
  art.src = src ?? "";
  const [a, b] = await paletteOf(src);
  card.style.setProperty("--c1", css(a));
  card.style.setProperty("--c2", css(b));
}

function render(): void {
  const np = s.np;
  document.body.dataset.state = s.state;
  title.textContent = np?.title ?? t().idle;
  artist.textContent = np?.artist ?? "";
  if (np?.artwork !== lastArt) {
    lastArt = np?.artwork;
    void swapArt(lastArt);
  }
  playBtn.replaceChildren(icon(np?.playing ? "pause" : "play"));
  playBtn.title = np?.playing ? t().pause : t().play;
  playBtn.setAttribute("aria-label", playBtn.title);
  const sec = s.extraMs / 1000;
  offsetText.textContent = `${sec > 0 ? "+" : ""}${sec.toFixed(1)}s`;
  shown = { lyrics: null, index: -2 };
  syncProgress();
  kick();
}

// 换句时重画两行，新的一句淡入、略微上移（只动 opacity 和 transform）
function showLine(i: number): void {
  const all = s.lyrics?.synced ? s.lyrics.lines : [];
  const credits = creditCount(all);
  // 还在署名行里：当没开始唱，第一行放歌名
  const line: LyricLine | undefined = i < credits ? undefined : all[i];
  let box: HTMLElement;
  if (line?.text.trim()) {
    box = lineEl({ startMs: line.startMs, endMs: line.endMs, text: line.text, ...(line.words ? { words: line.words } : {}) }, "main-line");
    painter = new LinePainter(box, line);
  } else {
    painter = undefined;
    const msg = s.state === "ready" ? (s.np?.title ?? "") : t()[s.state === "missing" ? "missing" : s.state];
    // 提示（没找到歌词、没在放）用小一号的字，不和歌词抢（Fable 5.2 第二轮审查第 11 条）
    box = el("div", s.state === "ready" ? "main-line" : "main-line msg", msg);
  }
  now.replaceChildren(box);
  next.textContent = all.length ? (secondLine(all, Math.max(i, credits - 1), s.settings.second) ?? "") : "";
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const enter = [
      { opacity: 0, transform: "translateY(6px)" },
      { opacity: 1, transform: "none" },
    ];
    box.animate(enter, { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    next.animate(enter, { duration: 200, delay: 40, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", fill: "backwards" });
  }
}

let lastSecond = -1;
const kick = frameLoop(() => {
  const np = s.np;
  const raw = np ? s.ctx.media.positionAt(np) : 0;
  const sec = Math.floor(raw / 1000);
  if (sec !== lastSecond) {
    lastSecond = sec;
    time.textContent = np ? `${clock(raw)}${np.durationMs ? ` / ${clock(np.durationMs)}` : ""}` : "";
  }
  const pos = s.position();
  const all = s.lyrics?.synced ? s.lyrics.lines : [];
  const i = lineIndexAt(all, pos);
  if (shown.lyrics !== s.lyrics || shown.index !== i) {
    shown = { lyrics: s.lyrics, index: i };
    showLine(i);
  }
  painter?.paint(pos);
  // 暂停、没在放：画完这一帧就停，等有变化再起；当前句有逐字才逐帧，
  // 没有（逐行歌词、没找到歌词）就只在下一句开始、下一整秒时醒一次
  if (!np?.playing) return false;
  // 播到头了（位置被总长封顶）而播放器还报着在放：不再醒，等它换歌或停（Fable 5.2 最后复查）
  if (np.durationMs && raw >= np.durationMs) return false;
  if (painter && all[i]?.words?.length) return true;
  return nextWake(pos, all[i + 1]?.startMs, np.rate);
}, s.ctx.ui);

s.onChange(render);
s.ctx.onTheme(render);
render();
