import type { Lyrics } from "../model.ts";
import { connect, type NowPlaying, type PageContext } from "../plugin/deskmate.ts";
import { cachedLyrics, saveTrackOffset, trackOffset } from "../plugin/library.ts";
import { type LyricsSettings, readSettings } from "../plugin/settings.ts";

// 菜单页和桌面卡片共用的一份状态：正在播放、这首的歌词、偏移。任何一样变了调 onChange，
// 位置按帧现算（position），不靠推送。歌词先读缓存，没有才调插件的 lyrics 命令去查（插件接口 3.0 没有常驻后台）。

// 连点 − / + 时，停手这么久再让组件换上新偏移
const NUDGE_SYNC_MS = 400;

export type LyricsState = "idle" | "loading" | "ready" | "missing" | "error" | "unavailable";

export class Session {
  readonly ctx: PageContext;
  np: NowPlaying | null = null;
  lyrics: Lyrics | null = null;
  state: LyricsState = "idle";
  settings: LyricsSettings;
  extraMs = 0;
  private search: AbortController | undefined;
  private nudgeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly fns = new Set<() => void>();

  private constructor(ctx: PageContext) {
    this.ctx = ctx;
    this.settings = readSettings(ctx.settings.get());
  }

  static async start(): Promise<Session> {
    const s = new Session(await connect());
    s.ctx.media.onChange((np, available) => {
      if (!available) {
        s.state = "unavailable";
        s.np = null;
        s.emit();
        return;
      }
      // 推送来的不带封面：同一首就留着原来那张
      if (np && s.np && np.trackKey === s.np.trackKey) {
        s.np = { ...np, ...(s.np.artwork ? { artwork: s.np.artwork } : {}) };
        s.emit();
      } else void s.track();
    });
    s.ctx.settings.onChange((v) => {
      s.settings = readSettings(v);
      s.emit();
    });
    await s.track();
    return s;
  }

  onChange(fn: () => void): void {
    this.fns.add(fn);
  }

  // 现在唱到哪（毫秒），已经加上整体偏移和这首的偏移
  position(): number {
    return this.np ? this.ctx.media.positionAt(this.np) + this.settings.offsetMs + this.extraMs : 0;
  }

  // 换歌了（或要重新查）：取带封面的正在播放，再取歌词
  async track(fresh = false): Promise<void> {
    this.search?.abort();
    const ac = new AbortController();
    this.search = ac;
    let np: NowPlaying | null;
    try {
      np = await this.ctx.media.now();
    } catch {
      this.np = null;
      this.state = "unavailable";
      this.emit();
      return;
    }
    if (this.search !== ac) return;
    this.np = np;
    this.lyrics = null;
    this.state = np ? "loading" : "idle";
    this.emit();
    if (!np) return;
    try {
      this.extraMs = await trackOffset(this.ctx, np.trackKey);
      // 缓存里有就用；没有、或主人点了「重新找歌词」，就让命令去查
      const hit = fresh ? undefined : await cachedLyrics(this.ctx, np).catch(() => undefined);
      const lyrics =
        hit !== undefined ? hit : await this.ctx.call<Lyrics | null>("lyrics", { trackKey: np.trackKey, fresh });
      if (this.search !== ac) return;
      this.lyrics = lyrics;
      this.state = lyrics?.lines.length ? "ready" : "missing";
    } catch {
      if (this.search !== ac) return;
      // 命令抛错是没查成（歌词源连不上、超时），不是这首没有歌词
      this.state = "error";
    }
    this.emit();
  }

  // 桌面卡片上的 − / +：这一首单独调，存下来，停手后让组件按新偏移重交一次
  async nudge(deltaMs: number): Promise<void> {
    if (!this.np) return;
    this.extraMs = Math.max(-10_000, Math.min(10_000, this.extraMs + deltaMs));
    this.emit();
    await saveTrackOffset(this.ctx, this.np.trackKey, this.extraMs);
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => void this.ctx.call("widgets").catch(() => {}), NUDGE_SYNC_MS);
  }

  private emit(): void {
    for (const fn of this.fns) fn();
  }
}
