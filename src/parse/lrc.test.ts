import { test } from "node:test";
import assert from "node:assert/strict";
import type { LyricLine } from "../model.ts";
import { formatLrcTimestamp, isTimedLrc, isTranslationNotice, lrcFracMs, parseLrc, parseLrcOffsetMs } from "./lrc.ts";

// 把逐字行写回 YRC 文本（`[行始,行长](词始,词长,0)词`），好跟 Lyrimuse 测试里的期望串逐字比对。
function toYrc(lines: LyricLine[]): string {
  return lines
    .map((l) => `[${l.startMs},${l.endMs - l.startMs}]` +
      (l.words ?? [{ text: l.text, startMs: l.startMs, endMs: l.endMs }])
        .map((w) => `(${w.startMs},${w.endMs - w.startMs},0)${w.text}`).join(""))
    .join("\n");
}

function texts(lines: LyricLine[]): string[] {
  return lines.map((l) => `${l.startMs} ${l.text}`);
}

// 取自 lrcfrac_test.go TestLRCFracMsMatchesApp。
test("lrcFracMs：小数 1~3 位右补零取前 3 位", () => {
  const cases: [string, number][] = [["", 0], ["5", 500], ["05", 50], ["50", 500], ["123", 123], ["1234", 123], ["0", 0]];
  for (const [input, want] of cases) assert.equal(lrcFracMs(input), want, input);
  assert.equal(parseLrc("[01:02.5]x\n")[0]?.startMs, 62500);
});

test("isTimedLrc：真的逐行带时间戳才算", () => {
  assert.ok(isTimedLrc("[00:01.00]line one\n[00:05.00]line two\n[00:09.00]line three\n"));
  assert.ok(!isTimedLrc("just words\nno timestamps"), "纯文本");
  assert.ok(!isTimedLrc("[00:00.00]作词: 甲\n第一句\n第二句\n第三句"), "只有开头一行署名挂了时间戳");
  assert.ok(!isTimedLrc("[00:00.00]a\n[00:00.00]b\n[00:00.00]c\n[00:00.00]d"), "全挂同一个时间戳");
  assert.ok(isTimedLrc("[00:01.00]a\n\n[00:02.00]b\n\n[00:03.00]c"), "空行不进分母");
  assert.ok(isTimedLrc("[00:01]a\n[00:02]b\n[00:03]c"), "没有小数的 [mm:ss] 也认");
  assert.ok(!isTimedLrc("[00:01.00]a\n[00:02.00]b"), "不到 3 行");
});

test("逐行 LRC：多时间戳展开、元信息行丢掉、亮到下一句", () => {
  const lines = parseLrc("[ti:Song]\n[ar:Someone]\n[00:12.00][01:30.50]chorus line\n[00:20.00]verse\n");
  assert.deepEqual(texts(lines), ["12000 chorus line", "20000 verse", "90500 chorus line"]);
  assert.equal(lines[0]!.endMs, 20000);
  assert.equal(lines[2]!.endMs, 95500, "最后一句没有下一句：起点 + 5 秒");
  assert.equal(lines[0]!.words, undefined);
});

test("逐行 LRC：只有时间戳的空行只当上一句终点，段落标记去掉", () => {
  const lines = parseLrc("[00:01.00]a\n[00:03.00]\n[00:10.00][[Chorus]] b\n[00:12.00]c");
  assert.deepEqual(texts(lines), ["1000 a", "10000 b", "12000 c"]);
  assert.equal(lines[0]!.endMs, 3000);
});

test("[offset:] 正数让歌词整体提前", () => {
  assert.equal(parseLrcOffsetMs("[offset:+200]"), 200);
  assert.equal(parseLrcOffsetMs("[offset:-300]"), -300);
  assert.equal(parseLrcOffsetMs("[offset:99999]"), 0, "超过 10 秒当畸形数据");
  const lines = parseLrc("[offset:500]\n[00:01.00]a\n[00:02.00]b");
  assert.deepEqual(texts(lines), ["500 a", "1500 b"]);
});

// 以下取自 wordtimedlrc_test.go，期望串原样照抄。
test("增强 LRC：末尾单独的时间标记是最后一个词的终点，没有就到下一行起点 / 上限", () => {
  const lines = parseLrc("[ti:Song]\n[00:12.00]<00:12.00>Hello <00:12.50>world <00:13.20>\n[00:14.00]<00:14.00>next <00:14.60>line");
  assert.equal(toYrc(lines), "[12000,1200](12000,500,0)Hello (12500,700,0)world \n[14000,5600](14000,600,0)next (14600,5000,0)line");
  assert.equal(lines[0]!.text, "Hello world");
});

test("行内方括号逐字：一行只出一次，行首到第一个标记之间的字是第一个词", () => {
  const lines = parseLrc("[00:12.00]Hello [00:12.50]world[00:13.20]\n[00:14.00]next [00:14.60]line[00:15.00]");
  assert.equal(toYrc(lines), "[12000,1200](12000,500,0)Hello (12500,700,0)world\n[14000,1000](14000,600,0)next (14600,400,0)line");
  assert.deepEqual(lines.map((l) => l.text), ["Hello world", "next line"]);
});

test("逐行 LRC（含压缩写法、正文里的尖括号）不出逐字", () => {
  for (const input of [
    "[00:12.00]Hello world\n[00:14.00]next line",
    "[00:12.00][01:30.50]chorus line\n[00:20.00]verse",
    "[00:12.00]I <3 you\n[00:14.00]a < b > c",
    "[ar:Someone]\n[offset:+200]\n[00:01.00]line",
  ]) {
    assert.ok(parseLrc(input).every((l) => l.words === undefined), input);
  }
  assert.deepEqual(parseLrc("[00:12.00]I <3 you\n[00:14.00]a < b > c").map((l) => l.text), ["I <3 you", "a < b > c"]);
});

test("小数 1~3 位、冒号分隔都认", () => {
  assert.equal(toYrc(parseLrc("[01:02.5]<01:02.5>a <01:02.50>b <01:03.250>c <01:04:1>")),
    "[62500,1600](62500,0,0)a (62500,750,0)b (63250,850,0)c ");
});

test("逐字行不到一半：只洗正文、不给逐字", () => {
  const lines = parseLrc("[00:01.00]one\n[00:02.00]two\n[00:03.00]<00:03.00>three <00:03.50>more\n[00:05.00]four");
  assert.deepEqual(texts(lines), ["1000 one", "2000 two", "3000 three more", "5000 four"]);
  assert.ok(lines.every((l) => l.words === undefined));
});

test("词序倒退的行去掉标记、当整行", () => {
  const lines = parseLrc("[00:12.00]<00:13.00>late <00:12.10>early\n[00:20.00]<00:20.00>ok <00:20.50>fine");
  assert.equal(toYrc(lines), "[12000,5000](12000,5000,0)late early\n[20000,5500](20000,500,0)ok (20500,5000,0)fine");
  assert.equal(lines[0]!.words, undefined, "统一模型里整行那句不带 words");
});

test("最后一个词没写终点：到下一行起点，下一行太远就到上限", () => {
  assert.equal(toYrc(parseLrc("[00:10.00]<00:10.00>a <00:10.40>b\n[00:12.00]<00:12.00>c <00:12.30>d\n[00:30.00]<00:30.00>e <00:30.20>f")),
    "[10000,2000](10000,400,0)a (10400,1600,0)b\n[12000,5300](12000,300,0)c (12300,5000,0)d\n[30000,5200](30000,200,0)e (30200,5000,0)f");
});

test("formatLrcTimestamp 与 isTranslationNotice", () => {
  assert.equal(formatLrcTimestamp(800), "[00:00.80]");
  assert.equal(formatLrcTimestamp(62345), "[01:02.34]");
  // 取自 shared/lyric-notices.json 的 drop / keep 例句。
  assert.ok(isTranslationNotice("QQ音乐享有本翻译作品的著作权"));
  assert.ok(isTranslationNotice("以下歌词翻译由文曲大模型提供"));
  assert.ok(!isTranslationNotice("翻译你眼里的作品"));
  assert.ok(!isTranslationNotice("我在QQ音乐上听到这首歌"));
});
