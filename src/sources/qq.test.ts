import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest, HttpResponse, SourceContext } from "../http.ts";
import type { SongCandidate } from "../match.ts";
import { bytesToHex, qm3desEncrypt, qrcKey } from "../crypto/des3.ts";
import { goQrcCipher } from "../crypto/des3.fixture.ts";
import { clearQqSession, qqSource, searchQueries, songsFromSearch } from "./qq.ts";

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
