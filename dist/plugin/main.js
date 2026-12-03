import { loadLyrics, trackOffset } from "./library.js";
import { readSettings } from "./settings.js";
import { creditCount, lineIndexAt, previousLine, secondLine } from "./timeline.js";
// 歌词插件的后台（Deskmate 的沙箱宿主页面加载它，调 activate）：
// 跟着正在播放换歌就查歌词，每换一句交一次「音乐与歌词」（带播控，按尺寸自适应变形）和「透明歌词」（纯透明无控制）两个组件的内容。
// 逐字填色由 Deskmate 的界面层按进度自己画（adr-010 §4），这里不每帧推。
const WIDGET_PLAYER = "two-lines";
const WIDGET_TRANSPARENT = "transparent-lyrics";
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
    let lookingUp = false;
    let lastPetKey = "";
    const syncPet = () => {
        if (!ctx.pet)
            return;
        if (!np || !np.playing) {
            if (lastPetKey === "off")
                return;
            lastPetKey = "off";
            void ctx.pet.setActivity(null).catch(() => { });
            return;
        }
        const nextKey = lookingUp ? "working" : "vibing";
        if (nextKey === lastPetKey)
            return;
        lastPetKey = nextKey;
        if (lookingUp) {
            void ctx.pet.setActivity({ event: "lyrics-lookup", state: "working", posture: "roam" }).catch(() => { });
        }
        else {
            void ctx.pet
                .setActivity({ event: "music", state: "vibing", posture: "perch", tempo: "normal" })
                .catch(() => { });
        }
    };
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
    const onTrack = async (next, switched) => {
        search?.abort();
        lyrics = null;
        lastIndex = undefined;
        np = next;
        lookingUp = Boolean(next);
        push(true);
        if (switched && next?.playing) {
            void ctx.pet?.react({ event: "track-change", kind: "hop", mood: "info", durationMs: 1400 }).catch(() => { });
        }
        syncPet();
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
            if (switched && next.playing) {
                if (got?.wordByWord) {
                    void ctx.pet
                        ?.react({ event: "lyrics-lookup", kind: "celebrate", mood: "ok", durationMs: 1800 })
                        .catch(() => { });
                }
                else if (!got) {
                    void ctx.pet
                        ?.react({ event: "lyrics-lookup", kind: "curious", mood: "warn", durationMs: 2000 })
                        .catch(() => { });
                }
            }
        }
        catch {
            // 查不到、取消了：这首就只显示歌名
        }
        if (search === ac) {
            lookingUp = false;
            push(true);
            syncPet();
        }
    };
    ctx.media.onChange((next) => {
        if ((next?.trackKey ?? null) !== (np?.trackKey ?? null))
            void onTrack(next, np !== null);
        else {
            np = next;
            push(true);
            syncPet();
        }
    });
    ctx.settings.onChange((values) => {
        const before = settings.sources.join();
        settings = readSettings(values);
        if (settings.sources.join() !== before)
            void onTrack(np, false);
        else
            push(true);
    });
    setInterval(() => push(false), TICK_MS);
    // 桌面卡片上调了这首的偏移：隔几秒读一次，只读 offsets 这一个键（不拉回整份歌词缓存）
    setInterval(() => {
        if (np)
            void trackOffset(ctx, np.trackKey).then((v) => (extra = v));
    }, OFFSET_POLL_MS);
    await onTrack(await ctx.media.now().catch(() => null), false);
}
