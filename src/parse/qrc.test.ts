import { test } from "node:test";
import assert from "node:assert/strict";
import type { LyricLine } from "../model.ts";
import { auxiliaryToLrc, extractQrcLyricContent, parseLyricDownloadBody, parseQrc, qrcToLineLrc } from "./qrc.ts";

// 写回 YRC 文本，跟 Lyrimuse qrcToYRC 测试里的期望串逐字比对。
function toYrc(lines: LyricLine[]): string {
  return lines.map((l) => `[${l.startMs},${l.endMs - l.startMs}]` +
    (l.words ?? []).map((w) => `(${w.startMs},${w.endMs - w.startMs},0)${w.text}`).join("")).join("\n");
}

// ---- 取自 qrctoyrc_test.go ----

test("带括号的词照常切（Adele《River Lea》署名行）", () => {
  const qrc = "[0,6030]River (0,926)Lea (926,926)- (1852,926)Adele(2778,463) (3241,463)((3704,463)阿(4167,463)黛(4630,463)尔(5093,463))(5556,463)";
  assert.equal(toYrc(parseQrc(qrc)),
    "[0,6030](0,926,0)River (926,926,0)Lea (1852,926,0)- (2778,926,0)Adele (3704,463,0)((4167,463,0)阿(4630,463,0)黛(5093,463,0)尔(5556,463,0))");
});

test("纯空白词条在源头归并", () => {
  assert.equal(toYrc(parseQrc("[0,6030]Adele(2778,463) (3241,463)((3704,463)阿(4167,463)")),
    "[0,6030](2778,926,0)Adele (3704,463,0)((4167,463,0)阿");
});

test("常规一行：词在前、两数字标记在后", () => {
  const lines = parseQrc("[1000,2000]hello (0,500)world(500,600)");
  assert.equal(toYrc(lines), "[1000,2000](0,500,0)hello (500,600,0)world");
  assert.equal(lines[0]!.text, "hello world");
});

test("元数据行跳过、假名标注行摘掉", () => {
  const lines = parseQrc("[ti:River lea]\n[ar:Adele]\n[kana:1よ1ね]\n[1000,500]a(1000,500)");
  assert.equal(toYrc(lines), "[1000,500](1000,500,0)a");
});

// ---- 取自 qrcextract_test.go ----

test("LyricContent 里的字面双引号不截断正文，&quot; 反转义", () => {
  const xml = '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<QrcInfos><QrcHeadInfo SaveTime="1" Version="1"/><LyricInfo LyricCount="1">' +
    '<Lyric_1 LyricType="1" LyricContent="[48794,2069]And (48962,124)you say ' +
    '&quot;A&quot; "What have I got to lose" and more(1,2)\n' +
    "[51000,900]last line(51000,900)\n" +
    '"/>\n</LyricInfo>\n</QrcInfos>';
  const got = extractQrcLyricContent(xml);
  for (const want of ["What have I got to lose", "and more", "last line", '"A"']) assert.ok(got.includes(want), want);
  assert.ok(!got.includes('"/>'));
});

test("引号和自闭合之间有空白也认；没有 LyricContent 返回空串", () => {
  assert.equal(extractQrcLyricContent('<Lyric_1 LyricContent="[1,2]hi(1,2)" />'), "[1,2]hi(1,2)");
  assert.equal(extractQrcLyricContent('<QrcInfos><LyricInfo LyricCount="0"/></QrcInfos>'), "");
  assert.equal(extractQrcLyricContent(""), "");
});

test("多轨时只取第一轨", () => {
  const xml = '<Lyric_1 LyricType="1" LyricContent="[0,1]a(0,1)"/>\n<Lyric_2 LyricType="1" LyricContent="[0,1]b(0,1)"/>';
  assert.equal(extractQrcLyricContent(xml), "[0,1]a(0,1)");
});

// ---- 取自 qqqrcline_test.go 与 qqaux_test.go ----

const qqTestQRCContent = "[ti:测试曲]\n" +
  "[0,800]测试曲(0,400) - (400,100)歌手(500,300)\n" +
  "[1000,900]第(1000,300)一(1300,300)句(1600,300)\n" +
  "[2000,900]第(2000,300)二(2300,300)句(2600,300)\n" +
  "[3000,900]第(3000,300)三(3300,300)句(3600,300)\n" +
  "[4000,900]第(4000,300)四(4300,300)句(4600,300)";

test("QRC 压成整行 LRC", () => {
  assert.equal(qrcToLineLrc(qqTestQRCContent),
    "[00:00.000]测试曲 - 歌手\n[00:01.000]第一句\n[00:02.000]第二句\n[00:03.000]第三句\n[00:04.000]第四句");
  assert.equal(qrcToLineLrc("[0,529]Lemon - (0,33)米(33,66)津(99,33) ((232,33)よ(265,33)ね(298,33))(497,33)"),
    "[00:00.000]Lemon - 米津 (よね)", "正文括号不是计时标记");
});

test("译文轨：剔掉 [kana:]、// 占位、版权声明", () => {
  const plain = ["[ti:示例曲目]", "[ar:示例歌手]", "[kana:1よね1づ1けん1し]", "[offset:0]",
    "[00:00.00]QQ音乐享有本翻译作品的著作权", "[00:00.39]//", "[00:00.79]//",
    "[00:01.19]第一句译文", "[00:06.04]第二句 译文里带空格", "[00:08.51]第三句译文", "[00:10.00]   ", ""].join("\n");
  assert.equal(auxiliaryToLrc(plain),
    ["[offset:0]", "[00:01.19]第一句译文", "[00:06.04]第二句 译文里带空格", "[00:08.51]第三句译文"].join("\n"));
});

test("罗马音轨：QRC 包装 + 逐字计时压成逐行 LRC", () => {
  const content = ["[ti:示例曲目]", "[offset:0]", "[0,529](496,33)", "[530,529](970,88)",
    "[1547,1151]yu (1547,223)me (1771,152)na (1924,223)ra (2147,164)ba (2312,386)",
    "[62880,4001]do (62880,303)re (63184,351)ho (63536,167)do (63703,447)",
    "[125001,900]i (125001,184)ma (125185,191)"].join("\n");
  const xml = '<?xml version="1.0" encoding="utf-8"?>\n<QrcInfos><QrcHeadInfo SaveTime="1" Version="1"/><LyricInfo LyricCount="1">' +
    '<Lyric_1 LyricType="1" LyricContent="' + content + '\n"/>\n</LyricInfo>\n</QrcInfos>';
  assert.equal(auxiliaryToLrc(xml), ["[offset:0]", "[00:01.547]yu me na ra ba", "[01:02.880]do re ho do", "[02:05.001]i ma"].join("\n"));
});

test("清洗完不到 3 行带戳就当没有", () => {
  assert.equal(auxiliaryToLrc("[00:00.00]//\n[00:01.19]只有一句\n[00:02.00]只有两句"), "");
  assert.equal(auxiliaryToLrc(""), "");
});

// 取自 qqqrcline_test.go 的 qqTestLyricDownloadBody：包在注释里、带不合法的 `<miniversion="1" />`。
test("lyric_download.fcg 应答按标签抠 CDATA", () => {
  const body = '\n<!--\n<command-lable-xwl78-qq-music>\n<cmd value="1031" verson="4"><miniversion="1" /><result>0' +
    '</result><reason>success</reason><lyric musicid="97773" encode="1"><content type="file" mime="file" filescroll="3"><![CDATA[ABCD' +
    ']]></content><contentts type="file" mime="file"><![CDATA[[00:01.00]x' + "]]></contentts><contentroma type=\"file\" mime=\"file\"><![CDATA[" +
    "]]></contentroma></lyric></cmd>\n</command-lable-xwl78-qq-music>\n-->\n";
  assert.deepEqual(parseLyricDownloadBody(body), { result: "0", content: "ABCD", trans: "[00:01.00]x", roma: "" });
});

test("坏的数字实体原样留着，不让整份逐字跟着丢", () => {
  const wrap = (c: string): string => `<Lyric_1 LyricType="1" LyricContent="${c}"/>`;
  assert.equal(extractQrcLyricContent(wrap("[0,1]x&#99999999;(0,1)")), "[0,1]x&#99999999;(0,1)", "超出 Unicode 范围");
  assert.equal(extractQrcLyricContent(wrap("[0,1]x&#x110000;(0,1)")), "[0,1]x&#x110000;(0,1)");
  assert.equal(extractQrcLyricContent(wrap("[0,1]x&#xD800;(0,1)")), "[0,1]x&#xD800;(0,1)", "落单的代理项");
  assert.equal(extractQrcLyricContent(wrap("[0,1]x&#0;(0,1)")), "[0,1]x&#0;(0,1)");
  assert.equal(extractQrcLyricContent(wrap("[0,1]a&#x4f60;&#22909;&nbsp;b(0,1)")), "[0,1]a你好 b(0,1)", "正常的照转，&nbsp; 当空格");
  assert.equal(extractQrcLyricContent(wrap("[0,1]&amp;lt;(0,1)")), "[0,1]&lt;(0,1)", "不二次反转义");
});

test("辅助轨逐行都认：连着几行带时间戳的不会隔一行漏一行", () => {
  const lrc = Array.from({ length: 6 }, (_, i) => `[00:0${i + 1}.00]第 ${i + 1} 句`).join("\n");
  assert.equal(auxiliaryToLrc(lrc), lrc);
});
