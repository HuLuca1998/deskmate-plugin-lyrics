import assert from "node:assert/strict";
import { test } from "node:test";
import type { LyricLine } from "../model.ts";
import { clock, creditCount, lineIndexAt, msToNextLine, previousLine, secondLine, wordProgress } from "./timeline.ts";

const lines: LyricLine[] = [
  { startMs: 1000, endMs: 3000, text: "第一句", translation: "first" },
  { startMs: 3000, endMs: 5000, text: "  " },
  { startMs: 5000, endMs: 8000, text: "第三句" },
];

test("现在唱到第几句：第一句之前是 -1，正好在起点算这一句，最后一句之后停在最后一句", () => {
  assert.equal(lineIndexAt(lines, 0), -1);
  assert.equal(lineIndexAt(lines, 999), -1);
  assert.equal(lineIndexAt(lines, 1000), 0);
  assert.equal(lineIndexAt(lines, 2999), 0);
  assert.equal(lineIndexAt(lines, 3000), 1);
  assert.equal(lineIndexAt(lines, 99_999), 2);
  assert.equal(lineIndexAt([], 5000), -1);
});

test("一个字填到哪：没到 0、唱完 1、中间按比例；时长为 0 的字直接算唱完", () => {
  const w = { startMs: 1000, endMs: 2000 };
  assert.equal(wordProgress(w, 500), 0);
  assert.equal(wordProgress(w, 1500), 0.5);
  assert.equal(wordProgress(w, 2000), 1);
  assert.equal(wordProgress({ startMs: 1000, endMs: 1000 }, 1000), 0);
  assert.equal(wordProgress({ startMs: 1000, endMs: 1000 }, 1001), 1);
});

test("第二行：要译文有译文就放译文，没有就放下一句，跳过空行", () => {
  assert.equal(secondLine(lines, 0, "translation"), "first");
  assert.equal(secondLine(lines, 0, "next"), "第三句", "空行跳过");
  assert.equal(secondLine(lines, 2, "translation"), undefined, "最后一句后面没有了");
  assert.equal(secondLine(lines, -1, "next"), "第一句", "还没开始时放第一句");
});

test("上一句：跳过空行与署名行，第一句之前没有上一句", () => {
  assert.equal(previousLine(lines, 2, 0), "第一句", "跳过空行");
  assert.equal(previousLine(lines, 0, 0), undefined);
  assert.equal(previousLine(lines, 2, 1), undefined, "署名行不算上一句");
});

test("时间写成 m:ss", () => {
  assert.equal(clock(0), "0:00");
  assert.equal(clock(65_400), "1:05");
  assert.equal(clock(-5), "0:00");
});

test("署名行：只认开头那几行，歌词里带冒号的不算", () => {
  const mk = (text: string): LyricLine => ({ startMs: 0, endMs: 0, text });
  assert.equal(creditCount([mk("词：周杰伦"), mk("曲: 周杰伦"), mk(""), mk("编曲：林迈可"), mk("故事的小黄花")]), 4);
  assert.equal(creditCount([mk("故事的小黄花"), mk("词：周杰伦")]), 0, "第一句真歌词之后的不算");
  assert.equal(creditCount([mk("那天晚上我在路边听见他说：我爱你")]), 0, "冒号前太长的不算");
  assert.equal(creditCount([mk("Lyrics by: someone")]), 0, "冒号前带空格的不算");
  assert.equal(creditCount([]), 0);
});

test("下一句唤醒：起点前、正好起点、空行、倍速和末尾", () => {
  assert.equal(msToNextLine(lines, 0, 1), 1000);
  assert.equal(msToNextLine(lines, 1000, 1), 2000);
  assert.equal(msToNextLine(lines, 2000, 2), 500);
  assert.equal(msToNextLine(lines, 3000, 0.5), 4000);
  assert.equal(msToNextLine(lines, 5000, 1), undefined);
  assert.equal(msToNextLine([], 0, 1), undefined);
  assert.equal(msToNextLine(lines, 0, 0), undefined);
  assert.equal(msToNextLine(lines, 0, -1), undefined);
  assert.equal(msToNextLine(lines, 0, NaN), undefined);
  assert.equal(msToNextLine(lines, NaN, 1), undefined);
  assert.equal(msToNextLine(lines, 0, Infinity), undefined);
  assert.equal(msToNextLine([lines[0]!, lines[0]!, lines[2]!], 1000, 1), 4000);
});
