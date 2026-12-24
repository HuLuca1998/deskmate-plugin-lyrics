import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lyrics } from "../model.ts";
import type { CommandContext, NowPlaying } from "./deskmate.ts";
import { cachedLyrics, loadLyrics, saveTrackOffset, songSlot, trackOffset, trackSlot } from "./library.ts";

const CACHE_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function fakeCtx(
  initialData: Record<string, unknown> = {},
  initialCache: Record<string, unknown> = {},
) {
  const dataStore: Record<string, unknown> = { ...initialData };
  const cacheStore: Record<string, unknown> = { ...initialCache };
  const ctx = {
    data: {
      read: async (k: string) => dataStore[k] ?? null,
      write: async (k: string, v: unknown) => {
        if (v === null) delete dataStore[k];
        else dataStore[k] = v;
      },
    },
    cache: {
      read: async (k: string) => cacheStore[k] ?? null,
      write: async (k: string, v: unknown) => {
        assert.match(k, CACHE_KEY_RE, `ctx.cache key 非法: ${k}`);
        if (v === null) delete cacheStore[k];
        else cacheStore[k] = v;
      },
      clear: async () => {
        for (const k of Object.keys(cacheStore)) delete cacheStore[k];
      },
    },
  } satisfies Pick<CommandContext, "data" | "cache">;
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
  assert.equal((cacheStore.lru as Record<string, number>)[trackSlot("a")], now, "命中应刷新 LRU 时间，且回之前就写完");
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

test("这一首的偏移存在 data.json，清空 ctx.cache 后偏移不受影响", async () => {
  const { ctx } = fakeCtx({}, { [trackSlot("k")]: { lyrics, at: Date.now() } });
  await saveTrackOffset(ctx, "k", 300);
  await ctx.cache.clear();
  assert.equal(await trackOffset(ctx, "k"), 300);
  assert.equal(await cachedLyrics(ctx, "k"), undefined);
});

/** 这个 promise 抛的错叫什么名字；没抛回 undefined */
const failure = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: unknown) => (e as { name?: string }).name,
  );

test("歌词源没问成（断网）：抛 LyricsUnreachable、不写缓存，下次照样去查；对面明说没有才记成查无", async () => {
  const playing = { trackKey: "k1", title: "测试曲", artist: "歌手", playing: true } as unknown as NowPlaying;
  const { ctx, cacheStore } = fakeCtx();
  let asked = 0;
  const offline = {
    ...ctx,
    http: {
      fetch: async () => {
        asked += 1;
        throw new Error("ENOTFOUND");
      },
    },
  } as unknown as Pick<CommandContext, "data" | "cache" | "http">;
  assert.equal(await failure(loadLyrics(offline, playing, ["lrclib"])), "LyricsUnreachable");
  assert.equal(await cachedLyrics(ctx, playing), undefined, "没写「查无」的缓存");
  const before = asked;
  assert.equal(await failure(loadLyrics(offline, playing, ["lrclib"])), "LyricsUnreachable");
  assert.ok(asked > before, "第二次照样去查");

  const none = {
    ...ctx,
    http: { fetch: async () => ({ status: 404, headers: {}, body: "" }) },
  } as unknown as Pick<CommandContext, "data" | "cache" | "http">;
  assert.equal(await loadLyrics(none, playing, ["lrclib"]), null);
  assert.equal(await cachedLyrics(ctx, playing), null, "真的查无才记下来");
  assert.ok(Object.keys(cacheStore).length > 0);
});

test("重新找歌词这次没查到：原来那份好的留着并交回去，不拿「没有」盖掉它", async () => {
  const playing = {
    trackKey: "k9",
    title: "测试曲",
    artist: "歌手",
    album: "专辑",
    durationMs: 40_000,
    playing: true,
  } as unknown as NowPlaying;
  const { ctx } = fakeCtx();
  const good = {
    ...ctx,
    http: {
      fetch: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          id: 3,
          trackName: "测试曲",
          artistName: "歌手",
          albumName: "专辑",
          duration: 40,
          syncedLyrics: "[00:01.00]第一句\n[00:10.00]第二句\n[00:20.00]第三句\n[00:38.00]第四句",
        }),
      }),
    },
  } as unknown as Pick<CommandContext, "data" | "cache" | "http">;
  const first = await loadLyrics(good, playing, ["lrclib"]);
  assert.ok(first && first.lines.length > 0);
  const none = { ...ctx, http: { fetch: async () => ({ status: 404, headers: {}, body: "" }) } } as unknown as Pick<
    CommandContext,
    "data" | "cache" | "http"
  >;
  const again = await loadLyrics(none, playing, ["lrclib"], { fresh: true });
  assert.deepEqual(again, first, "交回原来那份");
  assert.deepEqual(await cachedLyrics(ctx, playing), first, "缓存里还是原来那份");
});
