import assert from "node:assert/strict";
import { test } from "node:test";
import { activate } from "./main.ts";
import type { NowPlaying, PluginContext, Values } from "./deskmate.ts";
import type { Lyrics } from "../model.ts";
import { trackSlot } from "./library.ts";

test("后台排程：按句与倍速加 4ms、最长 5s，媒体/设置/偏移立即重排，旧宿主保留偏移轮询", async () => {
  const original = { timeout: setTimeout, clear: clearTimeout, interval: setInterval, clearInterval };
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  globalThis.setTimeout = ((fn: () => void, ms: number) => { timers.set(++id, { fn, ms }); return id; }) as typeof setTimeout;
  globalThis.clearTimeout = ((key: number) => { timers.delete(key); }) as typeof clearTimeout;
  globalThis.setInterval = ((fn: () => void, ms: number) => { intervals.set(++id, { fn, ms }); return id; }) as typeof setInterval;
  globalThis.clearInterval = ((key: number) => { intervals.delete(key); }) as typeof clearInterval;
  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  try {
    for (const modern of [true, false]) {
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
          ...(modern ? { onChange: (fn: typeof data) => { data = fn; return () => { off++; }; } } : {}),
        },
        cache: { read: async (key: string) => key === trackSlot("a") ? { lyrics, at: Date.now() } : null, write: async () => {} },
        media: {
          now: async () => np,
          onChange: (fn: typeof media) => { media = fn; return () => { off++; }; },
          positionAt: (value: NowPlaying) => value.positionMs,
        },
        widgets: { update: async () => { updates++; } },
        onDispose: (fn: () => void) => { dispose = fn; return () => {}; },
      } as unknown as PluginContext;
      await activate(ctx);
      const delay = () => [...timers.values()][0]?.ms;
      assert.equal(delay(), 1004);
      assert.equal(intervals.size, modern ? 0 : 1);
      if (!modern) assert.equal([...intervals.values()][0]!.ms, 3000);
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
      if (modern) {
        data("unrelated");
        await flush();
        assert.equal(reads, oldReads);
        data("offsets");
      } else [...intervals.values()][0]!.fn();
      await flush();
      assert.equal(delay(), 254, "单曲偏移变化立即推送并重排");
      if (!modern) {
        const u = updates;
        [...intervals.values()][0]!.fn();
        await flush();
        assert.equal(updates, u, "老宿主轮询到偏移没变不重推组件");
      }
      if (modern) {
        offset = 0;
        data(null);
        await flush();
        assert.equal(delay(), 504, "整份数据替换也刷新偏移");
      }
      media({ ...np, positionMs: 20_000 });
      assert.equal(timers.size, 0, "末句之后不唤醒");
      media({ ...np, trackKey: "b", playing: false });
      await flush();
      assert.equal(timers.size, 0, "无歌词不唤醒");
      media(null);
      await flush();
      assert.equal(timers.size, 0);
      dispose();
      assert.equal(intervals.size + timers.size, 0);
      assert.equal(off, modern ? 3 : 2);
    }
  } finally {
    globalThis.setTimeout = original.timeout;
    globalThis.clearTimeout = original.clear;
    globalThis.setInterval = original.interval;
    globalThis.clearInterval = original.clearInterval;
  }
});
