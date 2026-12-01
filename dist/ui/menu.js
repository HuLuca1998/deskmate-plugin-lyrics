import { clock, creditCount, lineIndexAt } from "../plugin/timeline.js";
import { clearLine, el, icon, iconButton, lineEl, paintLine, texts } from "./dom.js";
import { css, FALLBACK, paletteOf } from "./palette.js";
import { Session } from "./session.js";
// 菜单页（参考图一）：左边封面、歌名、进度、播放控制，右边滚动歌词，当前句逐字填色，背景是封面糊开的颜色。
// 面板窄了（< 560px）只留歌词和一行小抬头。
const s = await Session.start();
const t = () => texts(s.ctx.theme()?.locale ?? navigator.language);
const bg = el("div", "bg");
const bgArt = el("img", "bg-art");
bgArt.alt = "";
bg.append(bgArt);
const art = el("img", "art");
art.alt = "";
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
side.append(art, meta, bar, times, controls);
const scroll = el("div", "scroll");
const hint = el("div", "hint");
const lyricsBox = el("section", "lyrics");
lyricsBox.append(scroll, hint);
const tools = el("div", "tools");
tools.append(iconButton("refresh", t().refresh, () => void s.track(true)), iconButton("desktop", t().desktop, () => void s.ctx.desktop.open("card")));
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
let current = -2;
let lastArt;
async function paintBackground(src) {
    const [a, b] = src ? await paletteOf(src) : FALLBACK;
    document.body.style.setProperty("--c1", css(a));
    document.body.style.setProperty("--c2", css(b));
}
function render() {
    const np = s.np;
    document.body.dataset.state = s.state;
    title.textContent = np?.title ?? "";
    sub.textContent = np ? [np.artist, np.album].filter(Boolean).join(" — ") : "";
    if (np?.artwork !== lastArt) {
        lastArt = np?.artwork;
        art.src = lastArt ?? "";
        bgArt.src = lastArt ?? "";
        document.body.classList.toggle("has-art", Boolean(lastArt));
        void paintBackground(lastArt);
    }
    playBtn.replaceChildren(icon(np?.playing ? "pause" : "play"));
    playBtn.title = np?.playing ? t().pause : t().play;
    playBtn.setAttribute("aria-label", playBtn.title);
    hint.textContent = s.state === "ready" ? "" : t()[s.state === "missing" ? "missing" : s.state];
    if (s.lyrics !== shownLyrics) {
        shownLyrics = s.lyrics;
        current = -2;
        const credits = creditCount(s.lyrics?.lines ?? []);
        lineEls = (s.lyrics?.lines ?? []).map((line, k) => lineEl(line, k < credits ? "line credit" : "line"));
        scroll.replaceChildren(...lineEls);
        jump = true;
    }
}
// 刚换了歌词（或刚打开）时直接跳到位：不然会从第一句一路滑过去
let jump = true;
// 把第 i 句挪到偏上的位置（38% 高处），只动 transform
function center(i) {
    const target = lineEls[i] ?? lineEls[0];
    if (!target)
        return;
    const y = target.offsetTop + target.offsetHeight / 2 - lyricsBox.clientHeight * 0.38;
    if (jump) {
        scroll.style.transition = "none";
        scroll.style.transform = `translateY(${-Math.max(0, y)}px)`;
        void scroll.offsetHeight;
        scroll.style.transition = "";
        jump = false;
        return;
    }
    scroll.style.transform = `translateY(${-Math.max(0, y)}px)`;
}
let lastSecond = -1;
function frame() {
    const np = s.np;
    if (np) {
        const raw = s.ctx.media.positionAt(np);
        const d = np.durationMs ?? 0;
        fill.style.transform = `scaleX(${d ? Math.min(1, raw / d) : 0})`;
        const sec = Math.floor(raw / 1000);
        if (sec !== lastSecond) {
            lastSecond = sec;
            elapsed.textContent = clock(raw);
            total.textContent = d ? clock(d) : "";
        }
        const lines = s.lyrics?.synced ? s.lyrics.lines : [];
        const pos = s.position();
        const i = lineIndexAt(lines, pos);
        if (i !== current) {
            const old = lineEls[current];
            if (old) {
                old.classList.remove("now");
                old.classList.add("past");
                clearLine(old);
            }
            lineEls.forEach((e, k) => {
                const d = Math.abs(k - i);
                e.classList.toggle("past", k < i);
                e.classList.toggle("far", d >= 2 && d < 4);
                e.classList.toggle("farther", d >= 4);
            });
            lineEls[i]?.classList.add("now");
            current = i;
            center(i);
        }
        const line = lines[i];
        const box = lineEls[i];
        if (line && box)
            paintLine(box, line, pos);
    }
    requestAnimationFrame(frame);
}
s.onChange(render);
s.ctx.onTheme(render);
window.addEventListener("resize", () => {
    jump = true;
    center(current);
});
render();
requestAnimationFrame(frame);
