import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest, HttpResponse, SourceContext } from "../http.ts";
import { neteaseSource, neteaseV1LyricLines, payloadFromLyricResponse, searchQueries, songsFromSearch } from "./netease.ts";

// 假的宿主 http：按 URL 路径回固定应答，并记下问过哪些地址。
function fakeHttp(route: (url: URL) => [number, unknown]): SourceContext & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    http: async (req: HttpRequest): Promise<HttpResponse> => {
      const u = new URL(req.url);
      seen.push(u.pathname);
      assert.equal(req.headers?.Referer, "https://music.163.com/", "网易云要带 Referer");
      const [status, body] = route(u);
      return { status, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) };
    },
  };
}

// 取自 neteasefallback_test.go TestNeteaseV1LyricLines，期望串原样照抄。
const neV1Lyric = `{"t":0,"c":[{"tx":"作词: "},{"tx":"黄伟文"}]}
{"t":800,"c":[{"tx":"作曲: "},{"tx":"C. Y. Kong"}]}
[00:28.948]有人问我 我就会讲
[00:36.141]我期待 到无奈
[00:44.000]第三句
[00:52.000]第四句`;

test("neteaseV1LyricLines：JSON 署名行换回老接口写法、正文原样", () => {
  assert.equal(neteaseV1LyricLines(neV1Lyric),
    "[00:00.00] 作词 : 黄伟文\n[00:00.80] 作曲 : C. Y. Kong\n[00:28.948]有人问我 我就会讲\n[00:36.141]我期待 到无奈\n[00:44.000]第三句\n[00:52.000]第四句");
  assert.equal(neteaseV1LyricLines("[00:01.00]a\n[00:02.00]b"), "[00:01.00]a\n[00:02.00]b");
  assert.equal(neteaseV1LyricLines('{"c":[{"tx":"作曲: "},{"tx":"John Deacon"}]}' + "\n[Intro]\nYeah!"), "作曲 : John Deacon\n[Intro]\nYeah!");
  assert.equal(neteaseV1LyricLines('{"t":-1,"c":[{"tx":"作曲: "},{"tx":"John Rzeznik"}]}' + "\n"), "[00:00.00] 作曲 : John Rzeznik\n");
});

// 取自 neteasefallback_test.go：cloudsearch 的字段名（ar / al / dt）归一。
test("songsFromSearch：search/get 与 cloudsearch 两种字段名", () => {
  const cloud = songsFromSearch({ code: 200, result: { songs: [{ id: 66282, name: "浮夸", dt: 283520, ar: [{ name: "陈奕迅" }], al: { id: 6491, name: "U87" } }] } });
  const plain = songsFromSearch({ code: 200, result: { songs: [{ id: 66282, name: "浮夸", artists: [{ name: "陈奕迅" }], album: { id: 6491, name: "U87" }, duration: 283520 }] } });
  const want = [{ source: "netease", songId: "66282", title: "浮夸", artists: ["陈奕迅"], album: "U87", durationMs: 283520 }];
  assert.deepEqual(cloud, want);
  assert.deepEqual(plain, want);
  assert.deepEqual(songsFromSearch({ result: {} }), []);
});

test("searchQueries：有专辑先带专辑，去括号的歌名优先", () => {
  assert.deepEqual(searchQueries({ title: "浮夸 (Live)", artist: "陈奕迅", album: "U87" }),
    ["陈奕迅 浮夸 U87", "陈奕迅 浮夸", "陈奕迅 浮夸 (Live)", "浮夸 陈奕迅"]);
  assert.deepEqual(searchQueries({ title: "浮夸", artist: "陈奕迅" }), ["陈奕迅 浮夸", "浮夸 陈奕迅"]);
});

test("搜索：search/get 被限流（HTTP 200 + code 405）时问 cloudsearch", async () => {
  const ctx = fakeHttp((u) => {
    if (u.pathname === "/api/search/get") return [200, { result: {}, code: 405 }];
    if (u.pathname === "/api/cloudsearch/pc") {
      return [200, { code: 200, result: { songs: [
        { id: 1, name: "浮夸", dt: 283520, ar: [{ name: "别人" }], al: { name: "翻唱" } },
        { id: 66282, name: "浮夸", dt: 283520, ar: [{ name: "陈奕迅" }], al: { name: "U87" } },
      ] } }];
    }
    return [404, ""];
  });
  const got = await neteaseSource.search({ title: "浮夸", artist: "陈奕迅", durationMs: 283000 }, ctx);
  assert.deepEqual(got.map((c) => c.songId), ["66282"], "歌手对不上的翻唱过不了门");
  assert.deepEqual(ctx.seen, ["/api/search/get", "/api/cloudsearch/pc"], "第一条搜索词就命中，不再多问");
});

// 取自 yrcwhitespace_test.go TestNeteaseLookupMergesYRCWhitespaceTokens（《SPECIALZ》实测形态）。
test("取词：v1 一次拿齐整行、译文、逐字；逐字空白词条归并", async () => {
  const yrc = '{"t":0,"c":[{"tx":"作词: "},{"tx":"常田大希"}]}' + "\n[11780,6580](11780,1480,0)“(13260,60,0)U (13320,3620,0) (16940,180,0)R (17120,140,0)MY";
  const ctx = fakeHttp((u) => {
    if (u.pathname === "/api/song/lyric/v1") {
      assert.equal(u.searchParams.get("yv"), "-1");
      return [200, { code: 200, lrc: { lyric: neV1Lyric }, tlyric: { lyric: "[00:28.948]译文一\n[00:36.141]译文二\n[00:44.000]译文三" }, yrc: { lyric: yrc } }];
    }
    return [404, ""];
  });
  const p = await neteaseSource.fetchLyrics({ source: "netease", songId: "1", title: "", artists: [], album: "" }, { title: "", artist: "" }, ctx);
  assert.ok(p);
  assert.ok(p.lrc.startsWith("[00:00.00] 作词 : 黄伟文"));
  assert.equal(p.translation, "[00:28.948]译文一\n[00:36.141]译文二\n[00:44.000]译文三");
  assert.deepEqual(p.words?.[0]?.words?.map((w) => [w.text, w.startMs, w.endMs]),
    [["“", 11780, 13260], ["U  ", 13260, 16940], ["R ", 16940, 17120], ["MY", 17120, 17260]]);
});

test("取词：v1 被限流时退到老接口（没有逐字）", async () => {
  const ctx = fakeHttp((u) => {
    if (u.pathname === "/api/song/lyric/v1") return [200, { code: -460, msg: "Cheating" }];
    if (u.pathname === "/api/song/lyric") return [200, { code: 200, lrc: { lyric: "[00:01.00]It\\'s a\n[00:02.00]b\n[00:03.00]c" } }];
    return [404, ""];
  });
  const p = await neteaseSource.fetchLyrics({ source: "netease", songId: "1", title: "", artists: [], album: "" }, { title: "", artist: "" }, ctx);
  assert.deepEqual(p, { lrc: "[00:01.00]It's a\n[00:02.00]b\n[00:03.00]c" }, "字面的 \\' 还原成撇号");
  assert.deepEqual(ctx.seen, ["/api/song/lyric/v1", "/api/song/lyric"]);
});

test("取词：纯文本歌词留作无时间兜底，纯音乐占位不要", () => {
  assert.equal(payloadFromLyricResponse({ lrc: { lyric: "第一句\n第二句\n第三句" } }).plain, "第一句\n第二句\n第三句");
  assert.equal(payloadFromLyricResponse({ lrc: { lyric: "[00:00.00] 作曲 : 甲\n[00:01.00]纯音乐，请欣赏" } }).plain, undefined);
});

test("脏数据：搜索结果和署名行里类型不对的字段当没有，不抛错", () => {
  assert.deepEqual(songsFromSearch({ result: { songs: [
    null, "x", { id: "1", name: "id 不是数字的不要" },
    { id: 1, name: 123, artists: "x", album: "y", duration: "283520" },
    { id: 2, name: "好的", ar: [{ name: "甲" }, { name: 5 }, null], al: { name: "专辑" }, dt: 1000 },
  ] } }), [
    { source: "netease", songId: "1", title: "", artists: [], album: "" },
    { source: "netease", songId: "2", title: "好的", artists: ["甲"], album: "专辑", durationMs: 1000 },
  ]);
  assert.deepEqual(songsFromSearch(null), []);
  assert.deepEqual(songsFromSearch({ result: { songs: "nope" } }), []);
  assert.equal(neteaseV1LyricLines('{"t":0,"c":"abc"}\n[00:01.00]a'), "[00:01.00]a", "c 不是数组：这行署名读不出来就丢掉");
  assert.equal(neteaseV1LyricLines('{"t":0,"c":[null,5,{"tx":7},{"tx":"作词: 甲"}]}'), "[00:00.00] 作词 : 甲");
  assert.equal(neteaseV1LyricLines('{not json\n[1,2]\n{"x":1}\n[00:01.00]a'), "[1,2]\n[00:01.00]a", "解不开的、没有字的署名行跳过");
  assert.deepEqual(payloadFromLyricResponse({ lrc: "not an object", tlyric: { lyric: 5 }, yrc: null }), { lrc: "" });
});
