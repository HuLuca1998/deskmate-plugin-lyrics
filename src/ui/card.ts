import type { LyricLine } from "../model.ts";
import { clock, creditCount, lineIndexAt, secondLine } from "../plugin/timeline.ts";
import { el, icon, iconButton, lineEl, paintLine, texts } from "./dom.ts";
import { css, paletteOf } from "./palette.ts";
import { Session } from "./session.ts";

// 桌面卡片（参考图二）：封面颜色的渐变卡片，上面小封面和歌名，中间两行大字歌词，
// 鼠标移上去才露出播放控制和这首歌的偏移（− / +）。窗口本身透明无框，由 Deskmate 开（ctx.desktop）。

const s = await Session.start();
const t = () => texts(s.ctx.theme()?.locale ?? navigator.language);

const art = el("img", "art");
art.alt = "";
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

const card = el("main", "card");
card.append(head, lines, controls);
document.body.append(card);

let lastArt: string | undefined;
let shown: { lyrics: unknown; index: number } = { lyrics: null, index: -2 };
let nowLine: LyricLine | undefined;
let nowBox: HTMLElement | undefined;

function render(): void {
  const np = s.np;
  document.body.dataset.state = s.state;
  title.textContent = np?.title ?? t().idle;
  artist.textContent = np?.artist ?? "";
  if (np?.artwork !== lastArt) {
    lastArt = np?.artwork;
    art.src = lastArt ?? "";
    void paletteOf(lastArt).then(([a, b]) => {
      card.style.setProperty("--c1", css(a));
      card.style.setProperty("--c2", css(b));
    });
  }
  playBtn.replaceChildren(icon(np?.playing ? "pause" : "play"));
  playBtn.title = np?.playing ? t().pause : t().play;
  playBtn.setAttribute("aria-label", playBtn.title);
  const sec = s.extraMs / 1000;
  offsetText.textContent = `${sec > 0 ? "+" : ""}${sec.toFixed(1)}s`;
  shown = { lyrics: null, index: -2 };
}

// 换句时重画两行；还没到第一句、没歌词时第一行放提示或歌名
function showLine(i: number): void {
  const all = s.lyrics?.synced ? s.lyrics.lines : [];
  // 还在署名行里：当没开始唱，第一行放歌名
  const credits = creditCount(all);
  nowLine = i < credits ? undefined : all[i];
  if (nowLine?.text.trim()) {
    nowBox = lineEl({ ...nowLine, translation: undefined } as LyricLine, "main-line");
    now.replaceChildren(nowBox);
  } else {
    nowBox = undefined;
    const msg = s.state === "ready" ? (s.np?.title ?? "") : t()[s.state === "missing" ? "missing" : s.state];
    now.replaceChildren(el("div", "main-line", msg));
  }
  next.textContent = all.length ? (secondLine(all, Math.max(i, credits - 1), s.settings.second) ?? "") : "";
}

let lastSecond = -1;
function frame(): void {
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
  if (nowLine && nowBox) paintLine(nowBox, nowLine, pos);
  requestAnimationFrame(frame);
}

s.onChange(render);
s.ctx.onTheme(render);
render();
requestAnimationFrame(frame);
