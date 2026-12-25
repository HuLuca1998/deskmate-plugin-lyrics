import { el, icon, iconButton, showFatal, texts } from "./dom.ts";
import { mountPlayerView } from "./player-view.ts";
import { Session } from "./session.ts";

// 桌面歌词大窗口专属 UI 套件（ui/stage.html）：
// 左紧凑封面播控 + 右景深逐字歌词与细滚轨 + 底右悬浮玻璃胶囊套件
// （定位当前实时歌词、逐首偏移微调、刷新、译文开关）。

const s = await Session.start().catch((e: unknown) => {
  showFatal();
  throw e;
});
const t = () => texts(s.ctx.theme()?.locale ?? navigator.language);

const bgArt = el("img", "bg-art");
bgArt.alt = "";
bgArt.decoding = "async";
const bgScrim = el("div", "bg-scrim");

const art = el("img", "art-img");
art.alt = "";
art.decoding = "async";
const artBox = el("div", "art");
artBox.append(icon("note"), art);

const title = el("b", "title");
const sub = el("span", "sub");
const note = el("span", "note");
note.setAttribute("role", "status");
const meta = el("div", "meta");
meta.append(title, sub, note);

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

const side = el("section", "side");
side.append(artBox, meta, bar, times, controls);

const scroll = el("div", "scroll");
const hint = el("div", "hint");
const lyricsBox = el("section", "lyrics");
lyricsBox.append(scroll, hint);

const railThumb = el("div", "rail-thumb");
const rail = el("div", "rail");
rail.append(railThumb);

const lyricsWrap = el("div", "lyrics-wrap");
lyricsWrap.append(lyricsBox, rail);

const layout = el("main", "layout");
layout.append(side, lyricsWrap);

let view: ReturnType<typeof mountPlayerView> | undefined;
const locateBtn = iconButton("locate", t().locate, () => view?.snapToLive(false));
const trBtn = iconButton("translate", t().toggleTr, () => {
  const hidden = document.body.dataset.hideTr === "1";
  if (hidden) delete document.body.dataset.hideTr;
  else document.body.dataset.hideTr = "1";
  // 开着还是关着写在 aria-pressed 上（样式也认它）
  trBtn.setAttribute("aria-pressed", String(hidden));
  view?.recenter();
});
trBtn.setAttribute("aria-pressed", "true");
const offsetText = el("span", "offset");

const pillNav = el("div", "pill");
pillNav.append(locateBtn, iconButton("refresh", t().refresh, () => void s.refresh()), trBtn);

const pillOffset = el("div", "pill");
pillOffset.append(
  iconButton("minus", t().later, () => void s.nudge(-100)),
  offsetText,
  iconButton("plus", t().earlier, () => void s.nudge(100)),
);

const dock = el("footer", "dock");
dock.append(pillOffset, pillNav);

const stage = el("div", "stage");
stage.append(bgArt, bgScrim, layout, dock);
document.body.append(stage);

function updateRail(y: number): void {
  const max = Math.max(1, scroll.scrollHeight - lyricsBox.clientHeight);
  const ratio = Math.min(1, Math.max(0, y / max));
  const travel = Math.max(0, rail.clientHeight - railThumb.clientHeight);
  railThumb.style.transform = `translateY(${(ratio * travel).toFixed(1)}px)`;
}

view = mountPlayerView({
  session: s,
  art,
  bgArt,
  surface: stage,
  title,
  sub,
  emptyTitle: () => t().idle,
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
  browsingTargets: [document.body, lyricsBox, lyricsWrap],
  onPlace: updateRail,
  onLyricsChange: (synced) => {
    rail.style.display = synced ? "" : "none";
  },
  onRender: () => {
    const sec = s.extraMs / 1000;
    offsetText.textContent = `${sec > 0 ? "+" : ""}${sec.toFixed(1)}s`;
  },
});
