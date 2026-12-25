import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lyrics } from "../model.ts";
import type { CommandContext, NowPlaying } from "./deskmate.ts";
import { cachedLyrics, loadLyrics, readLyrics, saveTrackOffset, songSlot, trackOffset, trackSlot } from "./library.ts";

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

// ---- 下面几条共用：一首歌、几种假的网络 ----

type LoadCtx = Parameters<typeof loadLyrics>[0];
const song = (over: Partial<NowPlaying> = {}): NowPlaying =>
  makeTrack({ trackKey: "t1", title: "测试曲", artist: "歌手", album: "专辑", durationMs: 40_000, ...over });
const syncedBody = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    id: 3,
    trackName: "测试曲",
    artistName: "歌手",
    albumName: "专辑",
    duration: 40,
    syncedLyrics: "[00:01.00]第一句\n[00:10.00]第二句\n[00:20.00]第三句\n[00:38.00]第四句",
    ...over,
  });
const withHttp = (ctx: object, fetch: () => Promise<unknown>, log?: (...a: unknown[]) => void): LoadCtx =>
  ({ ...ctx, http: { fetch }, ...(log ? { log } : {}) }) as unknown as LoadCtx;
const reply = (body: string, status = 200) => async () => ({ status, headers: {}, body });
const offline = async () => {
  throw new Error("ENOTFOUND");
};
const plainLyrics: Lyrics = { source: "lrclib", songId: "9", lines: [{ startMs: 0, endMs: 0, text: "只有字" }], synced: false, wordByWord: false };
const DAY = 24 * 3_600_000;

test("缓存写不进去（配额满、盘满）：查到的歌词照样交回去，记一行日志，不当成没查成", async () => {
  const { ctx } = fakeCtx();
  const full = {
    ...ctx,
    cache: {
      ...ctx.cache,
      write: async () => {
        throw new Error("quota exceeded");
      },
    },
  };
  const logged: string[] = [];
  const got = await loadLyrics(withHttp(full, reply(syncedBody()), (...a) => logged.push(a.join(" "))), song(), ["lrclib"]);
  assert.equal(got?.lines.length, 4);
  assert.ok(logged.some((l) => l.includes("quota exceeded")), logged.join(" | "));
});

test("读回来的缓存逐项检查：不成样子的当没缓存，不把怪东西交给页面", async () => {
  const good = { ...lyrics, lines: [{ startMs: 0, endMs: 1, text: "a", words: [{ text: "a", startMs: 0, endMs: 1 }], translation: "甲" }] };
  assert.deepEqual(readLyrics(good), good);
  assert.deepEqual(readLyrics({ ...good, extra: 1, matched: { title: "T", artists: ["A", 5], album: "B", durationMs: 1000 }, doubt: true }), {
    ...good,
    matched: { title: "T", artists: ["A"], album: "B", durationMs: 1000 },
    doubt: true,
  }, "多出来的字段丢掉，认得的留下");
  const bad: unknown[] = [
    { foo: 1 }, null, "x", [], { ...good, source: "spotify" }, { ...good, songId: 5 }, { ...good, lines: "nope" }, { ...good, synced: "yes" },
    { ...good, wordByWord: undefined }, { ...good, lines: [{ startMs: 0, endMs: 1 }] }, { ...good, lines: [{ startMs: "0", endMs: 1, text: "a" }] },
    { ...good, lines: [{ startMs: 0, endMs: Number.NaN, text: "a" }] }, { ...good, lines: [null] },
    { ...good, lines: [{ startMs: 0, endMs: 1, text: "a", words: [{ text: "a", startMs: 0 }] }] },
    { ...good, lines: [{ startMs: 5000, endMs: 6000, text: "b" }, { startMs: 1000, endMs: 2000, text: "a" }] },
  ];
  for (const v of bad) assert.equal(readLyrics(v), undefined, JSON.stringify(v));

  const { ctx } = fakeCtx({}, { [trackSlot("bad")]: { lyrics: { foo: 1 }, at: Date.now() }, [trackSlot("noat")]: { lyrics } });
  assert.equal(await cachedLyrics(ctx, "bad"), undefined);
  assert.equal(await cachedLyrics(ctx, "noat"), undefined);
});

test("差一档的结果（不带时间轴、可能是另一个版本）留 7 天再查一次；好的歌词永不过期", async () => {
  const now = Date.now();
  const np = song();
  const slot = songSlot(np)!;
  const fresh = fakeCtx({}, { [slot]: { lyrics: plainLyrics, at: now - 6 * DAY } });
  assert.deepEqual(await cachedLyrics(fresh.ctx, np, now), plainLyrics, "7 天内照用");
  const old = fakeCtx({}, { [slot]: { lyrics: plainLyrics, at: now - 8 * DAY } });
  assert.equal(await cachedLyrics(old.ctx, np, now), undefined, "过了 7 天该重查");
  const doubtful = fakeCtx({}, { [slot]: { lyrics: { ...lyrics, doubt: true }, at: now - 8 * DAY } });
  assert.equal(await cachedLyrics(doubtful.ctx, np, now), undefined);
  const solid = fakeCtx({}, { [slot]: { lyrics, at: now - 800 * DAY } });
  assert.deepEqual(await cachedLyrics(solid.ctx, np, now), lyrics);

  // 重查查到更好的：换上
  const better = await loadLyrics(withHttp(old.ctx, reply(syncedBody())), np, ["lrclib"]);
  assert.equal(better?.synced, true);
  assert.equal((old.cacheStore[slot] as { lyrics: Lyrics }).lyrics.synced, true);

  // 重查真的没有：原来那份接着用，并续上 7 天
  const none = fakeCtx({}, { [slot]: { lyrics: plainLyrics, at: now - 8 * DAY } });
  assert.deepEqual(await loadLyrics(withHttp(none.ctx, reply("", 404)), np, ["lrclib"]), plainLyrics);
  assert.deepEqual(await cachedLyrics(none.ctx, np), plainLyrics, "续上了，不用每次都重查");

  // 重查时断网：原来那份照旧交回去、不抛「没查成」，也不续期（下次再试）
  const down = fakeCtx({}, { [slot]: { lyrics: plainLyrics, at: now - 8 * DAY } });
  assert.deepEqual(await loadLyrics(withHttp(down.ctx, offline), np, ["lrclib"]), plainLyrics);
  assert.equal((down.cacheStore[slot] as { at: number }).at, now - 8 * DAY);
  // 主人点的「重新找歌词」断网：要让他知道没查成
  assert.equal(await failure(loadLyrics(withHttp(down.ctx, offline), np, ["lrclib"], { fresh: true })), "LyricsUnreachable");
});

test("配到的是哪一条、可能不是这个版本，跟着歌词一起存进缓存", async () => {
  const { ctx } = fakeCtx();
  const got = await loadLyrics(withHttp(ctx, reply(syncedBody())), song(), ["lrclib"]);
  assert.deepEqual(got?.matched, { title: "测试曲", artists: ["歌手"], album: "专辑", durationMs: 40_000 });
  assert.equal(got?.doubt, undefined);
  assert.deepEqual(await cachedLyrics(ctx, song()), got);

  // 本地是 90 秒的现场版，曲库里只有 40 秒的录音室版：歌词照用，标上 doubt
  const live = song({ trackKey: "t2", title: "测试曲 (Live)", durationMs: 90_000 });
  const other = fakeCtx();
  // /api/get 按歌名歌手精确命中那条录音室版（时长对不上只能当兜底），/api/search 没有别的
  const body = syncedBody();
  const search = async (url: unknown) => ({ status: 200, headers: {}, body: String(url).includes("/api/search") ? "[]" : body });
  const doubtful = await loadLyrics(withHttp(other.ctx, search as () => Promise<unknown>), live, ["lrclib"]);
  assert.equal(doubtful?.lines.length, 4);
  assert.equal(doubtful?.doubt, true);
  assert.equal((await cachedLyrics(other.ctx, live))?.doubt, true);
});

test("设置里把歌词源都关了：不联网、不把「没有」记进缓存", async () => {
  const { ctx, cacheStore } = fakeCtx();
  let asked = 0;
  const http = withHttp(ctx, async () => {
    asked += 1;
    return { status: 404, headers: {}, body: "" };
  });
  assert.equal(await loadLyrics(http, song(), []), null);
  assert.equal(asked, 0);
  assert.deepEqual(Object.keys(cacheStore), []);
});

test("同一个进程里同时写两首：LRU 表不互相盖；超过上限淘汰最久没用的", async () => {
  const { ctx, cacheStore } = fakeCtx();
  // 读 LRU 表慢一拍：不排队的话两路都读到旧表，后写的把先写的那条盖掉
  const slow = {
    ...ctx,
    cache: {
      ...ctx.cache,
      read: async (k: string) => {
        const v = await ctx.cache.read(k);
        if (k === "lru") await new Promise((r) => setTimeout(r, 5));
        return v;
      },
    },
  };
  const a = song({ trackKey: "a", title: "甲" });
  const b = song({ trackKey: "b", title: "乙" });
  const answer = (title: string) => reply(syncedBody({ trackName: title }));
  await Promise.all([loadLyrics(withHttp(slow, answer("甲")), a, ["lrclib"]), loadLyrics(withHttp(slow, answer("乙")), b, ["lrclib"])]);
  assert.deepEqual(Object.keys(cacheStore.lru as object).sort(), [songSlot(a)!, songSlot(b)!].sort());

  // 上限 2 首：第三首进来，最早那首（甲）被淘汰
  await new Promise((r) => setTimeout(r, 3));
  const c = song({ trackKey: "c", title: "丙" });
  await loadLyrics(withHttp(ctx, answer("丙")), c, ["lrclib"], { maxCached: 2 });
  const kept = Object.keys(cacheStore.lru as object);
  assert.equal(kept.length, 2);
  assert.ok(kept.includes(songSlot(c)!));
  assert.equal(Object.keys(cacheStore).filter((k) => k.startsWith("s:")).length, 2, "淘汰的那首连歌词一起删了");
});

test("单曲偏移：刚存的这一首一定留下（trackKey 是纯数字也一样）；调回 0 不占位置；只留 200 首", async () => {
  const many: Record<string, number> = {};
  for (let i = 1; i <= 205; i++) many[`k${i}`] = i;
  const { ctx, dataStore } = fakeCtx({ offsets: many });
  // 对象里长得像整数的键永远排最前：以前「留最后 200 个」会把它当场裁掉
  await saveTrackOffset(ctx, "123", 5);
  assert.equal(await trackOffset(ctx, "123"), 5);
  assert.equal(Object.keys(dataStore.offsets as object).length, 200);
  assert.equal(await trackOffset(ctx, "k205"), 205, "最近存的留着");
  assert.equal(await trackOffset(ctx, "k1"), 0, "最早的让出位置");

  await saveTrackOffset(ctx, "123", 0);
  assert.equal("123" in (dataStore.offsets as object), false, "调回 0 就删掉");
  await saveTrackOffset(ctx, "bad", Number.NaN);
  assert.equal("bad" in (dataStore.offsets as object), false);

  // 存盘里混进了不是数的：读出来当 0，下次存的时候清掉
  const dirty = fakeCtx({ offsets: { a: "300", b: 200, c: null } });
  assert.equal(await trackOffset(dirty.ctx, "a"), 0);
  await saveTrackOffset(dirty.ctx, "d", 100);
  assert.deepEqual(dirty.dataStore.offsets, { b: 200, d: 100 });

  // 连点几下：按点的先后落盘，最后一下算数
  const quick = fakeCtx();
  await Promise.all([saveTrackOffset(quick.ctx, "q", 100), saveTrackOffset(quick.ctx, "q", 200), saveTrackOffset(quick.ctx, "q", 300)]);
  assert.equal(await trackOffset(quick.ctx, "q"), 300);
});
