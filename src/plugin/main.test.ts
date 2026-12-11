import assert from "node:assert/strict";
import { test } from "node:test";
import { activate } from "./main.ts";
import type { BackendContext, NowPlaying, Values } from "./deskmate.ts";
import type { Lyrics } from "../model.ts";
import { songSlot, trackSlot } from "./library.ts";

test("后台排程：按句与倍速加 4ms、最长 5s，媒体/设置/偏移立即重排", async () => {
  const original = { timeout: setTimeout, clear: clearTimeout };
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  globalThis.setTimeout = ((fn: () => void, ms: number) => { timers.set(++id, { fn, ms }); return id; }) as typeof setTimeout;
  globalThis.clearTimeout = ((key: number) => { timers.delete(key); }) as typeof clearTimeout;
  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  try {
    let media!: (np: NowPlaying | null) => void;
    let settings!: (values: Values) => void;
    let data!: (key: string | null) => void;
    let dispose!: () => void;
    let offset = 0;
    let reads = 0;
    let updates = 0;
    let off = 0;
    const np: NowPlaying = {
      trackKey: "a", title: "", artist: "", positionMs: 1000, atMs: 0, rate: 2, playing: true, player: "test",
    };
    const lyrics: Lyrics = {
      source: "qq", songId: "a", synced: true, wordByWord: false,
      lines: [0, 3000, 20_000].map(startMs => ({ startMs, endMs: startMs + 1000, text: "歌词" })),
    };
    const ctx = {
      settings: { get: () => ({}), onChange: (fn: typeof settings) => { settings = fn; return () => { off++; }; } },
      data: {
        read: async (key: string) => { if (key === "offsets") { reads++; return { a: offset }; } return null; },
        onChange: (fn: typeof data) => { data = fn; return () => { off++; }; },
      },
      cache: { read: async (key: string) => key === trackSlot("a") ? { lyrics, at: Date.now() } : null, write: async () => {} },
      media: {
        now: async () => np,
        onChange: (fn: typeof media) => { media = fn; return () => { off++; }; },
        positionAt: (value: NowPlaying) => value.positionMs,
      },
      widgets: { update: async () => { updates++; } },
      handle: () => () => { off++; },
      onDispose: (fn: () => void) => { dispose = fn; return () => {}; },
    } as unknown as BackendContext;
    await activate(ctx);
    const delay = () => [...timers.values()][0]?.ms;
    assert.equal(delay(), 1004);
    media({ ...np, positionMs: 3000, rate: 1 });
    assert.equal(delay(), 5000, "长间隔封顶");
    const [timerId, timer] = [...timers][0]!;
    timers.delete(timerId);
    const before = updates;
    timer.fn();
    assert.equal(updates, before, "同一句不重复推送，但继续排程");
    assert.equal(delay(), 5000);
    media({ ...np, positionMs: 3000, playing: false });
    assert.equal(timers.size, 0);
    media(np);
    settings({ offset: 1 });
    assert.equal(delay(), 504, "设置变化立即重算偏移");
    offset = 500;
    const oldReads = reads;
    data("unrelated");
    await flush();
    assert.equal(reads, oldReads);
    data("offsets");
    await flush();
    assert.equal(delay(), 254, "单曲偏移变化立即推送并重排");
    offset = 0;
    data(null);
    await flush();
    assert.equal(delay(), 504, "整份数据替换也刷新偏移");
    media({ ...np, positionMs: 20_000 });
    assert.equal(timers.size, 0, "末句之后不唤醒");
    media({ ...np, trackKey: "b", playing: false });
    await flush();
    assert.equal(timers.size, 0, "无歌词不唤醒");
    media(null);
    await flush();
    assert.equal(timers.size, 0);
    dispose();
    assert.equal(timers.size, 0);
    assert.equal(off, 4);
  } finally {
    globalThis.setTimeout = original.timeout;
    globalThis.clearTimeout = original.clear;
  }
});

test("手动重查通过后台 HTTP 跳过旧缓存，只为当前曲目查词", async () => {
  const track: NowPlaying = {
    trackKey: "billie-jean",
    title: "Billie Jean",
    artist: "Michael Jackson",
    durationMs: 294_000,
    positionMs: 0,
    atMs: 0,
    rate: 0,
    playing: false,
    player: "test",
  };
  const slot = songSlot(track)!;
  const cache = new Map<string, unknown>([[slot, { lyrics: null, at: Date.now() }]]);
  const handlers = new Map<string, (params: unknown) => unknown>();
  const requests: string[] = [];
  let dispose!: () => void;
  const off = () => {};
  const ctx = {
    settings: {
      get: () => ({ sourceQq: false, sourceNetease: false }),
      onChange: () => off,
    },
    data: { read: async () => null, onChange: () => off },
    cache: {
      read: async (key: string) => cache.get(key),
      write: async (key: string, value: unknown) => { cache.set(key, value); },
    },
    media: { now: async () => track, onChange: () => off, positionAt: () => 0 },
    http: {
      fetch: async (url: string) => {
        requests.push(url);
        return {
          status: 200,
          headers: {},
          url,
          body: JSON.stringify({
            id: 42, trackName: track.title, artistName: track.artist, duration: 294,
            syncedLyrics: "[00:01.00]first line\n[00:05.00]second line\n[00:09.00]third line",
          }),
        };
      },
    },
    widgets: { update: async () => {} },
    handle: (method: string, fn: (params: unknown) => unknown) => {
      handlers.set(method, fn);
      return () => { handlers.delete(method); };
    },
    onDispose: (fn: () => void) => { dispose = fn; return off; },
  } as unknown as BackendContext;
  await activate(ctx);
  const refresh = handlers.get("refreshLyrics");
  assert.ok(refresh);
  try {
    assert.equal(await refresh({ trackKey: track.trackKey }), null);
    assert.equal(await refresh("previous-track"), null);
    assert.deepEqual(requests, [], "初次读缓存和无效重查都不发请求");

    const result = await refresh(track.trackKey) as Lyrics | null;
    assert.equal(result?.songId, "42");
    assert.equal(result?.lines[0]?.text, "first line");
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0]!).hostname, "lrclib.net");
    assert.deepEqual((cache.get(slot) as { lyrics: Lyrics }).lyrics, result);
  } finally {
    dispose();
  }
  assert.equal(handlers.has("refreshLyrics"), false);
});
