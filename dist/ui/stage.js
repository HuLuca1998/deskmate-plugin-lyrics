import { clock, creditCount, lineIndexAt } from "../plugin/timeline.js";
import { el, icon, iconButton, LinePainter, lineEl, texts } from "./dom.js";
import { frameLoop, nextWake } from "./loop.js";
import { css, FALLBACK, paletteOf } from "./palette.js";
import { Session } from "./session.js";
// 桌面歌词大窗口专属 UI 套件（ui/stage.html）：
// 独立于菜单页设计，对照 Lyrimuse 桌面大窗口：左紧凑封面播控 + 右景深逐字歌词与细滚轨 + 底右悬浮玻璃胶囊套件
// （定位当前实时歌词、逐首偏移微调、刷新、译文开关）；滚轮浏览后自动清晰所有行、支持点任意句跳转，
// 点「回到当前句」立即平滑回中，停手 3.5 秒也会用独立定时器保证自动归位。
const s = await Session.start();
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
const meta = el("div", "meta");
meta.append(title, sub);
const fill = el("div", "fill");
const bar = el("div", "bar");
bar.append(fill);
const elapsed = el("span");
const total = el("span");
const times = el("div", "times");
times.append(elapsed, total);
const playBtn = iconButton("play", t().play, () => void s.ctx.media.control("toggle"), "btn big");
const controls = el("div", "controls");
controls.append(iconButton("prev", t().prev, () => void s.ctx.media.control("previous")), playBtn, iconButton("next", t().next, () => void s.ctx.media.control("next")));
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
// 桌面专属悬浮胶囊套件：定位当前句、刷新、歌词偏移微调、译文开关
const locateBtn = iconButton("locate", t().locate, () => snapToLive(false));
const trBtn = iconButton("translate", t().toggleTr, () => {
    const hidden = document.body.dataset.hideTr === "1";
    if (hidden)
        delete document.body.dataset.hideTr;
    else
        document.body.dataset.hideTr = "1";
    trBtn.classList.toggle("tr-off", !hidden);
    jump = true;
    center(current);
});
const offsetText = el("span", "offset");
const pillNav = el("div", "pill");
pillNav.append(locateBtn, iconButton("refresh", t().refresh, () => void s.track(true)), trBtn);
const pillOffset = el("div", "pill");
pillOffset.append(iconButton("minus", t().earlier, () => void s.nudge(-100)), offsetText, iconButton("plus", t().later, () => void s.nudge(100)));
const dock = el("footer", "dock");
dock.append(pillOffset, pillNav);
const stage = el("div", "stage");
stage.append(bgArt, bgScrim, layout, dock);
document.body.append(stage);
// 点进度条跳过去
bar.addEventListener("click", (e) => {
    const d = s.np?.durationMs;
    if (!d)
        return;
    const r = bar.getBoundingClientRect();
    void s.ctx.media.seek(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d);
});
let shownLyrics = null;
let lineEls = [];
let painter;
let current = -2;
let lastArt;
let synced = false;
let jump = true;
let browseY = 0;
let baseY = 0;
let snapTimer;
const BROWSE_MS = 3_500;
function setBrowsing(on) {
    if (on) {
        document.body.dataset.browsing = "1";
        lyricsBox.dataset.browsing = "1";
        lyricsWrap.dataset.browsing = "1";
    }
    else {
        delete document.body.dataset.browsing;
        delete lyricsBox.dataset.browsing;
        delete lyricsWrap.dataset.browsing;
    }
    locateBtn.classList.toggle("locate-active", on);
}
function updateRail(y) {
    const max = Math.max(1, scroll.scrollHeight - lyricsBox.clientHeight);
    const ratio = Math.min(1, Math.max(0, y / max));
    const travel = Math.max(0, rail.clientHeight - railThumb.clientHeight);
    railThumb.style.transform = `translateY(${(ratio * travel).toFixed(1)}px)`;
}
function place(y, instant) {
    if (instant) {
        scroll.style.transition = "none";
        scroll.style.transform = `translateY(${-y}px)`;
        void scroll.offsetHeight;
        scroll.style.transition = "";
    }
    else {
        scroll.style.transform = `translateY(${-y}px)`;
    }
    updateRail(y);
}
function center(i) {
    const lines = s.lyrics?.lines ?? [];
    const credits = synced ? creditCount(lines) : 0;
    // 前奏还没唱到第一句真歌词时，先对准第一句真歌词，避免停在模糊署名行
    const focus = i < credits ? (credits < lineEls.length ? credits : 0) : i;
    const target = lineEls[focus] ?? lineEls[0];
    if (!target || !synced)
        return;
    baseY = Math.max(0, target.offsetTop + target.offsetHeight / 2 - lyricsBox.clientHeight * 0.5);
    place(baseY + browseY, jump);
    jump = false;
}
/** 立即平滑回到当前实时歌词行（点击定位按钮、切歌、点选歌词跳转或 3.5 秒自动归位都会走这里） */
function snapToLive(instant) {
    clearTimeout(snapTimer);
    snapTimer = undefined;
    browseY = 0;
    setBrowsing(false);
    jump = instant;
    if (synced && s.lyrics) {
        const i = lineIndexAt(s.lyrics.lines, s.position());
        center(i >= 0 ? i : 0);
    }
    kick();
}
function mark(from, to) {
    const lo = Math.max(0, Math.min(from, to) - 5);
    const hi = Math.min(lineEls.length - 1, Math.max(from, to) + 5);
    for (let k = lo; k <= hi; k++) {
        const e = lineEls[k];
        if (!e)
            continue;
        const d = Math.abs(k - to);
        e.classList.toggle("now", k === to);
        e.classList.toggle("past", k < to);
        e.classList.toggle("soon", k === to + 1);
        e.classList.toggle("near", k === to - 1);
        e.classList.toggle("far", d >= 2 && d < 4);
    }
}
// 滚轮自由浏览：清晰展示全部歌词，用独立定时器保证停手 3.5 秒后即使在暂停态也会归位，点定位钮立刻归位
lyricsBox.addEventListener("wheel", (e) => {
    if (!synced)
        return;
    e.preventDefault();
    const max = Math.max(0, scroll.scrollHeight - lyricsBox.clientHeight);
    browseY = Math.max(-baseY, Math.min(max - baseY, browseY + e.deltaY));
    setBrowsing(Math.abs(browseY) > 6);
    place(baseY + browseY, true);
    clearTimeout(snapTimer);
    snapTimer = setTimeout(() => snapToLive(false), BROWSE_MS);
}, { passive: false });
async function swapArt(src) {
    if (src) {
        const img = new Image();
        img.src = src;
        await img.decode().catch(() => { });
        if (s.np?.artwork !== src)
            return;
    }
    art.classList.add("swap");
    bgArt.classList.add("swap");
    await new Promise((r) => {
        const done = () => {
            clearTimeout(timer);
            art.removeEventListener("transitionend", done);
            r();
        };
        const timer = setTimeout(done, 240);
        art.addEventListener("transitionend", done);
    });
    art.src = src ?? "";
    bgArt.src = src ?? "";
    stage.classList.toggle("has-art", Boolean(src));
    art.classList.remove("swap");
    bgArt.classList.remove("swap");
    const [a, b] = src ? await paletteOf(src) : FALLBACK;
    stage.style.setProperty("--c1", css(a));
    stage.style.setProperty("--c2", css(b));
}
let progressKey = "";
function syncProgress() {
    const np = s.np;
    const d = np?.durationMs ?? 0;
    const key = np ? `${np.trackKey}|${np.positionMs}|${np.atMs}|${np.rate}|${d}` : "";
    if (key === progressKey)
        return;
    progressKey = key;
    for (const a of fill.getAnimations())
        a.cancel();
    if (!np || !d) {
        fill.style.transform = "scaleX(0)";
        return;
    }
    const raw = s.ctx.media.positionAt(np);
    const p = Math.min(1, raw / d);
    fill.style.transform = `scaleX(${p})`;
    if (np.rate > 0 && p < 1) {
        fill.animate([{ transform: `scaleX(${p})` }, { transform: "scaleX(1)" }], {
            duration: (d - raw) / np.rate,
            easing: "linear",
            fill: "forwards",
        });
    }
}
function render() {
    const np = s.np;
    syncProgress();
    document.body.dataset.state = s.state;
    title.textContent = np?.title ?? t().idle;
    sub.textContent = np ? [np.artist, np.album].filter(Boolean).join(" — ") : "";
    const sec = s.extraMs / 1000;
    offsetText.textContent = `${sec > 0 ? "+" : ""}${sec.toFixed(1)}s`;
    if (np?.artwork !== lastArt) {
        lastArt = np?.artwork;
        void swapArt(lastArt);
    }
    playBtn.replaceChildren(icon(np?.playing ? "pause" : "play"));
    playBtn.title = np?.playing ? t().pause : t().play;
    playBtn.setAttribute("aria-label", playBtn.title);
    hint.textContent = s.state === "ready" ? "" : t()[s.state === "missing" ? "missing" : s.state];
    if (s.lyrics !== shownLyrics) {
        shownLyrics = s.lyrics;
        current = -2;
        painter = undefined;
        synced = Boolean(s.lyrics?.synced);
        lyricsBox.classList.toggle("plain", !synced);
        rail.style.display = synced ? "" : "none";
        const lines = s.lyrics?.lines ?? [];
        const credits = synced ? creditCount(lines) : 0;
        lineEls = lines.map((line, k) => {
            const credit = k < credits;
            const node = lineEl(line, credit ? "line credit" : "line");
            if (synced && !credit) {
                node.title = t().seekLine;
                node.addEventListener("click", () => {
                    void s.ctx.media.seek(Math.max(0, line.startMs - s.settings.offsetMs - s.extraMs));
                    snapToLive(false);
                });
            }
            return node;
        });
        scroll.replaceChildren(...lineEls);
        scroll.style.transform = "";
        lyricsBox.scrollTop = 0;
        clearTimeout(snapTimer);
        browseY = 0;
        setBrowsing(false);
        jump = true;
    }
    kick();
}
let lastSecond = -1;
const kick = frameLoop(() => {
    const np = s.np;
    if (!np)
        return false;
    const raw = s.ctx.media.positionAt(np);
    const d = np.durationMs ?? 0;
    const sec = Math.floor(raw / 1000);
    if (sec !== lastSecond) {
        lastSecond = sec;
        elapsed.textContent = clock(raw);
        total.textContent = d ? clock(d) : "";
    }
    if (synced && s.lyrics) {
        const pos = s.position();
        const i = lineIndexAt(s.lyrics.lines, pos);
        if (i !== current) {
            painter?.reset();
            const credits = creditCount(s.lyrics.lines);
            const focus = i < credits ? (credits < lineEls.length ? credits : 0) : i;
            mark(current, i < credits ? focus - 1 : i);
            current = i;
            const line = s.lyrics.lines[i];
            const box = lineEls[i];
            painter = line && box && !box.classList.contains("credit") ? new LinePainter(box, line) : undefined;
            center(i);
        }
        painter?.paint(pos);
    }
    if (!np.playing)
        return false;
    if (d && raw >= d)
        return false;
    if (painter && current >= 0 && s.lyrics?.lines[current]?.words?.length)
        return true;
    const lines = synced ? (s.lyrics?.lines ?? []) : [];
    return nextWake(s.position(), lines[current + 1]?.startMs, np.rate);
}, s.ctx.ui);
s.onChange(render);
s.ctx.onTheme(render);
window.addEventListener("resize", () => {
    jump = true;
    center(current);
});
render();
