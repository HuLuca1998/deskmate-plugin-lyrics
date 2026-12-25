import assert from "node:assert/strict";
import { test } from "node:test";
import type { LyricLine } from "../model.ts";
import {
  clock, creditCount, lineByKey, lineIndexAt, previousLine, secondLine, seekByKey, wordProgress, wordsPending,
} from "./timeline.ts";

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
  assert.equal(creditCount([mk("And then she told me: goodbye")]), 0, "冒号前带空格的一句话不算");
  assert.equal(creditCount([mk("Written by：Max Martin"), mk("Lyrics by: someone"), mk("Vocal：某某"), mk("OP：某公司"), mk("hello")]), 4, "英文写法、表里没有的名头");
  assert.equal(creditCount([]), 0);
});

test("署名行：QQ 的「歌名 - 歌手」抬头不再把后面的署名挡住", () => {
  const mk = (text: string): LyricLine => ({ startMs: 0, endMs: 0, text });
  const qq = [mk("晴天 - 周杰伦"), mk("词：周杰伦"), mk("曲：周杰伦"), mk("编曲：周杰伦"), mk("故事的小黄花")];
  assert.equal(creditCount(qq), 4, "抬头后面跟着署名：抬头和署名都不是歌词");
  // 抬头后面直接是歌词：要对得上正在放的这首才算抬头
  const bare = [mk("晴天 - 周杰伦"), mk("故事的小黄花"), mk("从出生那年就飘着")];
  assert.equal(creditCount(bare), 0, "没有旁证时不敢认");
  assert.equal(creditCount(bare, { title: "晴天", artist: "周杰伦" }), 1);
  assert.equal(creditCount([mk("合唱曲 - 甲/乙"), mk("第一句")], { title: "合唱曲", artist: "甲" }), 1, "歌手那半边一边包含另一边");
  assert.equal(creditCount(bare, { title: "别的歌", artist: "周杰伦" }), 0);
  assert.equal(creditCount(bare, { title: "晴天", artist: "别人" }), 0);
  assert.equal(creditCount(bare, { title: "晴天", artist: "" }), 0, "不知道歌手时不认");
  // 第一句就是带破折号的歌词
  const lyric = [mk("Hello - it's me"), mk("I was wondering")];
  assert.equal(creditCount(lyric, { title: "Hello", artist: "Adele" }), 0);
  // 抬头只认第一句；中间的「X - Y」是歌词
  assert.equal(creditCount([mk("词：甲"), mk("晴天 - 周杰伦"), mk("曲：乙"), mk("第一句")]), 1);
  assert.equal(creditCount([mk(""), mk("晴天 - 周杰伦"), mk(""), mk("词：周杰伦"), mk("第一句")]), 4, "夹着空行也认");
});

test("署名行：对唱标签和歌词里的对话不是署名", () => {
  const mk = (text: string): LyricLine => ({ startMs: 0, endMs: 0, text });
  assert.equal(creditCount([mk("他说：你好吗"), mk("我说：还好"), mk("然后")]), 0, "头两句是对话：以前被当署名，变小变灰");
  assert.equal(creditCount([mk("男：第一句"), mk("女：第二句")]), 0);
  assert.equal(creditCount([mk("词：甲"), mk("妈妈问：你去哪儿"), mk("第二句")]), 1, "署名之后的对话是第一句歌词");
});

test("逐帧只在这一句的字还没唱完时：唱过最后一个字（间奏、尾奏）就不用再逐帧", () => {
  const sung = { words: [{ text: "故", startMs: 1000, endMs: 1500 }, { text: "事", startMs: 1500, endMs: 2200 }] };
  assert.equal(wordsPending(sung, 900), true, "还没开始唱也要逐帧（马上就到）");
  assert.equal(wordsPending(sung, 1800), true);
  assert.equal(wordsPending(sung, 2199), true);
  assert.equal(wordsPending(sung, 2200), false, "最后一个字唱完");
  assert.equal(wordsPending(sung, 60_000), false, "间奏里");
  assert.equal(wordsPending({}, 100), false, "没有逐字的句子");
  assert.equal(wordsPending({ words: [] }, 100), false);
  assert.equal(wordsPending(undefined, 100), false);
});

test("进度条上的键：左右 5 秒、翻页 30 秒、Home 回开头，夹在头尾之间；End 和别的键不拦", () => {
  const d = 240_000;
  assert.equal(seekByKey("ArrowRight", 60_000, d), 65_000);
  assert.equal(seekByKey("ArrowUp", 60_000, d), 65_000);
  assert.equal(seekByKey("ArrowLeft", 60_000, d), 55_000);
  assert.equal(seekByKey("ArrowDown", 60_000, d), 55_000);
  assert.equal(seekByKey("PageUp", 60_000, d), 90_000);
  assert.equal(seekByKey("PageDown", 60_000, d), 30_000);
  assert.equal(seekByKey("Home", 60_000, d), 0);
  assert.equal(seekByKey("ArrowLeft", 2000, d), 0, "不退到负数");
  assert.equal(seekByKey("ArrowRight", 238_000, d), d, "不超过总长");
  assert.equal(seekByKey("End", 60_000, d), undefined, "跳到结尾等于切歌，不认");
  assert.equal(seekByKey("Enter", 60_000, d), undefined);
  assert.equal(seekByKey("a", 60_000, d), undefined);
  assert.equal(seekByKey("ArrowRight", 60_000, undefined), undefined, "不知道总长");
  assert.equal(seekByKey("ArrowRight", 60_000, 0), undefined);
  assert.equal(seekByKey("ArrowRight", Number.NaN, d), undefined);
});

test("歌词列表里的键：上下一句、Home / End 到头尾，署名行不停、不绕回", () => {
  // 10 句，前 2 句是署名
  assert.equal(lineByKey("ArrowDown", 4, 2, 10), 5);
  assert.equal(lineByKey("ArrowUp", 4, 2, 10), 3);
  assert.equal(lineByKey("ArrowUp", 2, 2, 10), 2, "第一句真歌词再往上不动");
  assert.equal(lineByKey("ArrowDown", 9, 2, 10), 9, "最后一句再往下不动");
  assert.equal(lineByKey("Home", 7, 2, 10), 2);
  assert.equal(lineByKey("End", 3, 2, 10), 9);
  assert.equal(lineByKey("ArrowDown", -1, 2, 10), 3, "还没开始唱（-1）从第一句真歌词算");
  assert.equal(lineByKey("ArrowUp", 0, 2, 10), 2);
  assert.equal(lineByKey("Enter", 4, 2, 10), undefined);
  assert.equal(lineByKey("ArrowDown", 0, 3, 3), undefined, "全是署名，没有可停的");
  assert.equal(lineByKey("ArrowDown", 0, 0, 0), undefined);
});
