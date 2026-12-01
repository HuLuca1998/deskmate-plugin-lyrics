import { test } from "node:test";
import assert from "node:assert/strict";
import type { LyricLine } from "../model.ts";
import { parseYrc } from "./yrc.ts";

// 写回 YRC 文本，跟 Lyrimuse 测试里的期望串逐字比对。
function toYrc(lines: LyricLine[]): string {
  return lines.map((l) => `[${l.startMs},${l.endMs - l.startMs}]` +
    (l.words ?? []).map((w) => `(${w.startMs},${w.endMs - w.startMs},0)${w.text}`).join("")).join("\n");
}

test("基本形态：毫秒、绝对时间、行长决定行终点", () => {
  const lines = parseYrc("[11780,6580](11780,1480,0)我(13260,500,0)们\n[20000,1000](20000,1000,0)好");
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], {
    startMs: 11780, endMs: 18360, text: "我们",
    words: [{ text: "我", startMs: 11780, endMs: 13260 }, { text: "们", startMs: 13260, endMs: 13760 }],
  });
});

// 以下取自 yrcwhitespace_test.go，期望串原样照抄（末尾换行在统一模型里不存在，比较时去掉）。
test("空白词条并进前一个词，时长延到空白词的终点", () => {
  const lines = parseYrc("[1980,4087](1980,23,0)In(2003,165,0) (2168,24,0)the(2192,96,0) (2288,40,0)nick\n");
  assert.equal(toYrc(lines), "[1980,4087](1980,188,0)In (2168,120,0)the (2288,40,0)nick");
  assert.equal(lines[0]!.text, "In the nick");
});

test("空格并在词文本里、没有独立空白词条的逐字原样保留", () => {
  const lines = parseYrc("[ar:某人]\n[100,2000](100,300,0)word (500,300,0)gap留白 (1000,500,0)tail\n");
  assert.equal(toYrc(lines), "[100,2000](100,300,0)word (500,300,0)gap留白 (1000,500,0)tail");
});

test("行首就是空白词条：并给下一个词当前缀，时间不动", () => {
  assert.equal(toYrc(parseYrc("[0,1000](0,50,0) (50,200,0)hi\n")), "[0,1000](50,200,0) hi");
  assert.equal(toYrc(parseYrc("[1000,500](1000,100,0) (1100,100,0)词")), "[1000,500](1100,100,0) 词");
});

test("整行都是空白词条：没有正文，这一行丢掉", () => {
  assert.equal(parseYrc("[1000,500](1000,100,0) (1100,100,0) ").length, 0);
});

// 取自 yrcwhitespace_test.go TestNeteaseLookupMergesYRCWhitespaceTokens（《SPECIALZ》实测形态）：
// 开头的 JSON 署名行不是 `[数字,数字]` 开头，跳过；"U" 后面 3620ms 的空格并进 "U"。
test("网易云原生逐字：JSON 署名行跳过，空白词条在源头归并", () => {
  const yrc = '{"t":0,"c":[{"tx":"作词: "},{"tx":"常田大希"}]}' + "\n[11780,6580](11780,1480,0)“(13260,60,0)U (13320,3620,0) (16940,180,0)R (17120,140,0)MY";
  assert.equal(toYrc(parseYrc(yrc)), "[11780,6580](11780,1480,0)“(13260,3680,0)U  (16940,180,0)R (17120,140,0)MY");
});

// 取自 YRCParser.swift 的三处注释：字面括号、畸形两段式元组、行首残字。
test("词文本里的字面括号保留，畸形两段式元组切掉，行首残字并进第一个词", () => {
  const lines = parseYrc("[0,3000](0,500,0)(oh)(500,500,0)yeah(18040,2255)\n[5000,1000]歌名 (5100,400,0)正文(5500,500,0)");
  assert.deepEqual(lines[0]!.words!.map((w) => w.text), ["(oh)", "yeah"]);
  assert.deepEqual(lines[1]!.words![0], { text: "歌名 正文", startMs: 5000, endMs: 5500 });
});

test("CRLF 换行照样切行，乱序的行按起点排", () => {
  const lines = parseYrc("[2000,500](2000,500,0)b\r\n[1000,500](1000,500,0)a");
  assert.deepEqual(lines.map((l) => l.text), ["a", "b"]);
});
