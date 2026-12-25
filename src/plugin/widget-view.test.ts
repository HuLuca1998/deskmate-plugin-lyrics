import assert from "node:assert/strict";
import { test } from "node:test";
import type { LyricLine, Lyrics } from "../model.ts";
import type { NowPlaying } from "./deskmate.ts";
import { readSettings } from "./settings.ts";
import { fitLines, lyricsView, type TimedLine, timedLines, VIEW_BUDGET } from "./widget-view.ts";

const line = (startMs: number, text: string, extra: Partial<LyricLine> = {}): LyricLine => ({
  startMs,
  endMs: startMs + 2000,
  text,
  ...extra,
});

const np: NowPlaying = {
  trackKey: "k",
  title: "晴天",
  artist: "周杰伦",
  durationMs: 269_000,
  positionMs: 10_000,
  atMs: 1000,
  rate: 1,
  playing: true,
  player: "test",
};

const synced = (lines: LyricLine[]): Lyrics => ({ source: "qq", songId: "1", lines, synced: true, wordByWord: false });

// Deskmate client/src/widgets/read-view.ts 的 readLines 收不收：照着它的规矩查一遍
function hostAccepts(lines: readonly TimedLine[]): boolean {
  if (lines.length > 400) return false;
  let last = 0;
  for (const l of lines) {
    if (l.text.length > 500 || l.startMs < 0 || l.startMs < last) return false;
    last = l.startMs;
    if (l.words && (l.words.length > 200 || l.words.some((w) => w.endMs < w.startMs || w.text.length > 500)))
      return false;
  }
  return true;
}

test("整首：第一句之前、署名行、空行都显示歌名，连着的并成一句；上下两行和宿主默认的不一样才写 prev / next", () => {
  const lines = [
    line(0, "词：周杰伦"),
    line(500, "曲：周杰伦"),
    line(3000, "故事的小黄花", { translation: "little flower" }),
    line(6000, "从出生那年就飘着"),
    line(9000, "  "),
    line(9500, ""),
    line(12_000, "童年的荡秋千"),
  ];
  const out = timedLines(lines, "晴天 — 周杰伦", 0, "translation");
  assert.deepEqual(
    out.map((l) => [l.text, l.startMs, l.prev, l.next]),
    [
      ["晴天 — 周杰伦", 0, undefined, undefined],
      ["故事的小黄花", 3000, "", "little flower"],
      ["从出生那年就飘着", 6000, undefined, "童年的荡秋千"],
      ["晴天 — 周杰伦", 9000, undefined, undefined],
      ["童年的荡秋千", 12_000, "从出生那年就飘着", undefined],
    ],
  );
  const next = timedLines(lines, "晴天 — 周杰伦", 0, "next");
  assert.equal(next[1]?.next, undefined, "选了下一句：和宿主默认一样，不写");
});

test("偏移折进时间：正数提前，夹到 0 以上且不倒退，逐字一起挪", () => {
  const lines = [
    line(1000, "一", { words: [{ text: "一", startMs: 1000, endMs: 1800 }] }),
    line(1200, "二"),
    line(5000, "三"),
  ];
  const out = timedLines(lines, "歌", 1500, "next");
  assert.deepEqual(
    out.map((l) => l.startMs),
    [0, 0, 3500],
  );
  assert.equal(out[0]?.text, "一", "和开头补的歌名同一刻开始：歌名那句不要");
  assert.deepEqual(out[0]?.words, [{ text: "一", startMs: 0, endMs: 300 }]);
  assert.deepEqual(
    timedLines(lines, "歌", -2000, "next").map((l) => l.startMs),
    [0, 3000, 3200, 7000],
    "负数是推后",
  );
});

test("组件内容：带 trackKey、真实进度和整首；暂停 rate 是 0；纯文本或没歌词只交歌名", () => {
  const lyrics = synced([line(1000, "第一句"), line(8000, "第二句"), line(15_000, "第三句")]);
  const settings = readSettings({ offset: 0 });
  const v = lyricsView(np, lyrics, settings, 0, 3000);
  assert.equal(v.trackKey, "k");
  assert.equal(v.positionMs, 12_000);
  assert.equal(v.atMs, 3000);
  assert.equal(v.rate, 1);
  assert.equal(v.line.text, "第二句");
  assert.equal(v.prev, "第一句");
  assert.equal(v.next, "第三句");
  assert.deepEqual(
    v.lines?.map((l) => l.text),
    ["晴天 — 周杰伦", "第一句", "第二句", "第三句"],
  );
  const offset = lyricsView(np, lyrics, readSettings({ offset: 1 }), 500, 3000);
  assert.equal(offset.positionMs, 12_000, "偏移不加在进度上");
  assert.deepEqual(
    offset.lines?.map((l) => [l.text, l.startMs]),
    [
      ["第一句", 0],
      ["第二句", 6500],
      ["第三句", 13_500],
    ],
  );
  assert.equal(lyricsView({ ...np, playing: false, rate: 0 }, lyrics, settings, 0, 3000).rate, 0);
  const none = lyricsView(np, null, settings, 0, 3000);
  assert.deepEqual(none, { shape: "lyrics", line: { text: "晴天 — 周杰伦" }, trackKey: "k", positionMs: 12_000, atMs: 3000, rate: 1 });
  assert.equal(lyricsView(np, { ...lyrics, synced: false }, settings, 0, 3000).lines, undefined);
});

// 一首每句 n 个字、每个字都带时间的歌
function bigSong(count: number, words: number): Lyrics {
  const lines = Array.from({ length: count }, (_, i) => {
    const start = i * 3000;
    const ws = Array.from({ length: words }, (_, k) => ({
      text: "字",
      startMs: start + k * 100,
      endMs: start + k * 100 + 100,
    }));
    return line(start, `第${i}句${"字".repeat(words)}`, { words: ws });
  });
  return { ...synced(lines), wordByWord: true };
}

test("超了宿主的 64 KB：先去掉唱过的逐字，再全去掉逐字，再从上一句起截；每一步都不超、宿主都收", () => {
  const timed = timedLines(bigSong(60, 10).lines, "歌", 0, "next");
  const base = { shape: "lyrics", line: { text: "" }, positionMs: 0, atMs: 0, rate: 1 };
  const size = (lines: TimedLine[]) => JSON.stringify({ ...base, lines }).length;
  const full = size(timed);
  assert.deepEqual(fitLines(base, timed, 30, full), timed, "放得下就整首原样");

  const ahead = fitLines(base, timed, 30, full - 1);
  assert.equal(ahead.length, timed.length);
  assert.ok(ahead.slice(0, 30).every((l) => !l.words), "唱过的不带逐字");
  assert.ok(ahead.slice(30).every((l) => l.words?.length), "当前句往后还带逐字");

  const plainSize = size(timed.map(({ words: _, ...l }) => l));
  const plain = fitLines(base, timed, 30, plainSize);
  assert.equal(plain.length, timed.length);
  assert.ok(plain.every((l) => !l.words));

  const cut = fitLines(base, timed, 30, Math.floor(plainSize / 2));
  assert.deepEqual(cut[0], plain[29], "从上一句起");
  assert.ok(size(cut) <= Math.floor(plainSize / 2));
  assert.ok(cut.length > 1 && cut.length < timed.length - 29);
});

test("超过 400 句：从上一句起留 400 句", () => {
  const timed = timedLines(bigSong(450, 0).lines, "歌", 0, "next");
  const base = { shape: "lyrics" };
  assert.equal(fitLines(base, timed, 10).length, 400);
  assert.equal(fitLines(base, timed, 10)[0], timed[9]);
  assert.equal(fitLines(base, timed, 440)[0], timed.at(-400), "靠近末尾就留最后 400 句");
});

test("很长的逐字歌词：交出去的整份在宿主上限内、每一项宿主都收", () => {
  const song = bigSong(120, 12);
  for (const at of [0, 100_000, 330_000]) {
    const v = lyricsView({ ...np, positionMs: at, atMs: 0 }, song, readSettings({}), 0, 0);
    const json = JSON.stringify({ ...v, controls: true, transparent: true });
    assert.ok(json.length <= 64 * 1024, `${json.length}`);
    assert.ok(JSON.stringify(v).length <= VIEW_BUDGET);
    assert.ok(v.lines && v.lines.length > 0 && hostAccepts(v.lines));
    if (at === 330_000) assert.ok(v.lines.at(-1)?.words?.length, "唱到后面了：往后的逐字放得下就留着");
  }
  const huge = lyricsView(np, bigSong(400, 200), readSettings({}), 0, 0);
  assert.ok(JSON.stringify(huge).length <= VIEW_BUDGET && huge.lines && hostAccepts(huge.lines));
  const tooMany = lyricsView(np, bigSong(10, 201), readSettings({}), 0, 0);
  assert.ok(tooMany.lines?.every((l) => !l.words), "一句超过 200 个字的只留句级");
});

test("QQ 的歌词：开头的「歌名 - 歌手」抬头和词曲署名都不当歌词交给组件", () => {
  const qq = [
    line(0, "晴天 - 周杰伦", { words: [{ text: "晴天 - 周杰伦", startMs: 0, endMs: 800 }] }),
    line(1000, "词：周杰伦"),
    line(2000, "曲：周杰伦"),
    line(29_000, "故事的小黄花"),
    line(32_000, "从出生那年就飘着"),
  ];
  const view = lyricsView({ ...np, positionMs: 1500 }, synced(qq), readSettings({}), 0, 1000);
  assert.deepEqual(view.lines?.map((l) => l.text), ["晴天 — 周杰伦", "故事的小黄花", "从出生那年就飘着"]);
  assert.equal(view.line.text, "晴天 — 周杰伦", "还在署名里：大字是歌名，不是「词：周杰伦」");
  assert.equal(view.line.words, undefined);
  // 抬头后面直接是歌词（没有署名行）：靠正在放的这首的歌名歌手认出来
  const bare = [line(0, "晴天 - 周杰伦"), line(29_000, "故事的小黄花"), line(32_000, "从出生那年就飘着")];
  const out = lyricsView({ ...np, positionMs: 100 }, synced(bare), readSettings({}), 0, 1000);
  assert.deepEqual(out.lines?.map((l) => l.text), ["晴天 — 周杰伦", "故事的小黄花", "从出生那年就飘着"]);
});
