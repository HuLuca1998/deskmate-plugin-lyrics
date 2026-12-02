import { clock, creditCount, lineIndexAt } from "../plugin/timeline.js";
import { el, icon, iconButton, LinePainter, lineEl, texts } from "./dom.js";
import { frameLoop, nextWake } from "./loop.js";
import { css, FALLBACK, paletteOf } from "./palette.js";
import { Session } from "./session.js";
// 菜单页（参考图一）：左边封面、歌名、进度、播放控制，右边滚动歌词，当前句逐字填色，背景是封面糊开的颜色。
// 面板窄了（< 560px）只留歌词和一行小抬头。没有时间轴的歌词是一张普通的能滚动的列表。
const s = await Session.start();
const t = () => texts(s.ctx.theme()?.locale ?? navigator.language);
const bg = el("div", "bg");
const bgArt = el("img", "bg-art");
bgArt.alt = "";
bgArt.decoding = "async";
bg.append(bgArt);
// 封面：外面一层带音符的占位，没封面时露出来，不空一块（Fable 5.2 最后复查）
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
const playBtn = iconButton("play", t().play, () => void s.ctx.media.control("toggle"), "btn big");
const controls = el("div", "controls");
controls.append(iconButton("prev", t().prev, () => void s.ctx.media.control("previous")), playBtn, iconButton("next", t().next, () => void s.ctx.media.control("next")));
const meta = el("div", "meta");
meta.append(title, sub);
const side = el("section", "side");
side.append(artBox, meta, bar, times, controls);
const scroll = el("div", "scroll");
const hint = el("div", "hint");
const lyricsBox = el("section", "lyrics");
lyricsBox.append(scroll, hint);
const locateBtn = iconButton("locate", t().locate, () => snapToLive(false));
const tools = el("div", "tools");
tools.append(locateBtn, iconButton("refresh", t().refresh, () => void s.track(true)), iconButton("desktop", t().desktop, () => void s.ctx.desktop.open("card")));
const layout = el("main", "layout");
layout.append(side, lyricsBox);
document.body.append(bg, layout, tools);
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
// 刚换了歌词（或刚打开、改了大小）时直接跳到位：不然会从第一句一路滑过去
let jump = true;
// 滚轮翻看：翻过的距离与独立定时器（暂停态也能保证 3.5 秒自动归位）
let browseY = 0;
let baseY = 0;
let snapTimer;
const BROWSE_MS = 3_500;
function setBrowsing(on) {
    if (on)
        lyricsBox.dataset.browsing = "1";
    else
        delete lyricsBox.dataset.browsing;
    locateBtn.classList.toggle("locate-active", on);
}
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
// 换封面：先在后台解码好再换上，换的时候淡一下，免得闪（Fable 5.2 审查第 13 条）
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
    // 等淡出真的播完再换图（时长跟着 Deskmate 的动效档走，不写死）；兜底 260ms，减少动态效果时没有过渡也不会卡住
    await new Promise((r) => {
        const done = () => {
            clearTimeout(timer);
            art.removeEventListener("transitionend", done);
            r();
        };
        const timer = setTimeout(done, 260);
        art.addEventListener("transitionend", done);
    });
    art.src = src ?? "";
    bgArt.src = src ?? "";
    document.body.classList.toggle("has-art", Boolean(src));
    art.classList.remove("swap");
    bgArt.classList.remove("swap");
    const [a, b] = src ? await paletteOf(src) : FALLBACK;
    document.body.style.setProperty("--c1", css(a));
    document.body.style.setProperty("--c2", css(b));
}
// 进度条：交给 Web Animations 线性推到头，主线程不用每帧去管（Fable 5.2 第二轮审查第 3 条）；
// 暂停、拖进度、换歌时重建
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
    title.textContent = np?.title ?? "";
    sub.textContent = np ? [np.artist, np.album].filter(Boolean).join(" — ") : "";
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
}
// 把当前句挪到垂直正中（50% 高处），只动 transform；前奏期先对准第一句真歌词
function center(i) {
    const lines = s.lyrics?.lines ?? [];
    const credits = synced ? creditCount(lines) : 0;
    const focus = i < credits ? (credits < lineEls.length ? credits : 0) : i;
    const target = lineEls[focus] ?? lineEls[0];
    if (!target || !synced)
        return;
    baseY = Math.max(0, target.offsetTop + target.offsetHeight / 2 - lyricsBox.clientHeight * 0.5);
    place(baseY + browseY, jump);
    jump = false;
}
// 换句：只给前后几句换远近的样子，不扫整首（Fable 5.2 审查第 12 条）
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
// 滚轮翻看：清晰展示全部歌词，点定位钮立即归位，停手 3.5 秒独立定时器保底归位；纯文本不拦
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
});
s.onChange(render);
s.ctx.onTheme(render);
window.addEventListener("resize", () => {
    jump = true;
    center(current);
});
render();
