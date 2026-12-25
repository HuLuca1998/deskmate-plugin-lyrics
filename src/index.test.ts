import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest, HttpResponse } from "./http.ts";
import { attachTranslation, buildLyrics, searchLyrics } from "./index.ts";
import type { LyricLine } from "./model.ts";
import { clearQqSession } from "./sources/qq.ts";

type Route = (u: URL, req: HttpRequest) => [number, unknown] | undefined;

function fakeHttp(route: Route): { http: (req: HttpRequest) => Promise<HttpResponse>; seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    http: async (req) => {
      const u = new URL(req.url);
      seen.push(u.host + u.pathname);
      const [status, body] = route(u, req) ?? [404, ""];
      return { status, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) };
    },
  };
}

const track = { title: "测试曲", artist: "歌手", album: "专辑", durationMs: 40_000 };
const lineLrc = "[00:01.00]第一句\n[00:10.00]第二句\n[00:20.00]第三句\n[00:38.00]第四句";
const yrc = "[1000,8000](1000,4000,0)第一(5000,4000,0)句\n[10000,9000](10000,9000,0)第二句\n[20000,9000](20000,9000,0)第三句\n[38000,2000](38000,2000,0)第四句";
const tlyric = "[00:01.00]line one\n[00:10.00]line two\n[00:20.00]line three\n[00:38.00]line four";

// 三个源都有：网易云带逐字和译文、QQ 搜不到、LRCLIB 只有逐行。
const allRoutes: Route = (u) => {
  if (u.host === "music.163.com" && u.pathname === "/api/search/get") {
    return [200, { code: 200, result: { songs: [{ id: 7, name: "测试曲", artists: [{ name: "歌手" }], album: { name: "专辑" }, duration: 40_000 }] } }];
  }
  if (u.host === "music.163.com" && u.pathname === "/api/song/lyric/v1") {
    return [200, { code: 200, lrc: { lyric: lineLrc }, tlyric: { lyric: tlyric }, yrc: { lyric: yrc } }];
  }
  if (u.host.endsWith("y.qq.com") && u.pathname.endsWith("client_search_cp")) return [200, { code: 0, data: { song: { list: [] } } }];
  if (u.host === "lrclib.net" && u.pathname === "/api/get") {
    return [200, { id: 3, trackName: "测试曲", artistName: "歌手", albumName: "专辑", duration: 40, syncedLyrics: lineLrc }];
  }
  return undefined;
};

test("逐字 > 逐行：网易云带逐字的胜出，译文贴到对应行", async () => {
  clearQqSession();
  const res = await searchLyrics(track, { http: fakeHttp(allRoutes).http });
  assert.ok(res);
  assert.equal(res.lyrics.source, "netease");
  assert.equal(res.lyrics.songId, "7");
  assert.equal(res.lyrics.wordByWord, true);
  assert.equal(res.lyrics.synced, true);
  assert.deepEqual(res.lyrics.lines.map((l) => [l.startMs, l.endMs, l.text, l.translation]), [
    [1000, 9000, "第一句", "line one"], [10000, 19000, "第二句", "line two"],
    [20000, 29000, "第三句", "line three"], [38000, 40000, "第四句", "line four"],
  ]);
  assert.deepEqual(res.lyrics.lines[0]!.words, [{ text: "第一", startMs: 1000, endMs: 5000 }, { text: "句", startMs: 5000, endMs: 9000 }]);
  assert.deepEqual(res.matched, { title: "测试曲", artists: ["歌手"], album: "专辑", durationMs: 40_000 });
  assert.ok(res.score > 400);
});

test("sources 只选 LRCLIB 时拿逐行，别的源一个请求都不发", async () => {
  const f = fakeHttp(allRoutes);
  const res = await searchLyrics(track, { http: f.http, sources: ["lrclib"] });
  assert.equal(res?.lyrics.source, "lrclib");
  assert.equal(res?.lyrics.wordByWord, false);
  assert.deepEqual(res?.lyrics.lines.map((l) => [l.startMs, l.endMs]), [[1000, 10000], [10000, 20000], [20000, 38000], [38000, 43000]]);
  assert.ok(f.seen.every((s) => s.startsWith("lrclib.net")));
});

test("一个源抛错不拖累别的源", async () => {
  clearQqSession();
  const http = async (req: HttpRequest): Promise<HttpResponse> => {
    if (req.url.includes("163.com")) throw new Error("ECONNRESET");
    return fakeHttp(allRoutes).http(req);
  };
  const logged: string[] = [];
  const res = await searchLyrics(track, { http, log: (...args) => logged.push(args.join(" ")) });
  assert.equal(res?.lyrics.source, "lrclib");
  // 吞掉的错误留一行：哪个源、什么错（不然对面改了接口也只表现成「没找到」）
  assert.ok(logged.some((l) => l.includes("netease") && l.includes("ECONNRESET")), logged.join(" | "));
});

test("QQ 的匿名会话经 store 留住：第二次查词（像换了个进程）不再 GetSession", async () => {
  const saved = new Map<string, unknown>();
  const store = { read: async (k: string) => saved.get(k) ?? null, write: async (k: string, v: unknown) => void saved.set(k, v) };
  const routes: Route = (u, req) => {
    if (u.pathname.endsWith("client_search_cp")) {
      return [200, { code: 0, data: { song: { list: [{ id: 5, mid: "m5", title: "测试曲", interval: 40, singer: [{ name: "歌手" }], album: { name: "专辑" } }] } } }];
    }
    if (u.pathname === "/cgi-bin/musicu.fcg") {
      const method = (JSON.parse(req.body ?? "{}") as { request: { method: string } }).request.method;
      if (method === "GetSession") return [200, { code: 0, request: { code: 0, data: { session: { uid: 1, sid: "s1", userip: "1.1.1.1" } } } }];
      return [200, { code: 0, request: { code: 0, data: { lyric: "", qrc_t: 0, lrc_t: 0 } } }];
    }
    if (u.pathname.endsWith("fcg_query_lyric_new.fcg")) return [200, { code: 0, lyric: lineLrc }];
    return undefined;
  };
  for (const want of [1, 0]) {
    clearQqSession();
    const bodies: string[] = [];
    const f = fakeHttp((u, req) => {
      bodies.push(req.body ?? "");
      return routes(u, req);
    });
    const res = await searchLyrics(track, { http: f.http, sources: ["qq"], store });
    assert.equal(res?.lyrics.source, "qq");
    assert.equal(bodies.filter((b) => b.includes("GetSession")).length, want);
  }
});

test("全都过不了门时返回 undefined", async () => {
  clearQqSession();
  const res = await searchLyrics({ ...track, artist: "另一个人" }, { http: fakeHttp(allRoutes).http, sources: ["netease"] });
  assert.equal(res, undefined);
});

test("带时间戳的一份都没有时，退到歌名歌手都对得上的纯文本", async () => {
  const routes: Route = (u) => {
    if (u.pathname === "/api/get") return [200, { id: 5, trackName: "测试曲", artistName: "歌手", duration: 40, plainLyrics: "第一句\n第二句\n第三句" }];
    if (u.pathname === "/api/search") return [200, []];
    return undefined;
  };
  const res = await searchLyrics(track, { http: fakeHttp(routes).http, sources: ["lrclib"] });
  assert.deepEqual(res?.lyrics, {
    source: "lrclib", songId: "5", synced: false, wordByWord: false,
    lines: [{ startMs: 0, endMs: 0, text: "第一句" }, { startMs: 0, endMs: 0, text: "第二句" }, { startMs: 0, endMs: 0, text: "第三句" }],
  });
  assert.equal(res?.score, 0);
});

test("取消信号：已取消时不发请求，直接抛 AbortError", async () => {
  const f = fakeHttp(allRoutes);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(searchLyrics(track, { http: f.http, signal: ac.signal }));
  assert.equal(f.seen.length, 0);
});

test("buildLyrics：逐字残缺时退回逐行，增强 LRC 本身的逐字照样算", () => {
  const partial = buildLyrics("qq", "m", { lrc: lineLrc, words: [{ startMs: 1000, endMs: 2000, text: "第一句", words: [{ text: "第一句", startMs: 1000, endMs: 2000 }] }] });
  assert.equal(partial?.wordByWord, false);
  assert.equal(partial?.lines.length, 4);
  const enhanced = buildLyrics("lrclib", "1", { lrc: "[00:01.00]<00:01.00>a <00:01.50>b\n[00:02.00]<00:02.00>c <00:02.50>d\n[00:03.00]<00:03.00>e <00:03.50>f" });
  assert.equal(enhanced?.wordByWord, true);
});

test("取消信号：请求途中取消，不等还挂着的源就立刻抛出", async () => {
  const ac = new AbortController();
  // LRCLIB 的请求一直挂着（宿主没接 signal 的情形）；网易云的请求在取消时报 AbortError。
  const http = (req: HttpRequest): Promise<HttpResponse> => {
    if (req.url.includes("lrclib.net")) return new Promise(() => {});
    return new Promise((_, reject) => ac.signal.addEventListener("abort", () => reject(ac.signal.reason)));
  };
  const pending = searchLyrics(track, { http, sources: ["netease", "lrclib"], signal: ac.signal });
  setTimeout(() => ac.abort(), 10);
  const timeout = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500));
  const outcome = await Promise.race([pending.then(() => "resolved", (e: unknown) => (e as Error).name), timeout]);
  assert.equal(outcome, "AbortError");
});

test("一个源连上了不回：到时限按这一源没结果算，别的源拿到的歌词照样回来", async () => {
  clearQqSession();
  const http = (req: HttpRequest): Promise<HttpResponse> =>
    req.url.includes("163.com") ? new Promise(() => {}) : fakeHttp(allRoutes).http(req);
  const stats = { failed: 0 };
  const started = Date.now();
  const res = await searchLyrics(track, { http, stats, requestTimeoutMs: 40, sourceTimeoutMs: 400 });
  assert.equal(res?.lyrics.source, "lrclib");
  assert.ok(Date.now() - started < 2000, "没等到宿主的 60 秒");
  assert.ok(stats.failed > 0, "挂住的那次记成没问成");
});

test("全都没问成和真的查无分得清：断网、限流记进 stats，对面明说没有的不记", async () => {
  clearQqSession();
  const down = { failed: 0 };
  const offline = async (): Promise<HttpResponse> => {
    throw new Error("ENOTFOUND");
  };
  assert.equal(await searchLyrics(track, { http: offline, stats: down }), undefined);
  assert.ok(down.failed > 0);

  clearQqSession();
  const limited = { failed: 0 };
  const busy = async (): Promise<HttpResponse> => ({ status: 429, headers: {}, body: "" });
  assert.equal(await searchLyrics(track, { http: busy, sources: ["lrclib"], stats: limited }), undefined);
  assert.ok(limited.failed > 0);

  clearQqSession();
  const none = { failed: 0 };
  const empty = async (): Promise<HttpResponse> => ({ status: 404, headers: {}, body: "" });
  assert.equal(await searchLyrics(track, { http: empty, sources: ["lrclib"], stats: none }), undefined);
  assert.equal(none.failed, 0);
});

test("没问成的几种常见样子都记数：403、回 200 却是认证页、网易云把限流写在 body 的 code 里", async () => {
  for (const [name, reply, sources] of [
    ["403", { status: 403, headers: {}, body: "" }, ["lrclib"]],
    ["captive portal", { status: 200, headers: {}, body: "<html>login</html>" }, ["lrclib"]],
    ["netease code 405", { status: 200, headers: {}, body: '{"result":{},"code":405}' }, ["netease"]],
  ] as const) {
    clearQqSession();
    const stats = { failed: 0 };
    const res = await searchLyrics(track, { http: async () => reply, sources: [...sources], stats });
    assert.equal(res, undefined, name);
    assert.ok(stats.failed > 0, `${name} 应该算没问成`);
  }
});

// ---- 译文贴行 ----

const origin = (...starts: [number, string][]): LyricLine[] => starts.map(([startMs, text]) => ({ startMs, endMs: startMs + 1000, text }));
const pairs = (lines: LyricLine[]): [string, string | undefined][] => lines.map((l) => [l.text, l.translation]);

test("译文贴行：原文带 [offset:]、译文不带时照样对得上（两条轨的时间戳是一一对应抄的）", () => {
  const res = buildLyrics("netease", "1", {
    lrc: "[offset:1000]\n[00:02.00]a\n[00:05.00]b\n[00:09.00]c",
    translation: "[00:02.00]甲\n[00:05.00]乙\n[00:09.00]丙",
  });
  assert.deepEqual(res?.lines.map((l) => [l.startMs, l.text, l.translation]), [[1000, "a", "甲"], [4000, "b", "乙"], [8000, "c", "丙"]]);
  // 反过来：只有译文带标签，也按原文的偏移（这里是 0）解析
  const other = buildLyrics("netease", "1", {
    lrc: "[00:02.00]a\n[00:05.00]b\n[00:09.00]c",
    translation: "[offset:1000]\n[00:02.00]甲\n[00:05.00]乙\n[00:09.00]丙",
  });
  assert.deepEqual(other?.lines.map((l) => l.translation), ["甲", "乙", "丙"]);
});

test("译文贴行：一句译文只贴给离它最近的那一行，一行只收最近的一句", () => {
  // 两句原文只隔 400 毫秒、译文只有后一句的：以前同一句贴两遍
  const close = origin([1000, "a"], [1400, "b"], [8000, "c"]);
  attachTranslation(close, "[00:01.40]乙\n[00:08.00]丙");
  assert.deepEqual(pairs(close), [["a", undefined], ["b", "乙"], ["c", "丙"]]);
  // 译文比原文多：多出来的、离得更远的那句不要
  const extra = origin([1000, "a"], [5000, "b"]);
  attachTranslation(extra, "[00:00.60]远\n[00:01.00]甲\n[00:05.00]乙\n[00:05.30]多");
  assert.deepEqual(pairs(extra), [["a", "甲"], ["b", "乙"]]);
  // 两句同时唱（同一个起点）：译文按先后一句配一行
  const duet = origin([1000, "a1"], [1000, "a2"], [5000, "b"]);
  attachTranslation(duet, "[00:01.00]甲一\n[00:01.00]甲二\n[00:05.00]乙");
  assert.deepEqual(pairs(duet), [["a1", "甲一"], ["a2", "甲二"], ["b", "乙"]]);
  // 逐字那套轴和译文差几十毫秒：照样就近贴上
  const jitter = origin([1030, "a"], [4980, "b"]);
  attachTranslation(jitter, "[00:01.00]甲\n[00:05.00]乙");
  assert.deepEqual(pairs(jitter), [["a", "甲"], ["b", "乙"]]);
  // 译文比它那一行早一点：最近的是后面那行，不是起点在它之前的上一行
  const early = origin([1000, "a"], [5020, "b"], [9010, "c"]);
  attachTranslation(early, "[00:01.00]甲\n[00:05.00]乙\n[00:09.00]丙");
  assert.deepEqual(pairs(early), [["a", "甲"], ["b", "乙"], ["c", "丙"]]);
});

test("译文贴行：容差 700 毫秒；署名行不贴译文；版权声明、和原文一样的不要", () => {
  const edge = origin([1000, "a"], [10_000, "b"]);
  attachTranslation(edge, "[00:01.70]甲\n[00:10.701]乙");
  assert.deepEqual(pairs(edge), [["a", "甲"], ["b", undefined]], "差 700 贴、差 701 不贴");
  // 网易云译文轨开头的「翻译：某人」落在「作词 : x」那一行上
  const credits = origin([0, "作词 : x"], [500, "作曲 : y"], [8000, "hello"], [12_000, "world"]);
  attachTranslation(credits, "[00:00.00]翻译：某人\n[00:08.00]你好\n[00:12.00]世界");
  assert.deepEqual(pairs(credits), [["作词 : x", undefined], ["作曲 : y", undefined], ["hello", "你好"], ["world", "世界"]]);
  const notice = origin([1000, "a"], [5000, "la la"]);
  attachTranslation(notice, "[00:01.00]QQ音乐享有本翻译作品的著作权\n[00:05.00]la la");
  assert.deepEqual(pairs(notice), [["a", undefined], ["la la", undefined]]);
  const none = origin([1000, "a"]);
  attachTranslation(none, undefined);
  attachTranslation(none, "");
  attachTranslation(none, "没有时间戳的一行");
  assert.deepEqual(pairs(none), [["a", undefined]]);
  attachTranslation([], "[00:01.00]甲");
});

test("译文贴行：几万句对几万句也是毫秒级（以前每行把整条译文轨扫一遍）", () => {
  const n = 6000;
  const lines = origin(...Array.from({ length: n }, (_, k): [number, string] => [k * 10, `l${k}`]));
  const tr = Array.from({ length: n }, (_, k) => `[${String(Math.floor(k / 6000)).padStart(2, "0")}:${((k * 10) / 1000 % 60).toFixed(2).padStart(5, "0")}]t${k}`).join("\n");
  const t = performance.now();
  attachTranslation(lines, tr);
  assert.ok(performance.now() - t < 400);
  assert.equal(lines[1234]!.translation, "t1234");
});

// ---- 可能不是这个版本 ----

const versionRoutes = (songs: unknown[], lyricOf: (id: string) => string): Route => (u) => {
  if (u.pathname === "/api/search/get") return [200, { code: 200, result: { songs } }];
  if (u.pathname === "/api/song/lyric/v1") return [200, { code: 200, lrc: { lyric: lyricOf(u.searchParams.get("id") ?? "") } }];
  return undefined;
};

test("时长、版本对不上的候选照样交出去，但标上 doubt（界面据此提一句「可能不是这个版本」）", async () => {
  // 本地是 330 秒的现场版，曲库里只有 200 秒的录音室版
  const studio = "[00:01.00]第一句\n[01:00.00]第二句\n[02:00.00]第三句\n[03:10.00]第四句";
  const routes = versionRoutes([{ id: 1, name: "测试曲", artists: [{ name: "歌手" }], album: { name: "专辑" }, duration: 200_000 }], () => studio);
  const live = await searchLyrics({ title: "测试曲 (Live)", artist: "歌手", durationMs: 330_000 }, { http: fakeHttp(routes).http, sources: ["netease"] });
  assert.equal(live?.lyrics.lines.length, 4, "仍然能用");
  assert.equal(live?.lyrics.synced, true);
  assert.equal(live?.doubt, true);
  assert.deepEqual(live?.matched, { title: "测试曲", artists: ["歌手"], album: "专辑", durationMs: 200_000 });
  // 同一份歌词配上对得上的那一版：不标
  const same = await searchLyrics({ title: "测试曲", artist: "歌手", durationMs: 200_000 }, { http: fakeHttp(routes).http, sources: ["netease"] });
  assert.equal(same?.doubt, false);
});

test("排第一的候选像另一个版本时把第二条也取回来比，不再只要分数大于 0 就停", async () => {
  // 两条候选歌名、歌手、自报时长都一样，排不出先后；第一条的歌词铺到 90 秒（超出 40 秒的曲长），第二条才是对的
  const songs = [1, 2].map((id) => ({ id, name: "测试曲", artists: [{ name: "歌手" }], album: { name: "专辑" }, duration: 40_000 }));
  const wrong = "[00:01.00]别的版本一\n[00:30.00]别的版本二\n[01:00.00]别的版本三\n[01:30.00]别的版本四";
  const f = fakeHttp(versionRoutes(songs, (id) => (id === "1" ? wrong : lineLrc)));
  const res = await searchLyrics(track, { http: f.http, sources: ["netease"] });
  assert.equal(res?.lyrics.songId, "2");
  assert.equal(res?.doubt, false);
  assert.equal(f.seen.filter((s) => s.endsWith("/api/song/lyric/v1")).length, 2);
  // 第一条就对得上时不多取
  const g = fakeHttp(versionRoutes(songs, () => lineLrc));
  assert.equal((await searchLyrics(track, { http: g.http, sources: ["netease"] }))?.lyrics.songId, "1");
  assert.equal(g.seen.filter((s) => s.endsWith("/api/song/lyric/v1")).length, 1);
});
