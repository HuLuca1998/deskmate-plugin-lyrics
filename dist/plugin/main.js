import { loadLyrics, trackOffset } from "./library.js";
import { readSettings } from "./settings.js";
import { creditCount, lineIndexAt, msToNextLine, previousLine, secondLine } from "./timeline.js";
// 歌词插件的后台（Deskmate 的 Node runner 调用 activate）：
// 跟着正在播放换歌就查歌词，每换一句交一次「音乐与歌词」（带播控，按尺寸自适应变形）和「透明歌词」（纯透明无控制）两个组件的内容。
// 逐字填色由 Deskmate 的界面层按进度自己画（adr-010 §4），这里不每帧推。
const WIDGET_PLAYER = "two-lines";
const WIDGET_TRANSPARENT = "transparent-lyrics";
const MAX_WAKE_MS = 5_000;
export async function activate(ctx) {
    let settings = readSettings(ctx.settings.get());
    let np = null;
    let lyrics = null;
    // 这一首单独调的偏移，叠在设置的整体偏移上。
    let extra = 0;
    let lastIndex;
    let search;
    let timer;
    let disposed = false;
    const offset = () => settings.offsetMs + extra;
    const emptyTransparent = (now) => ({
        shape: "lyrics",
        line: { text: "" },
        positionMs: 0,
        atMs: now,
        rate: 0,
        transparent: true,
    });
    const push = (force) => {
        clearTimeout(timer);
        timer = undefined;
        if (disposed)
            return;
        const now = Date.now();
        if (!np) {
            if (force || lastIndex !== undefined) {
                void ctx.widgets.update(WIDGET_PLAYER, null);
                // 透明歌词在未播放时推空文字透明态，自动完全隐藏（不落回不透明占位卡片）
                void ctx.widgets.update(WIDGET_TRANSPARENT, emptyTransparent(now));
            }
            lastIndex = undefined;
            return;
        }
        const pos = ctx.media.positionAt(np, now) + offset();
        const lines = lyrics?.synced ? lyrics.lines : [];
        if (np.playing && lines.length) {
            const delay = msToNextLine(lines, pos, np.rate);
            if (delay !== undefined)
                timer = setTimeout(() => push(false), Math.min(MAX_WAKE_MS, Math.ceil(delay) + 4));
        }
        const index = lineIndexAt(lines, pos);
        if (!force && index === lastIndex)
            return;
        lastIndex = index;
        // 开头的署名行（词：某某）不当歌词：这时第一行放歌名
        const credits = creditCount(lines);
        const line = index < credits ? undefined : lines[index];
        const title = np.artist ? `${np.title} — ${np.artist}` : np.title;
        const prev = index > credits ? previousLine(lines, index, credits) : undefined;
        const base = {
            shape: "lyrics",
            line: line?.text.trim()
                ? {
                    text: line.text,
                    ...(line.words
                        ? { words: line.words.map((w) => ({ text: w.text, startMs: w.startMs, endMs: w.endMs })) }
                        : {}),
                }
                : { text: title },
            ...(prev ? { prev } : {}),
            ...(lines.length ? { next: secondLine(lines, Math.max(index, credits - 1), settings.second) ?? "" } : {}),
            // 界面层按 positionMs + (now − atMs) × rate 往后推；偏移在这里加进去，界面层不用管
            positionMs: pos,
            atMs: now,
            rate: np.rate,
        };
        void ctx.widgets.update(WIDGET_PLAYER, { ...base, controls: true });
        // 暂停/未播放时透明歌词自动隐藏为空透明态
        void ctx.widgets.update(WIDGET_TRANSPARENT, np.playing ? { ...base, transparent: true } : emptyTransparent(now));
    };
    const onTrack = async (next) => {
        if (disposed)
            return;
        search?.abort();
        search = undefined;
        lyrics = null;
        lastIndex = undefined;
        np = next;
        extra = 0;
        push(true);
        if (!next)
            return;
        const ac = new AbortController();
        search = ac;
        try {
            const initialOffset = await trackOffset(ctx, next.trackKey);
            if (search !== ac || disposed)
                return;
            extra = initialOffset;
            const got = await loadLyrics(ctx, next, settings.sources, { signal: ac.signal });
            if (search !== ac || disposed)
                return;
            lyrics = got;
        }
        catch {
            // 查不到、取消了：这首就只显示歌名
        }
        if (search === ac)
            push(true);
    };
    const offMedia = ctx.media.onChange((next) => {
        if ((next?.trackKey ?? null) !== (np?.trackKey ?? null))
            void onTrack(next);
        else {
            np = next;
            push(true);
        }
    });
    const offSettings = ctx.settings.onChange((values) => {
        const before = settings.sources.join();
        settings = readSettings(values);
        if (settings.sources.join() !== before)
            void onTrack(np);
        else
            push(true);
    });
    const refreshOffset = async () => {
        const current = np;
        if (!current || disposed)
            return;
        try {
            const value = await trackOffset(ctx, current.trackKey);
            // 同一首歌暂停、拖进度时 np 会换成新对象：按歌认，不按对象认
            if (np?.trackKey !== current.trackKey || disposed)
                return;
            if (value === extra)
                return;
            extra = value;
            push(true);
        }
        catch {
            // 读取失败时留用当前偏移，下一次变化再试。
        }
    };
    const offData = ctx.data.onChange((key) => {
        if (key === "offsets" || key === null)
            void refreshOffset();
    });
    const offRefresh = ctx.handle("refreshLyrics", async (trackKey) => {
        if (typeof trackKey !== "string")
            return null;
        const current = await ctx.media.now().catch(() => null);
        if (disposed || !current || current.trackKey !== trackKey)
            return null;
        return loadLyrics(ctx, current, settings.sources, { fresh: true });
    });
    ctx.onDispose(() => {
        disposed = true;
        search?.abort();
        clearTimeout(timer);
        offMedia();
        offSettings();
        offData();
        offRefresh();
    });
    await onTrack(await ctx.media.now().catch(() => null));
}
