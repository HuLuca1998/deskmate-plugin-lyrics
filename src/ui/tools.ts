import { el, iconButton, type texts } from "./dom.ts";
import type { PlayerViewHandle } from "./player-view.ts";
import type { Session } from "./session.ts";

// 菜单页和桌面大窗口右下角那几个工具，两处用同一套：回到正在唱的那句、重新找歌词、译文开关、这一首的偏移 − / +。
// 以前只有大窗口三样全有，菜单页（最常用的那张）没有偏移和译文开关。

export interface LyricTools {
  locateBtn: HTMLButtonElement;
  refreshBtn: HTMLButtonElement;
  trBtn: HTMLButtonElement;
  // − 数字 +，排在一起
  offset: HTMLElement[];
  // 偏移的数字、「重新找」的忙碌态跟着 Session 走：页面每次重画时调
  sync(): void;
}

// 偏移写成「+0.3s」这样
export function offsetLabel(ms: number): string {
  const sec = ms / 1000;
  return `${sec > 0 ? "+" : ""}${sec.toFixed(1)}s`;
}

export function lyricTools(s: Session, t: () => ReturnType<typeof texts>, view: () => PlayerViewHandle | undefined): LyricTools {
  const locateBtn = iconButton("locate", t().locate, () => view()?.snapToLive(false));
  const refreshBtn = iconButton("refresh", t().refresh, () => void s.refresh());
  const trBtn = iconButton("translate", t().toggleTr, () => {
    const hidden = document.body.dataset.hideTr === "1";
    if (hidden) delete document.body.dataset.hideTr;
    else document.body.dataset.hideTr = "1";
    // 开着还是关着写在 aria-pressed 上（样式也认它）
    trBtn.setAttribute("aria-pressed", String(hidden));
    view()?.recenter();
  });
  trBtn.setAttribute("aria-pressed", "true");
  const offsetText = el("span", "offset");
  // 屏幕阅读器在数字变的时候念一下
  offsetText.setAttribute("role", "status");
  const offset = [
    iconButton("minus", t().later, () => void s.nudge(-100)),
    offsetText,
    iconButton("plus", t().earlier, () => void s.nudge(100)),
  ];
  return {
    locateBtn,
    refreshBtn,
    trBtn,
    offset,
    sync() {
      offsetText.textContent = offsetLabel(s.extraMs);
      // 正在找的时候再点不会重复发（Session.refresh），按钮也显出忙的样子
      refreshBtn.setAttribute("aria-busy", String(s.busy));
    },
  };
}
