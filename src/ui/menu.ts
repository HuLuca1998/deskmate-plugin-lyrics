import { el, icon, iconButton, showFatal, texts } from "./dom.ts";
import { mountPlayerView } from "./player-view.ts";
import { Session } from "./session.ts";
import { lyricTools } from "./tools.ts";

// 菜单页：左边封面、歌名、进度、播放控制，右边滚动歌词，当前句逐字填色，背景是封面糊开的颜色。
// 面板窄了（< 560px）只留歌词和一行小抬头。没有时间轴的歌词是一张普通的能滚动的列表。

const s = await Session.start().catch((e: unknown) => {
  showFatal();
  throw e;
});
const t = () => texts(s.ctx.theme()?.locale ?? navigator.language);

const bg = el("div", "bg");
const bgArt = el("img", "bg-art");
bgArt.alt = "";
bgArt.decoding = "async";
bg.append(bgArt);

const art = el("img", "art-img");
art.alt = "";
art.decoding = "async";
const artBox = el("div", "art");
artBox.append(icon("note"), art);

const title = el("b", "title");
const sub = el("span", "sub");
const fill = el("div", "fill");
const bar = el("div", "bar");
bar.append(fill);
const elapsed = el("span");
const total = el("span");
const times = el("div", "times");
times.append(elapsed, total);

const playBtn = iconButton("play", t().play, () => void s.act(() => s.ctx.media.control("toggle")), "btn big");
const controls = el("div", "controls");
controls.append(
  iconButton("prev", t().prev, () => void s.act(() => s.ctx.media.control("previous"))),
  playBtn,
  iconButton("next", t().next, () => void s.act(() => s.ctx.media.control("next"))),
);
const note = el("span", "note");
note.setAttribute("role", "status");
const meta = el("div", "meta");
meta.append(title, sub, note);
const side = el("section", "side");
side.append(artBox, meta, bar, times, controls);

const scroll = el("div", "scroll");
const hint = el("div", "hint");
const lyricsBox = el("section", "lyrics");
lyricsBox.append(scroll, hint);

let view: ReturnType<typeof mountPlayerView> | undefined;
// 右下角的工具胶囊：回到正在唱的、重新找、译文开关、这一首的偏移（和桌面大窗口同一套）
const kit = lyricTools(s, t, () => view);
const { locateBtn } = kit;
const tools = el("div", "tools");
tools.append(locateBtn, kit.refreshBtn, kit.trBtn, el("span", "sep"), ...kit.offset);

const layout = el("main", "layout");
layout.append(side, lyricsBox);
document.body.append(bg, layout, tools);

view = mountPlayerView({
  session: s,
  art,
  bgArt,
  surface: document.body,
  title,
  sub,
  bar,
  fill,
  elapsed,
  total,
  playBtn,
  lyricsBox,
  scroll,
  hint,
  note,
  locateBtn,
  browsingTargets: [lyricsBox],
  onRender: kit.sync,
});
