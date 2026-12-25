import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest, HttpResponse, SourceContext } from "../http.ts";
import type { SongCandidate } from "../match.ts";
import { bytesToHex, qm3desEncrypt, qrcKey } from "../crypto/des3.ts";
import { goQrcCipher } from "../crypto/des3.fixture.ts";
import { clearQqSession, QQ_SESSION_KEY, qqSource, searchQueries, songsFromSearch } from "./qq.ts";

// 假的宿主 http：按「主机+路径」或网关方法名路由。
type Route = (key: string, req: HttpRequest) => [number, unknown] | undefined;

function fakeHttp(route: Route): SourceContext & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    http: async (req: HttpRequest): Promise<HttpResponse> => {
      const u = new URL(req.url);
      let key = u.host + u.pathname;
      if (u.pathname === "/cgi-bin/musicu.fcg") key = `${u.host}/musicu:${(JSON.parse(req.body ?? "{}") as { request: { method: string } }).request.method}`;
      seen.push(key);
      const [status, body] = route(key, req) ?? [404, ""];
      return { status, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) };
    },
  };
}

const musicuOk = (data: unknown): unknown => ({ code: 0, request: { code: 0, data } });
const sessionOk = musicuOk({ session: { uid: 6868018224, sid: "s1", userip: "1.1.1.1" } });

// 测试里造译文轨密文：zlib 压缩 → 补 0 到 8 的倍数 → 3DES 加密（qqqrcline_test.go qqEncryptQRCForTest 同法）。
async function encrypt(plain: string): Promise<string> {
  const z = new Uint8Array(await new Response(new Blob([plain]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const padded = new Uint8Array(Math.ceil(z.length / 8) * 8);
  padded.set(z);
  return bytesToHex(qm3desEncrypt(qrcKey, padded));
}

const qqLine = "[00:00.000]测试曲 - 歌手\n[00:01.000]第一句\n[00:02.000]第二句\n[00:03.000]第三句\n[00:04.000]第四句";
const cand: SongCandidate = { source: "qq", songId: "0039MnYb0qxYhV", internalId: "97773", title: "晴天", artists: ["周杰伦"], album: "叶惠美", durationMs: 269_000 };
const track = { title: "晴天", artist: "周杰伦", album: "叶惠美", durationMs: 269_000 };

test("songsFromSearch：client_search_cp 的 new_json=1 响应（实测形态）", () => {
  const got = songsFromSearch({ code: 0, data: { song: { list: [
    { id: 97773, mid: "0039MnYb0qxYhV", title: "晴天", interval: 269, singer: [{ name: "周杰伦" }], album: { name: "叶惠美" } },
    { id: 1, mid: "", title: "缺 mid 的丢掉" },
    { id: 2, mid: "m2", title: "合唱", singer: [{ name: "UMI" }, { name: " V " }] },
  ] } } });
  assert.deepEqual(got, [
    { source: "qq", songId: "0039MnYb0qxYhV", internalId: "97773", title: "晴天", artists: ["周杰伦"], album: "叶惠美", durationMs: 269_000 },
    { source: "qq", songId: "m2", internalId: "2", title: "合唱", artists: ["UMI", "V"], album: "" },
  ]);
});

// 取自 match_test.go TestQQSearchQueries。
test("searchQueries：去括号优先，歌手名为空时不留前导空格", () => {
  assert.deepEqual(searchQueries({ title: "Automatic (Remastered 2014)", artist: "宇多田ヒカル" }),
    ["宇多田ヒカル Automatic", "宇多田ヒカル Automatic (Remastered 2014)"]);
  assert.deepEqual(searchQueries({ title: "Automatic", artist: "" }), ["Automatic"]);
});

test("搜索：第一个主机挂了换下一个，Live 版排在原版后面", async () => {
  const ctx = fakeHttp((key) => {
    if (key === "shc.y.qq.com/soso/fcgi-bin/client_search_cp") return [502, ""];
    if (key === "c.y.qq.com/soso/fcgi-bin/client_search_cp") {
      return [200, { code: 0, data: { song: { list: [
        { id: 244115385, mid: "004Fs2FP1EvZYc", title: "晴天 (Live)", interval: 249, singer: [{ name: "周杰伦" }], album: { name: "周杰伦地表最强世界巡回演唱会" } },
        { id: 97773, mid: "0039MnYb0qxYhV", title: "晴天", interval: 269, singer: [{ name: "周杰伦" }], album: { name: "叶惠美" } },
      ] } } }];
    }
    return undefined;
  });
  const got = await qqSource.search(track, ctx);
  assert.deepEqual(got.map((c) => c.songId), ["0039MnYb0qxYhV", "004Fs2FP1EvZYc"]);
});

// 照 qqqrcline_test.go TestQQQRCLyricGivesLineLyric：网关给 QRC，同时交出逐字和压成的整行；不再问整行老接口。
test("取词：网关 GetPlayLyricInfo 解密 QRC，带上译文", async () => {
  clearQqSession();
  const trans = await encrypt("[ti:测试曲]\n[00:00.00]QQ音乐享有本翻译作品的著作权\n[00:01.00]First\n[00:02.00]Second\n[00:03.00]Third\n[00:04.00]Fourth");
  const ctx = fakeHttp((key, req) => {
    if (key === "u.y.qq.com/musicu:GetSession") return [200, sessionOk];
    if (key === "u.y.qq.com/musicu:GetPlayLyricInfo") {
      const body = JSON.parse(req.body!) as { comm: { sid: string; uid: string }; request: { param: { songID: number; songName: string } } };
      assert.equal(body.comm.sid, "s1");
      assert.equal(body.comm.uid, "6868018224", "uid 是数字，转成字符串带上");
      assert.equal(body.request.param.songID, 97773);
      assert.equal(atob(body.request.param.songName), "\xe6\x99\xb4\xe5\xa4\xa9", "歌名按 UTF-8 再 base64");
      return [200, musicuOk({ lyric: goQrcCipher, qrc_t: 1, lrc_t: 0, trans, roma: "" })];
    }
    return undefined;
  });
  const p = await qqSource.fetchLyrics(cand, track, ctx);
  assert.ok(p);
  assert.equal(p.lrc, qqLine);
  assert.equal(p.words?.length, 5);
  assert.deepEqual(p.words?.[1]?.words?.map((w) => w.text), ["第", "一", "句"]);
  assert.equal(p.translation, "[00:01.00]First\n[00:02.00]Second\n[00:03.00]Third\n[00:04.00]Fourth", "版权声明剔掉");
  assert.ok(!ctx.seen.some((k) => k.includes("fcg_query_lyric_new")), "QRC 给了整行就不再问老接口");

  // 会话缓存住：第二次取词不再 GetSession。
  ctx.seen.length = 0;
  await qqSource.fetchLyrics(cand, track, ctx);
  assert.deepEqual(ctx.seen, ["u.y.qq.com/musicu:GetPlayLyricInfo"]);
});

// 照 qqqrcline_test.go TestQQQRCLyricFallsBackToLyricDownload：拿不到会话时走 lyric_download.fcg，第一个主机拒了换下一个。
test("取词：网关没问成时走 lyric_download.fcg", async () => {
  clearQqSession();
  const lyricDownloadBody = '\n<!--\n<cmd value="1031" verson="4"><miniversion="1" /><result>0</result><lyric musicid="97773" encode="1">' +
    `<content type="file"><![CDATA[${goQrcCipher}]]></content>` +
    "<contentts type=\"file\"><![CDATA[[ti:测试曲]\n[00:00.00]QQ音乐享有本翻译作品的著作权\n[00:00.80]//\n[00:01.00]First line\n[00:02.00]Second line\n[00:03.00]Third line\n[00:04.00]Fourth line]]></contentts>" +
    "<contentroma type=\"file\"><![CDATA[]]></contentroma></lyric></cmd>\n-->\n";
  const ctx = fakeHttp((key, req) => {
    if (key.includes("/musicu:")) return [500, ""];
    // 第一个主机答了拒绝码（不是 0 有 / -1 查无）：算没问成，换下一个主机。
    if (key === "c.y.qq.com/qqmusic/fcgi-bin/lyric_download.fcg") return [200, "<!--<result>-9</result>-->"];
    if (key === "shc.y.qq.com/qqmusic/fcgi-bin/lyric_download.fcg") {
      assert.match(req.body ?? "", /musicid=97773/);
      return [200, lyricDownloadBody];
    }
    return undefined;
  });
  const p = await qqSource.fetchLyrics(cand, track, ctx);
  assert.equal(p?.lrc, qqLine);
  assert.equal(p?.words?.length, 5);
  assert.equal(p?.translation, "[00:01.00]First line\n[00:02.00]Second line\n[00:03.00]Third line\n[00:04.00]Fourth line");
});

test("取词：逐字两条路都没有整行时问整行老接口（JSONP 包裹）", async () => {
  clearQqSession();
  const ctx = fakeHttp((key) => {
    if (key === "u.y.qq.com/musicu:GetSession") return [200, sessionOk];
    if (key === "u.y.qq.com/musicu:GetPlayLyricInfo") return [200, musicuOk({ lyric: "", qrc_t: 0, lrc_t: 0, trans: "" })];
    if (key === "c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg") {
      return [200, 'MusicJsonCallback({"retcode":0,"code":0,"lyric":"[00:01.00]a\\n[00:02.00]b\\n[00:03.00]c"})'];
    }
    return undefined;
  });
  const p = await qqSource.fetchLyrics(cand, track, ctx);
  assert.deepEqual(p, { lrc: "[00:01.00]a\n[00:02.00]b\n[00:03.00]c" });
});

test("取词：整行老接口的风控码不当成「这首没词」，换下一个主机", async () => {
  clearQqSession();
  const ctx = fakeHttp((key) => {
    if (key.includes("/musicu:") || key.includes("lyric_download")) return [500, ""];
    if (key === "c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg") return [200, '{"code":-1310,"retcode":-1310}'];
    if (key === "shc.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg") return [200, '{"code":-1901,"retcode":-1901}'];
    return undefined;
  });
  const p = await qqSource.fetchLyrics(cand, track, ctx);
  assert.deepEqual(p, { lrc: "" }, "-1901 是这首没词：问成了，只是空");
  assert.ok(ctx.seen.includes("shc.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg"));
});

test("脏数据：搜索结果里类型不对的字段当没有，不抛错", () => {
  assert.deepEqual(songsFromSearch({ data: { song: { list: [
    null, "x", { mid: 9, title: "mid 不是字符串的不要" },
    { mid: "m", title: 5, singer: [{ name: 7 }, null, "x"], album: "y", interval: "269", id: "97773; drop" },
    { mid: "n", title: "好的", singer: "nope", id: 1.5, interval: -3 },
  ] } } }), [
    { source: "qq", songId: "m", title: "", artists: [], album: "" },
    { source: "qq", songId: "n", title: "好的", artists: [], album: "" },
  ]);
  assert.deepEqual(songsFromSearch(null), []);
  assert.deepEqual(songsFromSearch({ data: { song: { list: "nope" } } }), []);
});

test("对面答的是拒绝（风控码、不认的格式）：记成没问成，不当成这首没有", async () => {
  const run = async (route: Route, act: (ctx: SourceContext) => Promise<unknown>): Promise<number> => {
    clearQqSession();
    const ctx = fakeHttp(route);
    const stats = { failed: 0 };
    await act({ ...ctx, stats });
    return stats.failed;
  };
  // 搜索：两个主机都回 code 非 0
  assert.equal(await run((key) => (key.endsWith("client_search_cp") ? [200, { code: -10001 }] : undefined), (c) => qqSource.search(track, c)), 2);
  // 搜索：code 0、零首歌是真的没有，不记
  assert.equal(await run((key) => (key.endsWith("client_search_cp") ? [200, { code: 0, data: { song: { list: [] } } }] : undefined),
    (c) => qqSource.search(track, c)), 0);
  // 网关拒绝（三个主机）+ lyric_download 拒绝码（三个主机）+ 整行老接口风控码（三个主机）
  const refusedAll = await run((key) => {
    if (key.includes("/musicu:")) return [200, { code: 0, request: { code: 2000 } }];
    if (key.includes("lyric_download")) return [200, "<!--<result>-9</result>-->"];
    if (key.includes("fcg_query_lyric_new")) return [200, '{"code":-1310,"retcode":-1310}'];
    return undefined;
  }, (c) => qqSource.fetchLyrics(cand, track, c));
  assert.equal(refusedAll, 9);
  // 整行老接口回的不是 JSON
  const garbage = await run((key) => {
    if (key.includes("/musicu:")) return [200, sessionOk];
    if (key.includes("fcg_query_lyric_new")) return [200, "<html>blocked</html>"];
    return undefined;
  }, (c) => qqSource.fetchLyrics({ ...cand, internalId: undefined }, track, c));
  assert.ok(garbage >= 3, "三个主机都答非所问");
});

test("会话被对面作废：用旧会话没问成时换一个新的再问一次；刚拿的也不行就不再试", async () => {
  clearQqSession();
  let issued = 0;
  let valid = "s1";
  const ctx = fakeHttp((key, req) => {
    if (key === "u.y.qq.com/musicu:GetSession") {
      issued++;
      return [200, musicuOk({ session: { uid: 1, sid: `s${issued}`, userip: "1.1.1.1" } })];
    }
    if (key.endsWith("/musicu:GetPlayLyricInfo")) {
      const sid = (JSON.parse(req.body!) as { comm: { sid: string } }).comm.sid;
      if (sid !== valid) return [200, { code: 0, request: { code: 1000 } }];
      return [200, musicuOk({ lyric: goQrcCipher, qrc_t: 1, lrc_t: 0, trans: "", roma: "" })];
    }
    return undefined;
  });
  assert.equal((await qqSource.fetchLyrics(cand, track, ctx))?.words?.length, 5);
  assert.equal(issued, 1);

  // 对面把 s1 作废了：同一个进程里再取词，旧会话被拒 → 换 s2 → 拿到
  valid = "s2";
  ctx.seen.length = 0;
  assert.equal((await qqSource.fetchLyrics(cand, track, ctx))?.words?.length, 5);
  assert.equal(issued, 2);
  assert.deepEqual(ctx.seen.filter((k) => k.startsWith("u.y.qq.com")),
    ["u.y.qq.com/musicu:GetPlayLyricInfo", "u.y.qq.com/musicu:GetSession", "u.y.qq.com/musicu:GetPlayLyricInfo"]);

  // 刚拿的会话也被拒：不是会话的事，只多拿这一次，不来回要
  clearQqSession();
  valid = "never";
  issued = 0;
  await qqSource.fetchLyrics(cand, track, ctx);
  assert.equal(issued, 1);
});

test("会话存进 ctx.store：冷进程不用每首歌重拿；存盘里形状不对、过期的不用", async () => {
  const saved = new Map<string, unknown>();
  const store = { read: async (k: string) => saved.get(k) ?? null, write: async (k: string, v: unknown) => void (v === null ? saved.delete(k) : saved.set(k, v)) };
  let issued = 0;
  const ctx = fakeHttp((key, req) => {
    if (key === "u.y.qq.com/musicu:GetSession") {
      issued++;
      return [200, sessionOk];
    }
    if (key === "u.y.qq.com/musicu:GetPlayLyricInfo") {
      assert.equal((JSON.parse(req.body!) as { comm: { sid: string } }).comm.sid, "s1");
      return [200, musicuOk({ lyric: goQrcCipher, qrc_t: 1, lrc_t: 0, trans: "", roma: "" })];
    }
    return undefined;
  });
  clearQqSession();
  await qqSource.fetchLyrics(cand, track, { ...ctx, store });
  assert.equal(issued, 1);
  const kept = saved.get(QQ_SESSION_KEY) as { sid: string; uid: string; userip: string; at: number };
  assert.deepEqual([kept.sid, kept.uid, kept.userip], ["s1", "6868018224", "1.1.1.1"]);

  // 换了进程（内存里的没了）：读存盘的，不再 GetSession
  clearQqSession();
  assert.equal((await qqSource.fetchLyrics(cand, track, { ...ctx, store }))?.words?.length, 5);
  assert.equal(issued, 1, "用存盘的会话");

  for (const [label, bad] of [
    ["过期", { ...kept, at: Date.now() - 7 * 3600_000 }], ["时间在将来", { ...kept, at: Date.now() + 3600_000 }],
    ["sid 不是字符串", { ...kept, sid: 5 }], ["缺字段", { sid: "s1" }], ["不是对象", "s1"],
    ["uid 不是字符串", { ...kept, uid: 5 }], ["userip 是对象", { ...kept, userip: {} }],
  ] as const) {
    clearQqSession();
    saved.set(QQ_SESSION_KEY, bad);
    issued = 0;
    await qqSource.fetchLyrics(cand, track, { ...ctx, store });
    assert.equal(issued, 1, `${label}：重新拿`);
  }

  // 存盘读写抛错不拖累取词
  clearQqSession();
  const broken = { read: async () => Promise.reject(new Error("disk")), write: async () => Promise.reject(new Error("disk")) };
  assert.equal((await qqSource.fetchLyrics(cand, track, { ...ctx, store: broken }))?.words?.length, 5);
});

test("搜索结果没带数字 songID 时补查；补查回来的不是正整数就不拿去取逐字", async () => {
  const noId: SongCandidate = { ...cand, internalId: undefined };
  const route = (id: unknown): Route => (key, req) => {
    if (key.endsWith("fcg_play_single_song.fcg")) return [200, { code: 0, data: [{ id }] }];
    if (key === "u.y.qq.com/musicu:GetSession") return [200, sessionOk];
    if (key === "u.y.qq.com/musicu:GetPlayLyricInfo") {
      assert.equal((JSON.parse(req.body!) as { request: { param: { songID: number } } }).request.param.songID, 97773);
      return [200, musicuOk({ lyric: goQrcCipher, qrc_t: 1, lrc_t: 0, trans: "", roma: "" })];
    }
    if (key.includes("fcg_query_lyric_new")) return [200, '{"code":-1901}'];
    return undefined;
  };
  clearQqSession();
  const good = fakeHttp(route(97773));
  assert.equal((await qqSource.fetchLyrics(noId, track, good))?.words?.length, 5);
  for (const bad of ["97773&x=1", 1.5, -4, null, { id: 1 }]) {
    clearQqSession();
    const ctx = fakeHttp(route(bad));
    assert.deepEqual(await qqSource.fetchLyrics(noId, track, ctx), { lrc: "" }, JSON.stringify(bad));
    assert.ok(!ctx.seen.some((k) => k.includes("/musicu:") || k.includes("lyric_download")), "不拿坏的 id 去问");
  }
});

test("lyric_download 的正文解不开时，不把那串密文当纯文本歌词", async () => {
  clearQqSession();
  const body = (content: string): string => `<!--<result>0</result><content type="file"><![CDATA[${content}]]></content>-->`;
  const ctx = (content: string): SourceContext => fakeHttp((key) => {
    if (key.includes("/musicu:")) return [500, ""];
    if (key.includes("lyric_download")) return [200, body(content)];
    if (key.includes("fcg_query_lyric_new")) return [200, '{"code":-1901}'];
    return undefined;
  });
  assert.deepEqual(await qqSource.fetchLyrics(cand, track, ctx("DEADBEEF00112233445566778899AABB")), { lrc: "" });
  assert.deepEqual(await qqSource.fetchLyrics(cand, track, ctx("第一句\n第二句\n第三句")), { lrc: "", plain: "第一句\n第二句\n第三句" }, "明文照留");
});
