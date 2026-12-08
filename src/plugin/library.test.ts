import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lyrics } from "../model.ts";
import type { NowPlaying, PluginContext } from "./deskmate.ts";
import { cachedLyrics, saveTrackOffset, songSlot, trackOffset, trackSlot, waitLyrics } from "./library.ts";

const CACHE_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function fakeCtx(
  initialData: Record<string, unknown> = {},
  initialCache: Record<string, unknown> = {},
  opts: { withCache?: boolean } = {},
): { ctx: PluginContext; dataStore: Record<string, unknown>; cacheStore: Record<string, unknown> } {
  const dataStore: Record<string, unknown> = { ...initialData };
  const cacheStore: Record<string, unknown> = { ...initialCache };
  const ctx = {
    data: {
      get: async () => dataStore,
      save: async (v: Record<string, unknown>) => {
        Object.assign(dataStore, v);
      },
      read: async (k: string) => dataStore[k] ?? null,
      write: async (k: string, v: unknown) => {
        if (v === null) delete dataStore[k];
        else dataStore[k] = v;
      },
    },
    ...(opts.withCache !== false
      ? {
          cache: {
            get: async () => cacheStore,
            save: async (v: Record<string, unknown>) => {
              Object.assign(cacheStore, v);
            },
            read: async (k: string) => cacheStore[k] ?? null,
            write: async (k: string, v: unknown) => {
              assert.match(k, CACHE_KEY_RE, `ctx.cache key 非法: ${k}`);
              if (v === null) delete cacheStore[k];
              else cacheStore[k] = v;
            },
            clear: async () => {
              for (const k of Object.keys(cacheStore)) delete cacheStore[k];
            },
            onCleared: () => () => {},
          },
        }
      : {}),
  } as unknown as PluginContext;
  return { ctx, dataStore, cacheStore };
}

const lyrics: Lyrics = {
  source: "qq",
  songId: "1",
  lines: [{ startMs: 0, endMs: 1, text: "a" }],
  synced: true,
  wordByWord: false,
};

function makeTrack(over: Partial<NowPlaying>): NowPlaying {
  return {
    trackKey: "apple:1",
    title: "晴天",
    artist: "周杰伦",
    durationMs: 269_000,
    positionMs: 0,
    atMs: 0,
    rate: 1,
    playing: true,
    player: "com.apple.Music",
    ...over,
  };
}

test("独立 ctx.cache：有歌词的一直算；「没有」过了 30 分钟就当没查过；命中续期 LRU", async () => {
  const now = 1_000_000_000;
  const oldAt = now - 99 * 3_600_000;
  const { ctx, cacheStore } = fakeCtx(
    {},
    {
      [trackSlot("a")]: { lyrics, at: oldAt },
      [trackSlot("b")]: { lyrics: null, at: now - 60_000 },
      [trackSlot("c")]: { lyrics: null, at: now - 31 * 60_000 },
      lru: { [trackSlot("a")]: oldAt },
    },
  );
  assert.deepEqual(await cachedLyrics(ctx, "a", now), lyrics);
  assert.equal(await cachedLyrics(ctx, "b", now), null);
  assert.equal(await cachedLyrics(ctx, "c", now), undefined, "过期的「没有」要重查");
  assert.equal(await cachedLyrics(ctx, "z", now), undefined);
  // 等待异步 touchLru 写完
  await new Promise((r) => setTimeout(r, 15));
  assert.equal((cacheStore.lru as Record<string, number>)[trackSlot("a")], now, "命中应刷新 LRU 时间");
});

test("跨播放器同一首歌命中同一个规范槽位，且键名严格合法", async () => {
  const apple = makeTrack({ trackKey: "com.apple.Music\n晴天\n周杰伦", player: "com.apple.Music", durationMs: 269_000 });
  const netease = makeTrack({
    trackKey: "com.netease.163music\n晴天\n周杰伦",
    player: "com.netease.163music",
    title: "  晴天 ",
    artist: "周杰伦",
    durationMs: 270_500,
  });
  const slot = songSlot(apple);
  assert.ok(slot && CACHE_KEY_RE.test(slot));
  assert.equal(slot, songSlot(netease));

  const { ctx } = fakeCtx({}, { [slot]: { lyrics, at: Date.now() } });
  assert.deepEqual(await cachedLyrics(ctx, netease), lyrics);
});

test("旧版 data.json('lyrics') 首次读取自动迁移到 ctx.cache 并释放 data.json", async () => {
  const now = 1_000_000_000;
  const { ctx, dataStore, cacheStore } = fakeCtx({
    lyrics: { oldTrack: { lyrics, at: now - 5_000 } },
    offsets: { oldTrack: 250 },
  });
  assert.deepEqual(await cachedLyrics(ctx, "oldTrack", now), lyrics);
  assert.equal(dataStore.lyrics, undefined, "旧版 data.lyrics 应已清理");
  assert.deepEqual(dataStore.offsets, { oldTrack: 250 }, "用户单曲偏移应完好保留");
  assert.ok(cacheStore[trackSlot("oldTrack")], "已迁移进 ctx.cache");
});

test("页面等后台查完：按 TrackRef 写入隔离缓存后立刻返回；等不到回 null", async () => {
  const { ctx } = fakeCtx();
  const track = makeTrack({ trackKey: "k" });
  const slot = songSlot(track)!;
  setTimeout(() => void ctx.cache!.write(slot, { lyrics, at: Date.now() }), 30);
  assert.deepEqual(await waitLyrics(ctx, track, { everyMs: 10, timeoutMs: 1000 }), lyrics);
  assert.equal(await waitLyrics(ctx, "nope", { everyMs: 10, timeoutMs: 40 }), null);
});

test("这一首的偏移存在 data.json，清空 ctx.cache 后偏移不受影响", async () => {
  const { ctx } = fakeCtx({}, { [trackSlot("k")]: { lyrics, at: Date.now() } });
  await saveTrackOffset(ctx, "k", 300);
  await ctx.cache!.clear();
  assert.equal(await trackOffset(ctx, "k"), 300);
  assert.equal(await cachedLyrics(ctx, "k"), undefined);
});

function eventCache() {
  const { ctx, cacheStore } = fakeCtx();
  const listeners = new Set<(key: string | null) => void>();
  ctx.cache!.onChange = (fn) => {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  };
  return { ctx, cacheStore, listeners, emit: (key: string | null) => {
    for (const fn of listeners) fn(key);
  } };
}

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

test("缓存事件：首次命中不等待，过滤无关键，支持两种槽位和整份替换，完成即退订", async () => {
  for (const kind of ["song", "track", "replace", "miss", "initial"] as const) {
    const { ctx, cacheStore, listeners, emit } = eventCache();
    const track = makeTrack({ trackKey: "events" });
    const slot = kind === "track" ? trackSlot(track.trackKey) : songSlot(track)!;
    const value = kind === "miss" ? null : lyrics;
    if (kind === "initial") cacheStore[slot] = { lyrics: value, at: Date.now() };
    let settled = false;
    const pending = waitLyrics(ctx, track, { timeoutMs: 200 }).then(v => { settled = true; return v; });
    await flush();
    if (kind !== "initial") {
      cacheStore[slot] = { lyrics: value, at: Date.now() };
      emit("lru");
      await flush();
      assert.equal(settled, false, "无关键不触发重读");
      emit(kind === "replace" ? null : slot);
    }
    assert.deepEqual(await pending, value);
    assert.equal(listeners.size, 0);
  }
});

test("缓存事件：取消、预先取消、超时和读失败均结束等待并退订", async () => {
  for (const mode of ["abort", "preabort", "timeout", "error"] as const) {
    const { ctx, listeners } = eventCache();
    const ac = new AbortController();
    if (mode === "preabort") ac.abort();
    if (mode === "error") ctx.cache!.read = async () => { throw new Error("read failed"); };
    const pending = waitLyrics(ctx, "none", { signal: ac.signal, timeoutMs: 15 });
    if (mode === "abort") ac.abort();
    if (mode === "timeout") assert.equal(await pending, null);
    else await assert.rejects(pending);
    assert.equal(listeners.size, 0);
  }
});

test("缓存事件：初读过程中有写入，完成初读后再次读取，不漏掉通知", async () => {
  const { ctx, cacheStore, listeners, emit } = eventCache();
  const slot = trackSlot("race");
  const read = ctx.cache!.read;
  let release: (() => void) | undefined;
  let first = true;
  ctx.cache!.read = async (key) => {
    if (key === slot && first) {
      first = false;
      await new Promise<void>(resolve => { release = resolve; });
      return null;
    }
    return read(key);
  };
  const pending = waitLyrics(ctx, "race", { timeoutMs: 200 });
  await flush();
  assert.ok(release);
  cacheStore[slot] = { lyrics, at: Date.now() };
  emit(slot);
  release();
  assert.deepEqual(await pending, lyrics);
  assert.equal(listeners.size, 0);
});
