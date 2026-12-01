import type { Lyrics } from "../model.ts";
import { connect, type NowPlaying, type PluginContext } from "../plugin/deskmate.ts";
import { loadLyrics, saveTrackOffset, trackOffset, waitLyrics } from "../plugin/library.ts";
import { type LyricsSettings, readSettings } from "../plugin/settings.ts";

// 菜单页和桌面卡片共用的一份状态：正在播放、这首的歌词、偏移。任何一样变了调 onChange，
// 位置按帧现算（position），不靠推送。

export type LyricsState = "idle" | "loading" | "ready" | "missing" | "unavailable";

export class Session {
  readonly ctx: PluginContext;
  np: NowPlaying | null = null;
  lyrics: Lyrics | null = null;
  state: LyricsState = "idle";
  settings: LyricsSettings;
  extraMs = 0;
  private search: AbortController | undefined;
  private readonly fns = new Set<() => void>();

  private constructor(ctx: PluginContext) {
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
      // 平时等后台查完；主人点了「重新找歌词」才自己查
      const lyrics = fresh
        ? await loadLyrics(this.ctx, np, this.settings.sources, { signal: ac.signal, fresh })
        : await waitLyrics(this.ctx, np.trackKey, { signal: ac.signal });
      if (this.search !== ac) return;
      this.lyrics = lyrics;
      this.state = lyrics?.lines.length ? "ready" : "missing";
    } catch {
      if (this.search !== ac) return;
      this.state = "missing";
    }
    this.emit();
  }

  // 桌面卡片上的 − / +：这一首单独调，存下来，后台换句时会读到
  async nudge(deltaMs: number): Promise<void> {
    if (!this.np) return;
    this.extraMs = Math.max(-10_000, Math.min(10_000, this.extraMs + deltaMs));
    this.emit();
    await saveTrackOffset(this.ctx, this.np.trackKey, this.extraMs);
  }

  private emit(): void {
    for (const fn of this.fns) fn();
  }
}
