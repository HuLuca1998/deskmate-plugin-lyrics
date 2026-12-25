import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lyrics } from "../model.ts";
import type { NowPlaying, PageContext, Values } from "../plugin/deskmate.ts";
import { songSlot } from "../plugin/library.ts";
import { matchedLabel, noteKey, RETRY_DELAYS_MS, sameLyrics, Session } from "./session.ts";

const lyricsOf = (songId: string, n = 3): Lyrics => ({
  source: "qq",
  songId,
  synced: true,
  wordByWord: false,
  lines: Array.from({ length: n }, (_, i) => ({ startMs: (i + 1) * 1000, endMs: (i + 2) * 1000, text: `第${i + 1}句` })),
});

const song = (over: Partial<NowPlaying> = {}): NowPlaying => ({
  trackKey: "k1",
  title: "晴天",
  artist: "周杰伦",
  durationMs: 269_000,
  positionMs: 0,
  atMs: 0,
  rate: 1,
  playing: true,
  player: "test",
  ...over,
});

type Call = { resolve(v: Lyrics | null): void; reject(e: Error): void; params: { trackKey: string; fresh: boolean } };

// 假的页面 ctx：正在播放、data、cache、命令调用都攥在测试手里
function world(np: NowPlaying | null = song()) {
  const w = {
    np,
    available: true,
    visible: true,
    data: new Map<string, unknown>(),
    cache: new Map<string, unknown>(),
    calls: [] as Call[],
    commands: [] as string[],
    writes: 0,
    failWrite: false,
    media: undefined as ((np: NowPlaying | null, available: boolean) => void) | undefined,
    dataChanged: undefined as ((key: string | null) => void) | undefined,
    cacheChanged: undefined as ((key: string | null) => void) | undefined,
    cleared: undefined as (() => void) | undefined,
    visibility: undefined as ((visible: boolean) => void) | undefined,
    settings: undefined as ((v: Values) => void) | undefined,
    ctx: undefined as unknown as PageContext,
  };
  const off = () => {};
  w.ctx = {
    id: "lyrics",
    apiVersion: "3.0.0",
    settings: { get: () => ({}), set: async () => ({}), onChange: (fn) => ((w.settings = fn), off) },
    data: {
      read: async (k) => w.data.get(k) ?? null,
      write: async (k, v) => {
        w.writes += 1;
        if (w.failWrite) throw new Error("disk full");
        w.data.set(k, v);
      },
      onChange: (fn) => ((w.dataChanged = fn), off),
    },
    cache: {
      read: async (k) => w.cache.get(k) ?? null,
      write: async (k, v) => void w.cache.set(k, v),
      onChange: (fn) => ((w.cacheChanged = fn), off),
      onCleared: (fn) => ((w.cleared = fn), off),
    },
    media: {
      now: async () => {
        if (!w.available) throw new Error("media unavailable");
        return w.np;
      },
      onChange: (fn) => ((w.media = fn), off),
      control: async () => {},
      seek: async () => {},
      positionAt: (p) => p.positionMs,
    },
    desktop: { open: async () => {}, close: async () => {} },
    call: ((command: string, params: Call["params"]) => {
      w.commands.push(command);
      if (command !== "lyrics") return Promise.resolve(null);
      return new Promise<Lyrics | null>((resolve, reject) => w.calls.push({ resolve, reject, params }));
    }) as PageContext["call"],
    theme: () => undefined,
    onTheme: () => off,
    ui: { visible: () => w.visible, onVisibility: (fn) => ((w.visibility = fn), off), frame: () => undefined, onFrame: () => off },
  };
  return w;
}

// 让排着的微任务、0 延时的定时器都跑完
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
declare function setImmediate(fn: (value?: unknown) => void): unknown;

async function started(w: ReturnType<typeof world>): Promise<Session> {
  const s = await Session.start(async () => w.ctx);
  await settle();
  return s;
}

test("连上就返回，不等歌词：命令一直不回，页面也已经拿到正在播放、处在「正在找歌词」", async () => {
  const w = world();
  const s = await Promise.race([Session.start(async () => w.ctx), new Promise<"hung">((r) => setTimeout(() => r("hung"), 300))]);
  assert.notEqual(s, "hung", "start() 不该等查词");
  await settle();
  const session = s as Session;
  assert.equal(session.np?.title, "晴天");
  assert.equal(session.state, "loading");
  assert.equal(w.calls.length, 1, "命令发出去了，还没回");
  let renders = 0;
  session.onChange(() => renders++);
  w.calls[0]!.resolve(lyricsOf("a"));
  await settle();
  assert.equal(session.state, "ready");
  assert.equal(session.lyrics?.songId, "a");
  assert.ok(renders > 0, "歌词到了通知页面");
});

test("缓存里有就不调命令；查过没有是「没找到」；什么都没在放是空闲", async () => {
  const w = world();
  w.cache.set(songSlot(song())!, { lyrics: lyricsOf("cached"), at: Date.now() });
  const s = await started(w);
  assert.equal(s.lyrics?.songId, "cached");
  assert.equal(w.calls.length, 0);

  const none = world();
  none.cache.set(songSlot(song())!, { lyrics: null, at: Date.now() });
  assert.equal((await started(none)).state, "missing");

  const idle = await started(world(null));
  assert.equal(idle.state, "idle");
  assert.equal(idle.np, null);
});

test("读不到正在播放：旧歌词不留在页面上（提示是盖在歌词那一块上的）", async () => {
  const w = world();
  w.cache.set(songSlot(song())!, { lyrics: lyricsOf("a"), at: Date.now() });
  const s = await started(w);
  assert.equal(s.state, "ready");
  w.media!(null, false);
  assert.equal(s.state, "unavailable");
  assert.equal(s.lyrics === null, true);
  assert.equal(s.np === null, true);

  // 一开始就读不到的那条路也一样
  const down = world();
  down.available = false;
  const t = await started(down);
  assert.equal(t.state, "unavailable");
  assert.equal(t.lyrics, null);
});

test("重新找歌词：找的时候原来那份留在页面上；没查成、没找到更好的都接着用原来那份并说一句", async () => {
  const w = world();
  w.cache.set(songSlot(song())!, { lyrics: lyricsOf("old"), at: Date.now() });
  const s = await started(w);
  void s.refresh();
  await settle();
  assert.equal(s.lyrics?.songId, "old", "找的时候不清掉");
  assert.equal(s.state, "ready");
  assert.equal(s.notice, "refreshing");
  assert.equal(s.busy, true);
  assert.deepEqual(w.calls[0]!.params, { trackKey: "k1", fresh: true });
  void s.refresh();
  await settle();
  assert.equal(w.calls.length, 1, "正在找的时候再点不重复发");

  w.calls[0]!.reject(new Error("lyrics sources unreachable"));
  await settle();
  assert.equal(s.lyrics?.songId, "old", "没查成：原来那份还在");
  assert.equal(s.state, "ready");
  assert.equal(s.notice, "keptError");

  // 再找一次，命令交回来的还是原来那份（没有更好的）
  void s.refresh();
  await settle();
  w.calls[1]!.resolve(lyricsOf("old"));
  await settle();
  assert.equal(s.notice, "kept");
  assert.equal(s.state, "ready");

  // 找到另一份：换上，不留提示
  void s.refresh();
  await settle();
  w.calls[2]!.resolve(lyricsOf("new", 5));
  await settle();
  assert.equal(s.lyrics?.songId, "new");
  assert.equal(s.notice, undefined);
  s.dispose();
});

test("没缓存的歌没查成是「没查成」，过一阵自己再试，一次比一次久；页面藏着不试、露出来补一次", async () => {
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  try {
    const w = world();
    const s = await started(w);
    // 从这里起接管定时器：只看 Session 自己排的
    globalThis.setTimeout = ((fn: () => void, ms: number) => (timers.set(++id, { fn, ms }), id)) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((key: number) => void timers.delete(key)) as unknown as typeof clearTimeout;
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    const fire = (): number => {
      const [key, t] = [...timers][0]!;
      timers.delete(key);
      t.fn();
      return t.ms;
    };
    w.calls[0]!.reject(new Error("unreachable"));
    await flush();
    assert.equal(s.state, "error");
    assert.equal(timers.size, 1);
    assert.equal(fire(), RETRY_DELAYS_MS[0]);
    await flush();
    assert.equal(w.calls.length, 2, "到点自己再试");
    assert.deepEqual(w.calls[1]!.params, { trackKey: "k1", fresh: false });
    assert.equal(s.state, "loading");
    w.calls[1]!.reject(new Error("unreachable"));
    await flush();
    assert.equal(fire(), RETRY_DELAYS_MS[1], "第二次等得更久");
    await flush();
    w.calls[2]!.reject(new Error("unreachable"));
    await flush();

    // 页面藏起来：到点不试；露出来马上补一次
    w.visible = false;
    fire();
    await flush();
    assert.equal(w.calls.length, 3);
    w.visible = true;
    w.visibility!(true);
    await flush();
    assert.equal(w.calls.length, 4);
    w.calls[3]!.resolve(lyricsOf("late"));
    await flush();
    assert.equal(s.state, "ready");
    assert.equal(timers.size, 0, "查到了就不再排");

    // 换歌：上一首排着的重试取消
    w.np = song({ trackKey: "k2", title: "七里香" });
    w.media!(w.np, true);
    await flush();
    w.calls[4]!.reject(new Error("unreachable"));
    await flush();
    assert.equal(timers.size, 1);
    w.np = song({ trackKey: "k3", title: "稻香" });
    w.media!(w.np, true);
    await flush();
    assert.equal(timers.size, 0);
  } finally {
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
});

test("换歌：上一首晚回来的歌词作废；上一首的偏移不带到新歌上", async () => {
  const w = world();
  w.data.set("offsets", { k1: 300, k2: -200 });
  const s = await started(w);
  assert.equal(s.extraMs, 300);
  w.np = song({ trackKey: "k2", title: "七里香" });
  w.media!(w.np, true);
  // 新歌的偏移还没读回来：先是 0，不是上一首的 300
  assert.equal(s.extraMs, 300, "还没轮到 track 跑");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(s.np?.trackKey, "k2");
  assert.equal(s.extraMs, 0);
  await settle();
  assert.equal(s.extraMs, -200);
  assert.equal(w.calls.length, 2);
  w.calls[0]!.resolve(lyricsOf("for-k1"));
  await settle();
  assert.equal(s.lyrics === null, true, "上一首的歌词不许盖到新歌上");
  assert.equal(s.state, "loading");
  w.calls[1]!.resolve(lyricsOf("for-k2"));
  await settle();
  assert.equal(s.lyrics?.songId, "for-k2");
});

test("单曲偏移：夹在 ±10 秒、落盘、停手后让组件重交；存不上不抛、页面上照样生效", async () => {
  const w = world();
  w.cache.set(songSlot(song())!, { lyrics: lyricsOf("a"), at: Date.now() });
  const s = await started(w);
  await s.nudge(100);
  await s.nudge(100);
  assert.equal(s.extraMs, 200);
  assert.deepEqual(w.data.get("offsets"), { k1: 200 });
  await s.nudge(99_999);
  assert.equal(s.extraMs, 10_000);
  await s.nudge(-99_999);
  assert.equal(s.extraMs, -10_000);
  await new Promise((r) => setTimeout(r, 450));
  assert.deepEqual(w.commands.filter((c) => c === "widgets"), ["widgets"], "连点只让组件重交一次");

  w.failWrite = true;
  await s.nudge(500);
  assert.equal(s.extraMs, -9500);
  s.dispose();
});

test("几张页面互相跟上：别处调了偏移、换了歌词、清了缓存", async () => {
  const w = world();
  const slot = songSlot(song())!;
  w.cache.set(slot, { lyrics: lyricsOf("a"), at: Date.now() });
  const s = await started(w);
  let renders = 0;
  s.onChange(() => renders++);

  // 另一张页面把这首的偏移调成了 +400
  w.data.set("offsets", { k1: 400 });
  w.dataChanged!("offsets");
  await settle();
  assert.equal(s.extraMs, 400);
  assert.equal(renders, 1);
  w.dataChanged!("something-else");
  await settle();
  assert.equal(renders, 1, "不相干的键不理");

  // 自己正在存的时候来的通知不认（免得把刚点的盖回去）
  w.data.set("offsets", { k1: 400 });
  const pending = s.nudge(100);
  w.dataChanged!("offsets");
  await pending;
  await settle();
  assert.equal(s.extraMs, 500);

  // 另一张页面重新找到了另一份歌词
  w.cache.set(slot, { lyrics: lyricsOf("b", 6), at: Date.now() });
  w.cacheChanged!(slot);
  await settle();
  assert.equal(s.lyrics?.songId, "b");
  const before = renders;
  w.cacheChanged!(slot);
  w.cacheChanged!("lru");
  await settle();
  assert.equal(renders, before, "内容没变、别的键：不重画");

  // 主人清了缓存：重新取（这回要调命令）
  w.cache.clear();
  w.cleared!();
  await settle();
  assert.equal(s.state, "loading");
  assert.equal(w.calls.length, 1);
  s.dispose();
});

test("播放控制失败接住并说一句；一个回调抛错不连累别的", async () => {
  const w = world();
  w.cache.set(songSlot(song())!, { lyrics: lyricsOf("a"), at: Date.now() });
  const s = await started(w);
  const seen: string[] = [];
  s.onChange(() => {
    throw new Error("render blew up");
  });
  s.onChange(() => seen.push(String(s.notice)));
  const realError = console.error;
  console.error = () => {};
  try {
    await s.act(async () => {
      throw new Error("player does not support seek");
    });
  } finally {
    console.error = realError;
  }
  assert.equal(s.notice, "control");
  assert.deepEqual(seen, ["control"], "后面的回调照样跑");
  await s.act(async () => {});
  // 收掉以后排着的定时器不再动页面
  s.dispose();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, ["control"]);
});

test("sameLyrics：换没换看来源、曲目、行数、首尾和 doubt", () => {
  const a = lyricsOf("a");
  assert.equal(sameLyrics(a, lyricsOf("a")), true);
  assert.equal(sameLyrics(a, lyricsOf("b")), false);
  assert.equal(sameLyrics(a, lyricsOf("a", 4)), false);
  assert.equal(sameLyrics(a, { ...lyricsOf("a"), source: "netease" }), false);
  assert.equal(sameLyrics(a, { ...lyricsOf("a"), doubt: true }), false);
  assert.equal(sameLyrics(a, { ...lyricsOf("a"), synced: false }), false);
});

test("歌词旁边那句小字：刚发生的事优先；平时「可能不是这个版本」一直挂着；卡片上只有纯文本歌词时说一声", () => {
  const ok = lyricsOf("a");
  const doubtful = { ...ok, doubt: true };
  const plain = { ...ok, synced: false };
  const at = (notice: Parameters<typeof noteKey>[0]["notice"], state: Parameters<typeof noteKey>[0]["state"], lyrics: Lyrics | null) => ({ notice, state, lyrics });
  assert.equal(noteKey(at(undefined, "ready", ok)), undefined, "对得上的歌词：什么都不说");
  assert.equal(noteKey(at(undefined, "ready", doubtful)), "doubt");
  assert.equal(noteKey(at(undefined, "ready", doubtful), true), "doubt", "卡片上也提");
  assert.equal(noteKey(at("refreshing", "ready", doubtful)), "refreshing", "正在重新找：先说这个");
  assert.equal(noteKey(at("control", "ready", ok)), "control");
  assert.equal(noteKey(at("kept", "ready", doubtful)), "kept");
  assert.equal(noteKey(at("control", "missing", null)), "control", "没有歌词时播放器没响应也要说");
  assert.equal(noteKey(at(undefined, "loading", null)), undefined);
  assert.equal(noteKey(at(undefined, "missing", null)), undefined);
  assert.equal(noteKey(at(undefined, "error", doubtful)), undefined, "没在显示这份歌词时不提它");
  assert.equal(noteKey(at(undefined, "ready", plain)), undefined, "菜单页自己会把纯文本歌词列出来");
  assert.equal(noteKey(at(undefined, "ready", plain), true), "plainOnly");
  assert.equal(noteKey(at(undefined, "ready", { ...plain, lines: [] }), true), undefined);
  assert.equal(noteKey(at(undefined, "ready", { ...plain, doubt: true }), true), "plainOnly", "纯文本没有时间轴可对，不说版本");
});

test("配到的是哪一条：歌名 — 歌手 · 时长；没记下来的回空串", () => {
  assert.equal(matchedLabel({ title: "晴天 (Live)", artists: ["周杰伦"], album: "演唱会", durationMs: 249_000 }), "晴天 (Live) — 周杰伦 · 4:09");
  assert.equal(matchedLabel({ title: "合唱", artists: ["甲", "", "乙"], album: "" }), "合唱 — 甲 / 乙");
  assert.equal(matchedLabel({ title: "只有歌名", artists: [], album: "", durationMs: 61_400 }), "只有歌名 · 1:01");
  assert.equal(matchedLabel({ title: "", artists: ["甲"], album: "" }), "");
  assert.equal(matchedLabel(undefined), "");
});

test("偏移写成带正负号的一位小数秒", async () => {
  const { offsetLabel } = await import("./tools.ts");
  assert.equal(offsetLabel(0), "0.0s");
  assert.equal(offsetLabel(300), "+0.3s");
  assert.equal(offsetLabel(-1200), "-1.2s");
  assert.equal(offsetLabel(10_000), "+10.0s");
});
