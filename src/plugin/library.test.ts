import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lyrics } from "../model.ts";
import type { PluginContext } from "./deskmate.ts";
import { cachedLyrics, saveTrackOffset, trackOffset, waitLyrics } from "./library.ts";

// 只有 data 的假 ctx：按键读写，和 Deskmate 插件接口 1.1 一样
function fakeCtx(initial: Record<string, unknown> = {}): PluginContext {
  const store: Record<string, unknown> = { ...initial };
  return {
    data: {
      get: async () => store,
      save: async (v: Record<string, unknown>) => {
        Object.assign(store, v);
      },
      read: async (k: string) => store[k] ?? null,
      write: async (k: string, v: unknown) => {
        if (v === null) delete store[k];
        else store[k] = v;
      },
    },
  } as unknown as PluginContext;
}

const lyrics: Lyrics = { source: "qq", songId: "1", lines: [{ startMs: 0, endMs: 1, text: "a" }], synced: true, wordByWord: false };

test("缓存：有歌词的一直算；「没有」过了 30 分钟就当没查过", async () => {
  const now = 1_000_000_000;
  const ctx = fakeCtx({ lyrics: { a: { lyrics, at: now - 99 * 3_600_000 }, b: { lyrics: null, at: now - 60_000 }, c: { lyrics: null, at: now - 31 * 60_000 } } });
  assert.deepEqual(await cachedLyrics(ctx, "a", now), lyrics);
  assert.equal(await cachedLyrics(ctx, "b", now), null);
  assert.equal(await cachedLyrics(ctx, "c", now), undefined, "过期的「没有」要重查");
  assert.equal(await cachedLyrics(ctx, "z", now), undefined);
});

test("页面等后台查完：缓存里出现了就返回；等不到回 null", async () => {
  const ctx = fakeCtx();
  setTimeout(() => void ctx.data.write("lyrics", { k: { lyrics, at: Date.now() } }), 30);
  assert.deepEqual(await waitLyrics(ctx, "k", { everyMs: 10, timeoutMs: 1000 }), lyrics);
  assert.equal(await waitLyrics(ctx, "nope", { everyMs: 10, timeoutMs: 40 }), null);
});

test("这一首的偏移：存了读得回，只动 offsets 这个键", async () => {
  const ctx = fakeCtx({ lyrics: { x: 1 } });
  await saveTrackOffset(ctx, "k", 300);
  assert.equal(await trackOffset(ctx, "k"), 300);
  assert.equal(await trackOffset(ctx, "other"), 0);
  assert.deepEqual(await ctx.data.read("lyrics"), { x: 1 }, "歌词缓存没被动");
});
