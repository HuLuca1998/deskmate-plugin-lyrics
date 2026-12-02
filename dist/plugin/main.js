import { loadLyrics, trackOffset } from "./library.js";
import { readSettings } from "./settings.js";
import { creditCount, lineIndexAt, previousLine, secondLine } from "./timeline.js";
// 歌词插件的后台（Deskmate 的沙箱宿主页面加载它，调 activate）：
// 跟着正在播放换歌就查歌词，每换一句交一次「两行歌词」「透明歌词」「播放与歌词」三个组件的内容。
// 逐字填色由 Deskmate 的界面层按进度自己画（adr-010 §4），这里不每帧推。
const WIDGET_CARD = "two-lines";
const WIDGET_TRANSPARENT = "transparent-lyrics";
const WIDGET_PLAYER = "music-lyrics";
const ALL_WIDGETS = [WIDGET_CARD, WIDGET_TRANSPARENT, WIDGET_PLAYER];
// 多久看一次换没换句：一句歌词至少一两秒，250ms 够及时，又不费
const TICK_MS = 250;
const OFFSET_POLL_MS = 3_000;
export async function activate(ctx) {
    let settings = readSettings(ctx.settings.get());
    let np = null;
    let lyrics = null;
    // 这一首单独调的偏移，叠在设置的整体偏移上；每换一句重读一次，桌面卡片上调了很快就跟上
    let extra = 0;
    let lastIndex;
    let search;
    const offset = () => settings.offsetMs + extra;
    const push = (force) => {
        if (!np) {
            if (force || lastIndex !== undefined) {
                for (const id of ALL_WIDGETS)
                    void ctx.widgets.update(id, null);
            }
            lastIndex = undefined;
            return;
        }
        const now = Date.now();
        const pos = ctx.media.positionAt(np, now) + offset();
        const lines = lyrics?.synced ? lyrics.lines : [];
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
        void ctx.widgets.update(WIDGET_CARD, base);
        void ctx.widgets.update(WIDGET_TRANSPARENT, { ...base, transparent: true });
        void ctx.widgets.update(WIDGET_PLAYER, { ...base, controls: true });
    };
    const onTrack = async (next) => {
        search?.abort();
        lyrics = null;
        lastIndex = undefined;
        np = next;
        push(true);
        if (!next)
            return;
        const ac = new AbortController();
        search = ac;
        try {
            extra = await trackOffset(ctx, next.trackKey);
            const got = await loadLyrics(ctx, next, settings.sources, { signal: ac.signal });
            if (search !== ac)
                return;
            lyrics = got;
        }
        catch {
            // 查不到、取消了：这首就只显示歌名
        }
        if (search === ac)
            push(true);
    };
    ctx.media.onChange((next) => {
        if ((next?.trackKey ?? null) !== (np?.trackKey ?? null))
            void onTrack(next);
        else {
            np = next;
            push(true);
        }
    });
    ctx.settings.onChange((values) => {
        const before = settings.sources.join();
        settings = readSettings(values);
        if (settings.sources.join() !== before)
            void onTrack(np);
        else
            push(true);
    });
    setInterval(() => push(false), TICK_MS);
    // 桌面卡片上调了这首的偏移：隔几秒读一次，只读 offsets 这一个键（不拉回整份歌词缓存）
    setInterval(() => {
        if (np)
            void trackOffset(ctx, np.trackKey).then((v) => (extra = v));
    }, OFFSET_POLL_MS);
    await onTrack(await ctx.media.now().catch(() => null));
}
