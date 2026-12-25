import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest, HttpResponse, SourceContext } from "../http.ts";
import { durationParam, lrclibSource, pickSearchResult, readItem, type LrclibItem } from "./lrclib.ts";

function fakeHttp(route: (u: URL) => [number, unknown]): SourceContext & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    http: async (req: HttpRequest): Promise<HttpResponse> => {
      const u = new URL(req.url);
      seen.push(u.pathname + u.search);
      assert.ok(req.headers?.["User-Agent"], "LRCLIB 要求带 User-Agent");
      const [status, body] = route(u);
      return { status, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) };
    },
  };
}

const lrc = "[00:01.00]line one\n[00:05.00]line two\n[00:09.00]line three\n";
const mj = (title: string, durationSecs: number): { title: string; artist: string; durationMs: number } =>
  ({ title, artist: "Michael Jackson", durationMs: durationSecs * 1000 });
const item = (track: string, dur: number, synced: string, over: Partial<LrclibItem> = {}): LrclibItem =>
  ({ trackName: track, artistName: "Michael Jackson", albumName: "XSCAPE", duration: dur, syncedLyrics: synced, ...over });

// 取自 lrclib_test.go TestPickLRCLIBSearchResult / TestPickLRCLIBSearchResultRejectsNearMissTitle，用例原样照抄。
test("pickSearchResult：脏数据、最接近的时长、版本、时间戳、歌手、容差", () => {
  const pick = (items: LrclibItem[], title: string, dur: number): LrclibItem | undefined => pickSearchResult(items, mj(title, dur), false);
  assert.equal(pick([item("Blue Gangsta", 4, lrc), item("Blue Gangsta", 257, lrc)], "Blue Gangsta", 255)?.duration, 257, "第一条 4 秒是脏数据");
  assert.equal(pick([item("Blue Gangsta", 270, lrc), item("Blue Gangsta", 256, lrc), item("Blue Gangsta", 240, lrc)], "Blue Gangsta", 255)?.duration, 256);
  assert.equal(pick([item("Blue Gangsta (Live)", 255, lrc)], "Blue Gangsta", 255), undefined, "版本限定词相反");
  assert.ok(pick([item("Blue Gangsta (Live)", 255, lrc)], "Blue Gangsta (Live)", 255), "两边都是 Live 版");
  assert.equal(pick([item("Blue Gangsta", 255, "")], "Blue Gangsta", 255), undefined, "syncedLyrics 为空");
  assert.equal(pick([item("Blue Gangsta", 255, "no timestamps here")], "Blue Gangsta", 255), undefined, "没有时间戳");
  assert.equal(pick([item("Blue Gangsta", 255, lrc, { artistName: "Someone Else" })], "Blue Gangsta", 255), undefined, "歌手对不上");
  assert.equal(pick([item("Blue Gangsta", 600, lrc)], "Blue Gangsta", 255), undefined, "时长差一倍以上");
  assert.equal(pick([item("Blue Gangsta", 0, lrc), item("Blue Gangsta", 257, lrc)], "Blue Gangsta", 0)?.duration, 0, "本地时长未知取第一个过门的");
  assert.equal(pick([], "Blue Gangsta", 255), undefined);
  assert.equal(pick([item("Real Love", 255, "[00:01.00]a\n[00:05.00]b\n[00:09.00]c\n")], "Love", 255), undefined, "同歌手的近似曲名");
  // allowPlainOnly：带时间戳的一条都没有时才认纯文本。
  assert.equal(pickSearchResult([item("Blue Gangsta", 255, "", { plainLyrics: "words" })], mj("Blue Gangsta", 255), true)?.plainLyrics, "words");
});

test("durationParam：只带 1～3600 秒", () => {
  assert.equal(durationParam(294_000), "294.00");
  assert.equal(durationParam(500), undefined);
  assert.equal(durationParam(4_000_000), undefined);
  assert.equal(durationParam(undefined), undefined);
});

test("搜索：带专辑 404 时去掉专辑再查，时长对得上就收工、歌词随应答带回", async () => {
  const ctx = fakeHttp((u) => {
    if (u.pathname === "/api/get" && u.searchParams.has("album_name")) return [404, { message: "not found" }];
    if (u.pathname === "/api/get") {
      assert.equal(u.searchParams.get("duration"), "294.00");
      return [200, { id: 130407, trackName: "Billie Jean", artistName: "Michael Jackson", albumName: "Thriller", duration: 294, syncedLyrics: lrc }];
    }
    return [500, ""];
  });
  const got = await lrclibSource.search({ ...mj("Billie Jean", 294), album: "Thriller (25th)" }, ctx);
  assert.deepEqual(got.map((c) => [c.songId, c.title, c.album, c.durationMs]), [["130407", "Billie Jean", "Thriller", 294_000]]);
  assert.equal(ctx.seen.filter((s) => s.startsWith("/api/search")).length, 0, "get 收工了就不再 search");
  const p = await lrclibSource.fetchLyrics(got[0]!, mj("Billie Jean", 294), ctx);
  assert.deepEqual(p, { lrc });
  assert.equal(ctx.seen.length, 2, "取词不发请求");
});

test("搜索：get 只有纯文本时记作兜底，search 挑出带时间轴的优先", async () => {
  const ctx = fakeHttp((u) => {
    if (u.pathname === "/api/get") return [200, { id: 1, trackName: "Automatic", artistName: "Michael Jackson", duration: 255, plainLyrics: "plain words" }];
    if (u.pathname === "/api/search") {
      return [200, u.searchParams.get("track_name") === "Automatic"
        ? [{ id: 2, trackName: "Automatic", artistName: "Michael Jackson", duration: 256, syncedLyrics: lrc }]
        : []];
    }
    return [500, ""];
  });
  const got = await lrclibSource.search(mj("Automatic (Remastered 2014)", 255), ctx);
  assert.deepEqual(got.map((c) => c.songId), ["2"]);
  assert.equal(ctx.seen.filter((s) => s.startsWith("/api/search")).length, 2, "原样和裸标题各搜一次");

  const ctxPlain = fakeHttp((u) => (u.pathname === "/api/get"
    ? [200, { id: 1, trackName: "Automatic", artistName: "Michael Jackson", duration: 255, plainLyrics: "plain words" }]
    : [200, []]));
  const plain = await lrclibSource.search(mj("Automatic", 255), ctxPlain);
  assert.deepEqual(plain.map((c) => c.prefetched), [{ lrc: "", plain: "plain words" }], "search 挑不出时用 get 的兜底");
});

test("搜索：明说纯音乐时这一源没有歌词", async () => {
  const ctx = fakeHttp(() => [200, { id: 9, trackName: "Interlude", artistName: "Michael Jackson", duration: 60, instrumental: true }]);
  assert.deepEqual(await lrclibSource.search(mj("Interlude", 60), ctx), []);
});

test("脏数据：类型不对的字段当没有，不是对象的整条不要，搜索不因为一条脏数据整次落空", async () => {
  assert.equal(readItem(null), undefined);
  assert.equal(readItem("x"), undefined);
  assert.equal(readItem([1]), undefined);
  assert.deepEqual(readItem({ id: "7", trackName: 5, artistName: ["a"], duration: "294", instrumental: "yes", syncedLyrics: {}, plainLyrics: null }), {});
  assert.deepEqual(readItem({ id: 7, trackName: "T", artistName: "A", albumName: "B", duration: 294, instrumental: true, syncedLyrics: lrc, plainLyrics: "p" }),
    { id: 7, trackName: "T", artistName: "A", albumName: "B", duration: 294, instrumental: true, syncedLyrics: lrc, plainLyrics: "p" });

  const ctx = fakeHttp((u) => {
    if (u.pathname === "/api/get") return [404, ""];
    return [200, [null, 7, "x", { trackName: "Billie Jean", artistName: "Michael Jackson", duration: 294, syncedLyrics: {} },
      { id: 3, trackName: "Billie Jean", artistName: "Michael Jackson", duration: 294, syncedLyrics: lrc }]];
  });
  const got = await lrclibSource.search(mj("Billie Jean", 294), ctx);
  assert.deepEqual(got.map((c) => c.songId), ["3"]);

  const odd = fakeHttp((u) => (u.pathname === "/api/get" ? [200, { trackName: "Billie Jean", artistName: "Michael Jackson", syncedLyrics: 5 }] : [200, { not: "a list" }]));
  assert.deepEqual(await lrclibSource.search(mj("Billie Jean", 294), odd), []);
});
