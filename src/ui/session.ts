import type { Lyrics, MatchedSong } from "../model.ts";
import { connect, type NowPlaying, type PageContext } from "../plugin/deskmate.ts";
import { cachedLyrics, saveTrackOffset, songSlot, trackOffset, trackSlot } from "../plugin/library.ts";
import { type LyricsSettings, readSettings } from "../plugin/settings.ts";

// 菜单页和桌面卡片共用的一份状态：正在播放、这首的歌词、偏移。任何一样变了调 onChange，
// 位置按帧现算（position），不靠推送。歌词先读缓存，没有才调插件的 lyrics 命令去查（插件接口 3.0 没有常驻后台）。

// 连点 − / + 时，停手这么久再让组件换上新偏移
const NUDGE_SYNC_MS = 400;
// 这一首的偏移最多调这么远
const MAX_NUDGE_MS = 10_000;
// 没查成（断网、歌词源没回应）以后隔多久自己再试：一次比一次久，到头了就按最后一档
export const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000];
// 一句提示（播放器没响应、没找到新的）露多久
const NOTICE_MS = 4000;

export type LyricsState = "idle" | "loading" | "ready" | "missing" | "error" | "unavailable";

// 歌词照常显示着的时候旁边那句小字：
// refreshing 正在重新找；kept 重新找了没有更好的；keptError 重新找时没查成；control 播放器没响应刚才那一下
export type Notice = "refreshing" | "kept" | "keptError" | "control";

export class Session {
  readonly ctx: PageContext;
  np: NowPlaying | null = null;
  lyrics: Lyrics | null = null;
  state: LyricsState = "idle";
  notice: Notice | undefined;
  settings: LyricsSettings;
  extraMs = 0;
  // 每次去取歌词换一个令牌：回来时不是最新的那次就作废（ctx.call 收不了取消信号，命令照样跑完、写缓存，无害）
  private search: object | undefined;
  private nudgeTimer: ReturnType<typeof setTimeout> | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retries = 0;
  // 自己还没落盘的偏移有几次：这期间别的地方来的「偏移变了」先不认，免得把刚点的盖回去
  private savingOffsets = 0;
  private readonly fns = new Set<() => void>();

  private constructor(ctx: PageContext) {
    this.ctx = ctx;
    this.settings = readSettings(ctx.settings.get());
  }

  // 连上 Deskmate 就返回，不等正在播放和歌词：页面先把架子和「正在找歌词……」画出来。
  // 以前等查词结束才返回，没缓存的歌第一次打开是整页空白，要等到各源都回了（最长十几秒）。
  static async start(open: () => Promise<PageContext> = connect): Promise<Session> {
    const s = new Session(await open());
    s.listen();
    void s.track();
    return s;
  }

  private listen(): void {
    const { ctx } = this;
    ctx.media.onChange((np, available) => {
      if (!available) return this.unavailable();
      // 推送来的不带封面：同一首就留着原来那张
      if (np && this.np && np.trackKey === this.np.trackKey) {
        this.np = { ...np, ...(this.np.artwork ? { artwork: this.np.artwork } : {}) };
        this.emit();
      } else void this.track();
    });
    ctx.settings.onChange((v) => {
      this.settings = readSettings(v);
      this.emit();
    });
    // 别的页面（卡片、大窗口、菜单页各是各的）调了这首的偏移、重新找了歌词，主人清了缓存：这边跟上
    ctx.data.onChange?.((key) => {
      if (key === null || key === "offsets") void this.syncOffset();
    });
    ctx.cache.onChange?.((key) => {
      const np = this.np;
      if (np && (key === null || key === songSlot(np) || key === trackSlot(np.trackKey))) void this.syncLyrics();
    });
    ctx.cache.onCleared?.(() => void this.track());
    ctx.ui.onVisibility((visible) => {
      // 藏着的时候不重试；露出来时要是还停在「没查成」，马上再试一次
      if (visible && this.state === "error") void this.retry();
    });
  }

  onChange(fn: () => void): void {
    this.fns.add(fn);
  }

  // 页面要关了：排着的定时器都收掉，之后不再通知
  dispose(): void {
    this.search = undefined;
    clearTimeout(this.nudgeTimer);
    clearTimeout(this.noticeTimer);
    this.clearRetry();
    this.fns.clear();
  }

  // 现在唱到哪（毫秒），已经加上整体偏移和这首的偏移
  position(): number {
    return this.np ? this.ctx.media.positionAt(this.np) + this.settings.offsetMs + this.extraMs : 0;
  }

  // 正在重新找歌词（按钮据此显示忙、不重复发）
  get busy(): boolean {
    return this.notice === "refreshing" || this.state === "loading";
  }

  private unavailable(): void {
    this.search = undefined;
    this.clearRetry();
    this.np = null;
    // 旧歌词不留着：提示是盖在歌词那一块上的，留着会叠在一起
    this.lyrics = null;
    this.notice = undefined;
    this.state = "unavailable";
    this.emit();
  }

  // 换歌了（或主人点了「重新找歌词」）：取带封面的正在播放，再取歌词
  async track(fresh = false): Promise<void> {
    const token = {};
    this.search = token;
    this.clearRetry();
    let np: NowPlaying | null;
    try {
      np = await this.ctx.media.now();
    } catch {
      if (this.search === token) this.unavailable();
      return;
    }
    if (this.search !== token) return;
    const same = np !== null && this.np?.trackKey === np.trackKey;
    this.np = np;
    if (!same) {
      // 换了一首：上一首的歌词、偏移都不带过来（偏移等读回来之前先当 0，免得把上一首的加减到新歌头上）
      this.lyrics = null;
      this.extraMs = 0;
      this.retries = 0;
    }
    this.setNotice(undefined);
    if (!np) {
      this.state = "idle";
      this.emit();
      return;
    }
    await this.load(np, token, fresh);
  }

  private async load(np: NowPlaying, token: object, fresh: boolean): Promise<void> {
    // 重新找的时候原来那份先留在页面上，旁边说一句「正在重新找」；没有可留的才显示整块的「正在找歌词……」
    const had = fresh ? this.lyrics : null;
    if (had?.lines.length) {
      this.state = "ready";
      this.notice = "refreshing";
    } else {
      this.lyrics = null;
      this.state = "loading";
    }
    this.emit();
    try {
      const extra = await trackOffset(this.ctx, np.trackKey).catch(() => 0);
      if (this.search !== token) return;
      if (this.savingOffsets === 0) this.extraMs = extra;
      // 缓存里有就用；没有、或主人点了「重新找歌词」，就让命令去查
      const hit = fresh ? undefined : await cachedLyrics(this.ctx, np).catch(() => undefined);
      const lyrics =
        hit !== undefined ? hit : await this.ctx.call<Lyrics | null>("lyrics", { trackKey: np.trackKey, fresh });
      if (this.search !== token) return;
      this.retries = 0;
      const unchanged = had !== null && lyrics !== null && sameLyrics(had, lyrics);
      this.lyrics = unchanged ? had : lyrics;
      this.state = this.lyrics?.lines.length ? "ready" : "missing";
      this.setNotice(fresh && unchanged ? "kept" : undefined, NOTICE_MS);
    } catch {
      if (this.search !== token) return;
      // 命令抛错是没查成（歌词源连不上、超时），不是这首没有歌词
      if (had?.lines.length) {
        // 原来那份还在缓存里，页面上也接着用，只说一句这次没查成
        this.state = "ready";
        this.setNotice("keptError", NOTICE_MS);
      } else {
        this.state = "error";
        this.scheduleRetry();
      }
    }
    this.emit();
  }

  // 主人点「重新找歌词」；正在找的时候再点不重复发
  refresh(): Promise<void> {
    return this.busy ? Promise.resolve() : this.track(true);
  }

  // 没查成：过一阵自己再试，一次比一次久。页面藏着时不试（露出来时 listen 里会补一次）
  private scheduleRetry(): void {
    this.clearRetry();
    const delay = RETRY_DELAYS_MS[Math.min(this.retries, RETRY_DELAYS_MS.length - 1)] ?? 300_000;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.ctx.ui.visible()) void this.retry();
    }, delay);
  }

  private clearRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private async retry(): Promise<void> {
    const np = this.np;
    if (!np || this.state !== "error") return;
    this.clearRetry();
    this.retries += 1;
    const token = {};
    this.search = token;
    await this.load(np, token, false);
  }

  // 别处改了这首的偏移
  private async syncOffset(): Promise<void> {
    const np = this.np;
    if (!np) return;
    const extra = await trackOffset(this.ctx, np.trackKey).catch(() => this.extraMs);
    // 读回来的时候自己这边还有没落盘的：读到的是旧值，不认
    if (this.np?.trackKey !== np.trackKey || this.savingOffsets > 0 || extra === this.extraMs) return;
    this.extraMs = extra;
    this.emit();
  }

  // 别处（另一张页面点了重新找、组件触发器查到了）换了这首的歌词
  private async syncLyrics(): Promise<void> {
    const np = this.np;
    const token = this.search;
    if (!np || this.busy) return;
    const hit = await cachedLyrics(this.ctx, np).catch(() => undefined);
    if (this.search !== token || this.np?.trackKey !== np.trackKey || !hit) return;
    if (this.lyrics && sameLyrics(this.lyrics, hit)) return;
    this.clearRetry();
    this.lyrics = hit;
    this.state = hit.lines.length ? "ready" : "missing";
    this.emit();
  }

  // 桌面卡片上的 − / +：这一首单独调，存下来，停手后让组件按新偏移重交一次
  async nudge(deltaMs: number): Promise<void> {
    const np = this.np;
    if (!np) return;
    this.extraMs = Math.max(-MAX_NUDGE_MS, Math.min(MAX_NUDGE_MS, this.extraMs + deltaMs));
    this.emit();
    this.savingOffsets += 1;
    try {
      await saveTrackOffset(this.ctx, np.trackKey, this.extraMs);
    } catch {
      // 没存上：这次调的只在这张页面上有效，下次换回来就没了；不打断主人接着调
    } finally {
      this.savingOffsets -= 1;
    }
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => void this.ctx.call("widgets").catch(() => {}), NUDGE_SYNC_MS);
  }

  // 播放控制、跳转：播放器不支持、宿主没接上时会抛，接住并说一句，不留未处理的错误
  async act(run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch {
      this.setNotice("control", NOTICE_MS);
      this.emit();
    }
  }

  private setNotice(notice: Notice | undefined, clearAfterMs?: number): void {
    clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    this.notice = notice;
    if (notice && clearAfterMs) {
      this.noticeTimer = setTimeout(() => {
        this.noticeTimer = undefined;
        if (this.notice !== notice) return;
        this.notice = undefined;
        this.emit();
      }, clearAfterMs);
    }
  }

  private emit(): void {
    // 一个回调抛错不连累别的回调，也不让它冒成 track() 的未处理错误
    for (const fn of this.fns) {
      try {
        fn();
      } catch (e) {
        console.error("lyrics page render failed", e);
      }
    }
  }
}

// 两份歌词是不是同一份：不逐字比，看来源、曲目、行数和首尾的时间就够分清「换没换」
export function sameLyrics(a: Lyrics, b: Lyrics): boolean {
  const edge = (l: Lyrics): string => `${l.lines[0]?.startMs}|${l.lines[0]?.text}|${l.lines.at(-1)?.startMs}|${l.lines.at(-1)?.text}`;
  return (
    a.source === b.source &&
    a.songId === b.songId &&
    a.synced === b.synced &&
    a.lines.length === b.lines.length &&
    Boolean(a.doubt) === Boolean(b.doubt) &&
    edge(a) === edge(b)
  );
}

// 歌词旁边那句小字现在该说哪一句：
// - 刚发生的事（正在重新找、没找到别的、播放器没响应）优先，过几秒自己消失；
// - 平时，这份歌词可能配的是另一个版本（时长或版本对不上）就一直挂着「可能不是这个版本」——歌词照用，只是提一句；
// - 桌面小卡片上，只找到不带时间轴的歌词时说一声（卡片显示不了它，菜单页能看）。
export type NoteKey = Notice | "doubt" | "plainOnly";

export function noteKey(
  s: { notice: Notice | undefined; state: LyricsState; lyrics: Lyrics | null },
  card = false,
): NoteKey | undefined {
  if (s.notice) return s.notice;
  if (s.state !== "ready" || !s.lyrics) return undefined;
  if (s.lyrics.synced && s.lyrics.doubt) return "doubt";
  if (card && !s.lyrics.synced && s.lyrics.lines.length > 0) return "plainOnly";
  return undefined;
}

// 配到的是源曲库里的哪一条，写成一行：「晴天 (Live) — 周杰伦 · 4:09」。放在「可能不是这个版本」的悬停说明里。
// 没记下来（老缓存）回空串。
export function matchedLabel(m: MatchedSong | undefined): string {
  if (!m || !m.title) return "";
  const who = m.artists.filter(Boolean).join(" / ");
  const secs = m.durationMs && m.durationMs > 0 ? Math.round(m.durationMs / 1000) : 0;
  const length = secs ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "";
  return [who ? `${m.title} — ${who}` : m.title, length].filter(Boolean).join(" · ");
}
