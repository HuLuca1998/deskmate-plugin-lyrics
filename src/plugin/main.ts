import type { Lyrics, SourceName } from "../model.ts";
import type { Command, CommandContext, NowPlaying } from "./deskmate.ts";
import { cachedLyrics, loadLyrics, LyricsUnreachable, trackOffset } from "./library.ts";
import { readSettings } from "./settings.ts";
import { type LyricsView, lyricsView, WIDGET_PLAYER, WIDGET_TRANSPARENT } from "./widget-view.ts";

// 歌词插件的命令（Deskmate 插件接口 3.0，adr-034）：没有常驻进程，有调用时宿主才起，跑完闲 30 秒就退。
// - widgets：清单里的触发器在换歌、暂停、拖进度、改设置、组件露出来时跑它，交整首歌词给两个组件，
//   之后怎么往下走、逐字填色都由 Deskmate 按正在播放的进度自己来；
// - lyrics：页面要这首的歌词时调（页面先读缓存，没有才调），也管「重新找歌词」。
// 每条命令放在新进程里也跑得对：下面两个模块级变量只当缓存。

// 本进程最后交给组件的是什么：同一首、歌词和偏移都没变就不再交（暂停、拖进度由 Deskmate 按 trackKey 跟实时进度）
let delivered: string | undefined;
// 正在查的：页面和组件同时要同一首时只查一次
const searching = new Map<string, Promise<Lyrics | null>>();

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

// 这台电脑读不到正在播放（抛错）和没在放一样处理
const nowPlaying = (ctx: CommandContext): Promise<NowPlaying | null> => ctx.media.now().catch(() => null);

async function find(ctx: CommandContext, np: NowPlaying, sources: SourceName[], fresh: boolean): Promise<Lyrics | null> {
  const key = `${fresh ? "fresh" : "load"}\n${np.trackKey}`;
  const shared = searching.get(key);
  if (shared) {
    try {
      return await shared;
    } catch (e) {
      // 别的调用那次被取消了：自己再查。是没问成（断网、限流）就原样抛：几路同时等同一首时，
      // 以前每一路都各自再把三个源问一遍，断网时请求数和等的时间翻几倍
      ctx.signal.throwIfAborted();
      if (e instanceof LyricsUnreachable) throw e;
    }
  }
  const p = loadLyrics(ctx, np, sources, { signal: ctx.signal, fresh }).finally(() => {
    if (searching.get(key) === p) searching.delete(key);
  });
  searching.set(key, p);
  return p;
}

// 组件内容里哪些变了才值得再交：有 trackKey 时进度归 Deskmate 管，有整首时当前句也归它挑
export function signature(view: LyricsView | null): string {
  if (!view) return "none";
  const { positionMs, atMs, rate, line, prev, next, ...rest } = view;
  const live = view.trackKey !== undefined;
  return JSON.stringify({
    ...rest,
    ...(live ? {} : { positionMs, atMs, rate }),
    ...(view.lines ? {} : { line, prev, next }),
  });
}

async function show(ctx: CommandContext, view: LyricsView | null): Promise<void> {
  const sig = signature(view);
  if (sig === delivered) return;
  await Promise.all([
    ctx.widgets.update(WIDGET_PLAYER, view ? { ...view, controls: true } : null),
    // 透明歌词在没在放、暂停时由 Deskmate 藏起来；什么都没放时交一份空的透明态，不落回占位卡片
    ctx.widgets.update(
      WIDGET_TRANSPARENT,
      view
        ? { ...view, transparent: true }
        : { shape: "lyrics", line: { text: "" }, positionMs: 0, atMs: Date.now(), rate: 0, transparent: true },
    ),
  ]);
  delivered = sig;
}

// 给两个组件交现在这首；known 是刚查到的歌词（不用再读缓存）
async function pushWidgets(ctx: CommandContext, known?: Lyrics | null): Promise<void> {
  const settings = readSettings(ctx.settings.get());
  let np = await nowPlaying(ctx);
  if (!np) return show(ctx, null);
  const extra = await trackOffset(ctx, np.trackKey).catch(() => 0);
  let lyrics = known !== undefined ? known : await cachedLyrics(ctx, np).catch(() => undefined);
  if (lyrics === undefined) {
    // 没查过：先交只有歌名的一句，再去网上查
    await show(ctx, lyricsView(np, null, settings, extra, Date.now()));
    lyrics = await find(ctx, np, settings.sources, false).catch(() => null);
    if (ctx.signal.aborted) return;
    const after = await nowPlaying(ctx);
    // 查的这会儿换歌了：触发器会为新歌再跑一次，这份不交
    if (!after || after.trackKey !== np.trackKey) return;
    np = after;
  }
  await show(ctx, lyricsView(np, lyrics, settings, extra, Date.now()));
}

export const commands: Record<string, Command> = {
  // 触发器跑的（清单 on），页面改了这首的偏移后也调一次
  async widgets(_params, ctx) {
    await pushWidgets(ctx);
    return null;
  },

  // 页面要正在放的这首的歌词：{ trackKey?, fresh? }；trackKey 对不上（已经换歌）回 null
  async lyrics(params, ctx) {
    const p = record(params);
    const np = await nowPlaying(ctx);
    if (!np || (typeof p.trackKey === "string" && p.trackKey !== np.trackKey)) return null;
    const fresh = p.fresh === true;
    if (!fresh) {
      const hit = await cachedLyrics(ctx, np).catch(() => undefined);
      if (hit !== undefined) return hit;
    }
    const lyrics = await find(ctx, np, readSettings(ctx.settings.get()).sources, fresh);
    // 主人点了「重新找歌词」、或页面这次查到了组件那边之前没查成的：组件也换上（内容没变时 show 自己会跳过）
    await pushWidgets(ctx, lyrics).catch(() => {});
    return lyrics;
  },
};
