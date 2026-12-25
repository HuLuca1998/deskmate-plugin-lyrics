import { clock, creditCount, lineIndexAt, wordsPending } from "../plugin/timeline.js";
import { icon, LinePainter, lineEl, setImage, texts } from "./dom.js";
import { frameLoop, nextWake } from "./loop.js";
import { applyPalette, inkOf, paletteOf } from "./palette.js";
// 菜单页（menu.ts）与桌面大窗口（stage.ts）共用的滚动歌词播放器逻辑：
// 进度条 WAAPI 推演、封面淡出淡入切换、景深滚动、滚轮浏览 3.5s 归位、逐字填色帧循环。
const BROWSE_MS = 3_500;
/** 进度条交给 Web Animations 线性推到头，暂停、拖进度、换歌时重建 */
export function createProgressSync(fill, s) {
    let progressKey = "";
    return () => {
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
        const p = Math.min(1, Math.max(0, raw / d));
        fill.style.transform = `scaleX(${p})`;
        if (np.playing && np.rate > 0 && p < 1) {
            fill.animate([{ transform: `scaleX(${p})` }, { transform: "scaleX(1)" }], {
                duration: (d - raw) / np.rate,
                easing: "linear",
                fill: "forwards",
            });
        }
    };
}
/** 绑定进度条点击跳转 */
export function bindSeekBar(bar, s) {
    bar.addEventListener("click", (e) => {
        const d = s.np?.durationMs;
        if (!d)
            return;
        const r = bar.getBoundingClientRect();
        // 进度条还没排出宽度时除出来是 NaN，不拿去跳
        if (!(r.width > 0))
            return;
        void s.act(() => s.ctx.media.seek(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d));
    });
}
export function mountPlayerView(opts) {
    const { session: s, art, bgArt, surface, title, sub, fill, elapsed, total, playBtn, lyricsBox, scroll, hint, note, locateBtn } = opts;
    const t = () => texts(s.ctx.theme()?.locale ?? navigator.language);
    const syncProgress = createProgressSync(fill, s);
    bindSeekBar(opts.bar, s);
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
    function setBrowsing(on) {
        for (const target of opts.browsingTargets) {
            if (on)
                target.dataset.browsing = "1";
            else
                delete target.dataset.browsing;
        }
        locateBtn.classList.toggle("locate-active", on);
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
        opts.onPlace?.(y);
    }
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
    // 每换一次封面记一个号：解码、淡出、取色都要等，等回来发现号变了（又换了一张）就让后来的那次接着做
    let artTurn = 0;
    // 按现在的主题把封面的颜色调好、写到底上（换封面、换主题都走这里）
    async function tint(src, turn) {
        const colors = await paletteOf(src, inkOf(s.ctx.theme()));
        if (turn === artTurn)
            applyPalette(surface, colors);
    }
    async function swapArt(src) {
        const turn = ++artTurn;
        if (src) {
            const img = new Image();
            img.src = src;
            await img.decode().catch(() => { });
            if (turn !== artTurn)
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
            const timer = setTimeout(done, 260);
            art.addEventListener("transitionend", done);
        });
        if (turn !== artTurn)
            return;
        setImage(art, src);
        setImage(bgArt, src);
        surface.classList.toggle("has-art", Boolean(src));
        art.classList.remove("swap");
        bgArt.classList.remove("swap");
        await tint(src, turn);
    }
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
        const pos = s.position();
        if (synced && s.lyrics) {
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
        // 当前句的字还没唱完才逐帧；唱完了（间奏、尾奏）就等下一句开始、下一整秒，不空转
        const lines = synced ? (s.lyrics?.lines ?? []) : [];
        if (painter && current >= 0 && wordsPending(lines[current], pos))
            return true;
        return nextWake(pos, lines[current + 1]?.startMs, np.rate, raw);
    }, s.ctx.ui);
    function render() {
        const np = s.np;
        syncProgress();
        document.body.dataset.state = s.state;
        title.textContent = np?.title ?? opts.emptyTitle?.() ?? "";
        sub.textContent = np ? [np.artist, np.album].filter(Boolean).join(" — ") : "";
        opts.onRender?.();
        if (np?.artwork !== lastArt) {
            lastArt = np?.artwork;
            void swapArt(lastArt);
        }
        playBtn.replaceChildren(icon(np?.playing ? "pause" : "play"));
        playBtn.title = np?.playing ? t().pause : t().play;
        playBtn.setAttribute("aria-label", playBtn.title);
        hint.textContent = s.state === "ready" ? "" : t()[s.state];
        note.textContent = s.notice ? t()[s.notice] : "";
        if (s.lyrics !== shownLyrics) {
            shownLyrics = s.lyrics;
            current = -2;
            painter = undefined;
            synced = Boolean(s.lyrics?.synced);
            lyricsBox.classList.toggle("plain", !synced);
            opts.onLyricsChange?.(synced);
            const lines = s.lyrics?.lines ?? [];
            const credits = synced ? creditCount(lines) : 0;
            lineEls = lines.map((line, k) => {
                const credit = k < credits;
                const node = lineEl(line, credit ? "line credit" : "line");
                if (synced && !credit) {
                    node.title = t().seekLine;
                    node.addEventListener("click", () => {
                        void s.act(() => s.ctx.media.seek(Math.max(0, line.startMs - s.settings.offsetMs - s.extraMs)));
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
    s.onChange(render);
    s.ctx.onTheme(() => {
        render();
        // 字的颜色跟着主题变了：封面调出来的底色照新的字色重调
        void tint(lastArt, artTurn);
    });
    window.addEventListener("resize", () => {
        jump = true;
        center(current);
    });
    render();
    return {
        snapToLive,
        recenter() {
            jump = true;
            center(current);
        },
    };
}
