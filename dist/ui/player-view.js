import { clock, creditCount, lineByKey, lineIndexAt, seekByKey, wordsPending } from "../plugin/timeline.js";
import { icon, LinePainter, lineEl, setImage, setNote, texts } from "./dom.js";
import { frameLoop, nextWake } from "./loop.js";
import { applyPalette, inkOf, paletteOf } from "./palette.js";
import { matchedLabel, noteKey } from "./session.js";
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
/** 进度条：点哪儿跳到哪儿；键盘能走到（role=slider），左右键前后 5 秒，见 timeline.ts seekByKey */
export function bindSeekBar(bar, s, label) {
    bar.tabIndex = 0;
    bar.setAttribute("role", "slider");
    bar.setAttribute("aria-label", label);
    bar.setAttribute("aria-valuemin", "0");
    bar.addEventListener("keydown", (e) => {
        const np = s.np;
        if (!np || e.altKey || e.ctrlKey || e.metaKey)
            return;
        const to = seekByKey(e.key, s.ctx.media.positionAt(np), np.durationMs);
        if (to === undefined)
            return;
        e.preventDefault();
        void s.act(() => s.ctx.media.seek(to));
    });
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
    bindSeekBar(opts.bar, s, t().seekBar);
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
    // 开头有几行不是歌词（抬头、署名）；换歌词时算一次
    let credits = 0;
    // 歌词列表在 Tab 顺序里只占一站（漫游 tabindex）：平时是正在唱的那句，用上下键挪过以后是挪到的那句
    let tabStop = -1;
    function setTabStop(k) {
        if (k === tabStop || !lineEls[k])
            return;
        const old = lineEls[tabStop];
        if (old)
            old.tabIndex = -1;
        lineEls[k].tabIndex = 0;
        tabStop = k;
    }
    // 第 k 句摆到歌词区正中时，整列要往上挪多少
    function yOf(k) {
        const target = lineEls[k];
        return target ? Math.max(0, target.offsetTop + target.offsetHeight / 2 - lyricsBox.clientHeight * 0.5) : 0;
    }
    // 翻到第 k 句（键盘上下键、Tab 走到一句不在眼前的）：和滚轮翻看一样进「翻看」态，停手 3.5 秒回到正在唱的
    function browseTo(k) {
        browseY = yOf(k) - baseY;
        setBrowsing(Math.abs(browseY) > 6);
        place(baseY + browseY, false);
        clearTimeout(snapTimer);
        snapTimer = setTimeout(() => snapToLive(false), BROWSE_MS);
    }
    function seekToLine(k) {
        const line = s.lyrics?.lines[k];
        if (!line)
            return;
        void s.act(() => s.ctx.media.seek(Math.max(0, line.startMs - s.settings.offsetMs - s.extraMs)));
        snapToLive(false);
    }
    function onLineKey(e, k) {
        if (e.altKey || e.ctrlKey || e.metaKey)
            return;
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            seekToLine(k);
            return;
        }
        if (e.key === "Escape") {
            snapToLive(false);
            return;
        }
        const to = lineByKey(e.key, k, credits, lineEls.length);
        if (to === undefined)
            return;
        e.preventDefault();
        setTabStop(to);
        // 自己管滚动（整列是靠 transform 挪的），不让浏览器为了把焦点露出来去动别的盒子
        lineEls[to]?.focus({ preventScroll: true });
        browseTo(to);
    }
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
    // 还在署名行里时，对准第一句真歌词
    const focusOf = (i) => (i < credits ? (credits < lineEls.length ? credits : 0) : i);
    function center(i) {
        if (!synced || !lineEls.length)
            return;
        baseY = yOf(lineEls[focusOf(i)] ? focusOf(i) : 0);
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
            if (k === to)
                e.setAttribute("aria-current", "true");
            else
                e.removeAttribute("aria-current");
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
            // 进度条是个 slider：读屏要的现在值、最大值也跟着走
            opts.bar.setAttribute("aria-valuemax", String(Math.round(d / 1000)));
            opts.bar.setAttribute("aria-valuenow", String(sec));
            opts.bar.setAttribute("aria-valuetext", d ? `${clock(raw)} / ${clock(d)}` : clock(raw));
        }
        const pos = s.position();
        if (synced && s.lyrics) {
            const i = lineIndexAt(s.lyrics.lines, pos);
            if (i !== current) {
                painter?.reset();
                mark(current, i < credits ? focusOf(i) - 1 : i);
                current = i;
                // Tab 走进歌词时停在正在唱的那句；主人正用键盘在列表里翻的时候不挪他的落点
                if (!scroll.contains(document.activeElement))
                    setTabStop(focusOf(i));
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
        if (!np) {
            // 没在放了：左下角的「1:23 / 4:05」不留着（帧循环这时不跑，得在这里清）
            elapsed.textContent = "";
            total.textContent = "";
            lastSecond = -1;
            for (const name of ["aria-valuenow", "aria-valuemax", "aria-valuetext"])
                opts.bar.removeAttribute(name);
        }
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
        setNote(note, t(), noteKey(s), matchedLabel(s.lyrics?.matched));
        if (s.lyrics !== shownLyrics) {
            shownLyrics = s.lyrics;
            current = -2;
            painter = undefined;
            synced = Boolean(s.lyrics?.synced);
            lyricsBox.classList.toggle("plain", !synced);
            opts.onLyricsChange?.(synced);
            const lines = s.lyrics?.lines ?? [];
            // 抬头和署名行（歌名 - 歌手、词：某某）：把正在放的这首传进去认 QQ 的抬头
            credits = synced ? creditCount(lines, s.np ?? undefined) : 0;
            tabStop = -1;
            lineEls = lines.map((line, k) => {
                const credit = k < credits;
                const node = lineEl(line, credit ? "line credit" : "line");
                if (synced && !credit) {
                    // 每句是个能点、能用键盘走到的按钮：点或回车从这一句播放
                    node.title = t().seekLine;
                    node.setAttribute("role", "button");
                    node.tabIndex = -1;
                    node.addEventListener("click", () => seekToLine(k));
                    node.addEventListener("keydown", (e) => onLineKey(e, k));
                    node.addEventListener("focus", () => {
                        setTabStop(k);
                        // Tab 走到的那句不在眼前（之前用键盘翻到别处、已经归位了）：翻过去让它露出来
                        const box = lyricsBox.getBoundingClientRect();
                        const r = node.getBoundingClientRect();
                        if (r.bottom < box.top || r.top > box.bottom)
                            browseTo(k);
                    });
                }
                return node;
            });
            scroll.replaceChildren(...lineEls);
            scroll.style.transform = "";
            lyricsBox.scrollTop = 0;
            // 带时间轴的：整列算一组，Tab 只停一句；不带时间轴的是一张能滚的列表，让它自己能拿到焦点、用方向键滚
            scroll.setAttribute("role", "group");
            scroll.setAttribute("aria-label", synced ? t().lyricsList : t().lyricsPlain);
            if (synced || !lineEls.length)
                lyricsBox.removeAttribute("tabindex");
            else
                lyricsBox.tabIndex = 0;
            if (synced)
                setTabStop(focusOf(0));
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
