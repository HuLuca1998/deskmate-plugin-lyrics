import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lyrics } from "../model.ts";
import type { CommandContext, NowPlaying, Values } from "./deskmate.ts";
import { songSlot } from "./library.ts";
import { commands } from "./main.ts";

// 假的命令 ctx：正在播放、data、cache、组件、网络都记在 world 里，每次 make() 一份新的 ctx（像宿主每条命令给的那样）
function world(track: NowPlaying | null) {
  const w = {
    np: track,
    settings: { sourceQq: false, sourceNetease: false } as Values,
    data: new Map<string, unknown>(),
    cache: new Map<string, unknown>(),
    updates: [] as [string, Record<string, unknown> | null][],
    requests: [] as string[],
    // 网络请求回之前先等它（测「查的时候换歌了」）
    gate: undefined as Promise<void> | undefined,
    // 断网：请求一律抛错
    offline: false,
    make(signal = new AbortController().signal): CommandContext {
      return {
        id: "lyrics",
        apiVersion: "3.0.0",
        dataDir: "/tmp/d",
        cacheDir: "/tmp/c",
        mode: "test",
        signal,
        log: () => {},
        settings: { get: () => w.settings },
        data: { read: async (k) => w.data.get(k) ?? null, write: async (k, v) => void w.data.set(k, v) },
        cache: {
          read: async (k) => w.cache.get(k) ?? null,
          write: async (k, v) => void (v === null ? w.cache.delete(k) : w.cache.set(k, v)),
          clear: async () => w.cache.clear(),
        },
        widgets: {
          update: async (id, view) => {
            w.updates.push([id, view]);
          },
        },
        media: {
          now: async () => w.np,
          positionAt: (np) => np.positionMs,
        },
        http: {
          fetch: async (url) => {
            w.requests.push(url);
            await w.gate;
            if (w.offline) throw new Error("ENOTFOUND");
            const t = w.np ?? track;
            return {
              status: 200,
              headers: {},
              url,
              body: JSON.stringify({
                id: 42,
                trackName: t?.title,
                artistName: t?.artist,
                duration: 294,
                syncedLyrics: "[00:01.00]first line\n[00:05.00]second line\n[00:09.00]third line",
              }),
            };
          },
        },
      };
    },
  };
  return w;
}

const track = (over: Partial<NowPlaying> = {}): NowPlaying => ({
  trackKey: "billie-jean",
  title: "Billie Jean",
  artist: "Michael Jackson",
  durationMs: 294_000,
  positionMs: 6000,
  atMs: Date.now(),
  rate: 1,
  playing: true,
  player: "test",
  ...over,
});

const lyrics: Lyrics = {
  source: "qq",
  songId: "a",
  synced: true,
  wordByWord: false,
  lines: [1000, 5000, 9000].map((startMs, i) => ({ startMs, endMs: startMs + 1000, text: `第${i + 1}句` })),
};

const run = (name: string, ctx: CommandContext, params: unknown = null) => {
  const fn = commands[name];
  assert.ok(fn, name);
  return fn(params, ctx);
};

test("widgets：有缓存就一次交整首给两个组件；同一首暂停、拖进度不再交；偏移变了、换歌、没在放再交", async () => {
  const np = track({ trackKey: "w1" });
  const w = world(np);
  w.cache.set(songSlot(np)!, { lyrics, at: Date.now() });
  await run("widgets", w.make());
  assert.deepEqual(
    w.updates.map(([id]) => id),
    ["two-lines", "transparent-lyrics"],
  );
  const [player, transparent] = w.updates.map(([, v]) => v as Record<string, unknown>);
  assert.equal(player?.controls, true);
  assert.equal(transparent?.transparent, true);
  assert.equal(player?.trackKey, "w1");
  assert.ok(Math.abs((player?.positionMs as number) - 6000) < 200, "真实进度（不加偏移）");
  assert.deepEqual(
    (player?.lines as { text: string }[]).map((l) => l.text),
    ["Billie Jean — Michael Jackson", "第1句", "第2句", "第3句"],
  );
  assert.deepEqual(w.requests, [], "有缓存不联网");

  w.updates.length = 0;
  w.np = { ...np, playing: false, rate: 0, positionMs: 7000 };
  await run("widgets", w.make());
  w.np = { ...np, positionMs: 100_000 };
  await run("widgets", w.make());
  assert.equal(w.updates.length, 0, "暂停、拖进度：Deskmate 按 trackKey 跟实时进度，不用再交");

  w.data.set("offsets", { w1: 500 });
  await run("widgets", w.make());
  assert.equal(w.updates.length, 2, "这一首的偏移变了要重交");
  const shifted = (w.updates[0]?.[1]?.lines as { startMs: number }[]).map((l) => l.startMs);
  assert.deepEqual(shifted, [0, 500, 4500, 8500]);

  w.updates.length = 0;
  w.settings = { ...w.settings, offset: 1 };
  await run("widgets", w.make());
  assert.equal(w.updates.length, 2, "整体偏移变了也重交");

  w.updates.length = 0;
  w.np = null;
  await run("widgets", w.make());
  assert.deepEqual(w.updates[0], ["two-lines", null]);
  assert.equal((w.updates[1]?.[1] as { line: { text: string } }).line.text, "", "透明歌词交空的透明态");
});

test("widgets：没缓存先交歌名再联网查，查到写缓存再交整首；查的时候换歌了不交旧的", async () => {
  const np = track({ trackKey: "w2" });
  const w = world(np);
  await run("widgets", w.make());
  assert.equal(w.requests.length > 0, true);
  assert.equal(w.updates.length, 4);
  assert.equal((w.updates[0]?.[1] as { lines?: unknown }).lines, undefined, "先交只有歌名的");
  assert.equal((w.updates[0]?.[1] as { line: { text: string } }).line.text, "Billie Jean — Michael Jackson");
  assert.equal((w.updates[2]?.[1] as { lines: unknown[] }).lines.length, 4);
  assert.ok((w.cache.get(songSlot(np)!) as { lyrics: Lyrics }).lyrics);

  const other = world(track({ trackKey: "w3", title: "Beat It" }));
  let open!: () => void;
  other.gate = new Promise((r) => {
    open = r;
  });
  const pending = run("widgets", other.make());
  await new Promise((r) => setTimeout(r, 5));
  other.np = track({ trackKey: "w4", title: "Thriller" });
  open();
  await pending;
  assert.equal(other.updates.length, 2, "只交了先前那份歌名，旧歌的歌词不交");
});

test("lyrics：先看缓存；已经换歌回 null；同时要同一首只联网一次", async () => {
  const np = track({ trackKey: "l1" });
  const w = world(np);
  w.cache.set(songSlot(np)!, { lyrics, at: Date.now() });
  assert.deepEqual(await run("lyrics", w.make(), { trackKey: "l1" }), lyrics);
  assert.equal(await run("lyrics", w.make(), { trackKey: "previous" }), null);
  assert.deepEqual(w.requests, []);
  assert.equal(w.updates.length, 0, "页面要歌词不动组件");

  const fresh = world(track({ trackKey: "l2" }));
  const [a, b] = (await Promise.all([run("lyrics", fresh.make()), run("widgets", fresh.make())])) as [Lyrics, null];
  assert.equal(a.songId, "42");
  assert.equal(b, null);
  const searches = fresh.requests.filter((u) => new URL(u).pathname === "/api/get");
  assert.equal(searches.length, new Set(searches).size, "同一首同一时间只查一份");
});

test("lyrics fresh：跳过缓存重查、写回缓存，并让组件换上新找到的", async () => {
  const np = track({ trackKey: "f1" });
  const w = world(np);
  const slot = songSlot(np)!;
  w.cache.set(slot, { lyrics: null, at: Date.now() });
  assert.equal(await run("lyrics", w.make()), null, "查过没有（30 分钟内）就不联网");
  assert.deepEqual(w.requests, []);
  const result = (await run("lyrics", w.make(), { trackKey: "f1", fresh: true })) as Lyrics;
  assert.equal(result.lines[0]?.text, "first line");
  assert.equal(new URL(w.requests[0]!).hostname, "lrclib.net");
  assert.deepEqual((w.cache.get(slot) as { lyrics: Lyrics }).lyrics, result);
  assert.equal((w.updates.at(-1)?.[1] as { lines: unknown[] }).lines.length, 4);
});

test("断网时几路同时等同一首：只查一遍、各自收到「没查成」，不是每一路再把歌词源问一遍", async () => {
  const single = world(track({ trackKey: "o1" }));
  single.offline = true;
  await assert.rejects(run("lyrics", single.make()));
  const once = single.requests.length;
  assert.ok(once > 0);

  const w = world(track({ trackKey: "o2" }));
  w.offline = true;
  const results = await Promise.allSettled([run("lyrics", w.make()), run("lyrics", w.make()), run("lyrics", w.make())]);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected", "rejected"]);
  assert.deepEqual(results.map((r) => (r as PromiseRejectedResult).reason.name), ["LyricsUnreachable", "LyricsUnreachable", "LyricsUnreachable"]);
  assert.equal(w.requests.length, once, "三路共用那一次查找");
});

test("别的调用那次被取消了：还在等的这一路自己再查，不跟着失败", async () => {
  const w = world(track({ trackKey: "o3" }));
  let open!: () => void;
  w.gate = new Promise((r) => {
    open = r;
  });
  const first = new AbortController();
  const a = run("lyrics", w.make(first.signal));
  await new Promise((r) => setTimeout(r, 5));
  const b = run("lyrics", w.make());
  first.abort();
  open();
  await assert.rejects(a);
  assert.equal(((await b) as Lyrics).songId, "42");
});

test("页面查到了组件之前没查成的那首：组件也换上", async () => {
  const w = world(track({ trackKey: "o4" }));
  const got = (await run("lyrics", w.make(), { trackKey: "o4" })) as Lyrics;
  assert.equal(got.songId, "42");
  assert.deepEqual(w.updates.map(([id]) => id), ["two-lines", "transparent-lyrics"]);
  assert.equal((w.updates[0]?.[1] as { lines: unknown[] }).lines.length, 4);
});
