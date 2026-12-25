import { test } from "node:test";
import assert from "node:assert/strict";
import type { SourceName, Track } from "./model.ts";
import {
  contentLineCount, isCreditLine, isCreditOnlyLrc, isDialogueLine, isRelaxedCreditLine, lastLrcTimestampSecs, mayBeOtherVersion,
  rankSongCandidates, scoreCandidate, sourceReportsAnotherRecording, usableWordTiming,
  type LyricsPayload, type ScoreTerm, type SongCandidate,
} from "./match.ts";
import { parseYrc } from "./parse/yrc.ts";

function cand(over: Partial<SongCandidate> = {}): SongCandidate {
  return { source: "qq", songId: "1", title: "", artists: [], album: "", ...over };
}

function track(title: string, durationSecs: number, album = "", artist = "someone"): Track {
  return { title, artist, album, durationMs: durationSecs * 1000 };
}

function find(terms: ScoreTerm[], kind: string): number | undefined {
  return terms.find((t) => t.kind === kind)?.points;
}

// 取自 match_test.go TestIsCreditOnlyLRC，用例原样照抄。
test("isCreditOnlyLrc：职员表、纯音乐占位、元信息开头的署名都判废，真歌词不误伤", () => {
  const cases: [string, string, boolean][] = [
    ["完整虚构制作人员名单", "[00:00.00]作曲: 甲\n[00:01.00]制作人: 乙\n[00:02.00]指挥: 丙\n[00:03.00]混音师: 丁\n[00:04.00]贝斯: 戊\n" +
      "[00:05.00]中提琴: 己\n[00:06.00]吉他: 庚\n[00:07.00]大提琴: 辛\n[04:35.19]母带工程师: 壬", true],
    ["网易云纯音乐占位", "[00:00.00]作曲: 甲\n[00:01.00]纯音乐，请欣赏\n[04:00.00]制作人: 乙", true],
    ["英文写法", "[00:00.00]composed by: 甲\n[04:00.00]produced by: 乙", true],
    ["元信息标签开头,其余全是署名", "[ti:占位曲 (伴奏)]\n[ar:甲/乙]\n[al:占位专辑]\n[by:]\n[offset:0]\n[00:00.77]占位曲 (伴奏) - 甲/乙\n" +
      "[00:04.01]制作人/作曲/编曲：甲\n[00:06.77]作词：丙/丁\n[00:10.51]演唱：戊\n[00:20.98]混音：己\n[00:22.22]母带：庚", true],
    ["元信息标签开头的真歌词", "[ti:占位曲]\n[ar:甲]\n[al:占位专辑]\n[by:]\n[offset:0]\n[00:00.00]作词: 甲\n" +
      "[00:10.00]占位歌词行一二三四五六\n[00:20.00]占位歌词行七八九十十一\n[00:30.00]占位歌词行十二十三十四十五", false],
    ["真正的歌词正文", "[00:00.00]作词: 甲\n[00:10.00]占位歌词行一二三四五六\n[00:20.00]占位歌词行七八九十十一\n[00:30.00]占位歌词行十二十三十四十五", false],
  ];
  for (const [label, lrc, want] of cases) assert.equal(isCreditOnlyLrc(lrc), want, label);
});

// 取自 languageversion_test.go / lyricmarker_test.go / matchnormalize_test.go 的末句时间戳用例。
test("lastLrcTimestampSecs：跳过尾部署名、标记行、空白行，压缩写法取最大", () => {
  assert.equal(lastLrcTimestampSecs("[00:13.23]我唱得不够动人\n[03:14.97]而你那呵欠绝得不能绝\n[03:19.53]绝到溶掉我\n[03:39.53]监制：陈辉阳\n"), 199.53);
  assert.equal(lastLrcTimestampSecs("[00:10.00]男：第一句\n[00:20.00]女：第二句\n[00:30.00]男：第三句\n[00:40.00]女：最后一句\n"), 40, "对唱标签不是署名");
  assert.equal(lastLrcTimestampSecs("[00:00.00]作词 : 林夕\n[00:01.00]作曲 : 陈辉阳\n"), undefined);
  const near = (got: number | undefined, want: number, label: string): void =>
    assert.ok(got !== undefined && Math.abs(got - want) < 0.001, `${label}: ${got} vs ${want}`);
  near(lastLrcTimestampSecs("[00:04.74]Overtime\n[03:19.47]Yes sir\n[03:52.70][Outro]\n[04:30.00]…\n"), 199.47, "标记行");
  near(lastLrcTimestampSecs("[00:10.00][02:50.00]副歌\n[01:00.00]主歌\n[01:10.00]桥段"), 170, "压缩");
  near(lastLrcTimestampSecs("[02:40.82][01:15.68]副歌\n[00:30.00]主歌\n[00:40.00]桥段"), 160.82, "倒序");
  near(lastLrcTimestampSecs("[00:10.00]a\n[00:20.00]b\n[03:00.00]"), 20, "空白尾行");
  near(lastLrcTimestampSecs("[00:10.00]a\n[00:20.00]b\n[00:40.00]作曲：某某"), 20, "尾部署名");
  near(lastLrcTimestampSecs("[00:10]a\n[01:05]b\n[00:30]c"), 65, "不带小数");
  near(lastLrcTimestampSecs("[00:01.5]a\n[00:02.50]b\n[00:03.500]c"), 3.5, "小数位数");
});

// 取自 match_test.go TestSourceReportsAnotherRecording。
test("sourceReportsAnotherRecording：差 12% 以上才算另一次录音", () => {
  const cases: [number, number, boolean][] = [[282, 332.107, true], [332, 332.107, false], [0, 332, false], [300, 0, false], [300, 338, false]];
  for (const [src, dur, want] of cases) assert.equal(sourceReportsAnotherRecording(src, dur), want, `${src}/${dur}`);
});

// 取自 wordtiming_test.go TestUsableWordTiming。
test("usableWordTiming：逐字至少覆盖到整行歌词末尾的一半", () => {
  const lrcTo = (sec: number): string => {
    let s = "";
    for (let i = 0; i <= sec; i += 10) s += `[${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.00]line ${i}\n`;
    return s;
  };
  const yrcTo = (ms: number): string => {
    let s = "";
    for (let i = 0; i <= ms; i += 10000) s += `[${i},900](${i},900,0)word\n`;
    return s;
  };
  const lyrics = lrcTo(260);
  const cases: [string, string, boolean][] = [
    ["截断到 19%", yrcTo(50_000), false], ["正常 85%", yrcTo(222_000), true], ["完整", yrcTo(260_000), true],
    ["恰好过线 50%", yrcTo(130_000), true], ["差一点 49%", yrcTo(127_000), false], ["空", "", false],
  ];
  for (const [label, yrc, want] of cases) assert.equal(usableWordTiming(lyrics, parseYrc(yrc)), want, label);
  assert.ok(usableWordTiming("", parseYrc(yrcTo(50_000))), "整行歌词没有时间戳时放行");
});

const goodLrc = "[00:00.00]a\n" + "[00:10.00]x\n".repeat(47) + "[03:20.00]end";

// 取自 match_test.go TestScoreLyricCandidateRejectsCreditOnlyLyrics / TestScoringAfter20260809Review。
test("打分：职员表、纯文本判 -1；来源不加分；时长不符重扣而不否决", () => {
  const credits = "[00:00.00]作曲: 甲\n[00:01.00]制作人: 乙\n[00:02.00]指挥: 丙\n[00:03.00]混音师: 丁\n[00:04.00]贝斯: 戊\n" +
    "[00:05.00]中提琴: 己\n[00:06.00]吉他: 庚\n[00:07.00]大提琴: 辛\n[04:35.19]母带工程师: 壬";
  assert.equal(scoreCandidate(track("Instrumental Track", 275.19), cand({ source: "netease" }), { lrc: credits }).score, -1);
  assert.equal(scoreCandidate(track("song", 200), cand(), { lrc: "just words\nno timestamps" }).score, -1);
  assert.equal(scoreCandidate(track("song", 200), cand(), { lrc: "", plain: "just words" }).terms[0]?.kind, "rejectPlainTextOnly");
  // 本地时长未知时没有「提不出末句」那道兜底，全靠「是否真的逐行带时间」这一关。
  const loose = scoreCandidate(track("song", 0), cand(), { lrc: "[00:00.00]作词: 甲\n第一句\n第二句\n第三句" });
  assert.deepEqual([loose.score, loose.terms[0]?.kind], [-1, "rejectNotTimed"], "只有一行署名挂了时间戳");

  const scores = (["netease", "qq", "lrclib"] as SourceName[]).map((source) =>
    scoreCandidate(track("song", 200), cand({ source }), { lrc: goodLrc }).score);
  assert.ok(scores.every((s) => s === scores[0]), "同一份歌词换个来源分数就变了: " + scores.join(","));

  const off = scoreCandidate(track("song", 200), cand(), { lrc: "[00:00.00]a\n[00:30.00]b\n[01:00.00]c" });
  assert.ok(off.score >= 1, "时长不符不该判 -1");
  assert.ok((find(off.terms, "durationOff") ?? 0) < 0, "要记下「时长不符」这一项");
  assert.ok(off.score < scores[0]!, "时长不符的候选不该压过时长吻合的");
});

// 取自 match_test.go TestScoreLyricCandidatePenalizesWrongVersion。
test("打分：版本限定词对不上要拉开决定性差距，但仍留至少 1 分", () => {
  const lrc = "[00:01.00]line one\n[00:05.00]line two\n[00:09.00]line three\n";
  const payload: LyricsPayload = { lrc, words: parseYrc("[1000,8000](1000,8000,0)x") };
  const t = { title: "Blue Gangsta", artist: "Michael Jackson", album: "", durationMs: 9000 };
  const gs = scoreCandidate(t, cand({ title: "Blue Gangsta" }), payload).score;
  const bs = scoreCandidate(t, cand({ title: "Blue Gangsta (Original Version)" }), payload).score;
  assert.ok(gs > bs, `${gs} > ${bs}`);
  assert.ok(bs >= 1);
  assert.ok(gs - bs >= 400, `差距只有 ${gs - bs}`);
});

// 取自 match_test.go TestOvershootPenalty / TestAlbumAffinityTerm。
test("打分：末句超过曲长 5 秒以上记 -700；专辑亲和只加不减", () => {
  const over = "[00:01.00]aaa bbb ccc\n[01:50.00]ddd eee fff\n[01:55.00]ggg hhh iii";
  assert.equal(find(scoreCandidate(track("song", 100), cand(), { lrc: over }).terms, "durationOvershoot"), -700);

  const lyr = "[00:10.00]first real line here\n[00:20.00]second real line here\n[00:30.00]third real line here";
  const albumOf = (album: string): number | undefined =>
    find(scoreCandidate({ title: "song", artist: "someone", album: "实况电影" }, cand({ album }), { lrc: lyr }).terms, "album");
  assert.equal(albumOf("实况电影"), 150);
  assert.equal(albumOf(""), undefined, "候选没报专辑是零证据");
  assert.equal(albumOf("Totally Different"), undefined, "对不上不扣分");
});

test("打分：可用的逐字 +400、译文 +50、源自报另一次录音 -400", () => {
  const lyr = "[00:10.00]first real line here\n[00:20.00]second real line here\n[00:30.00]third real line here";
  const t = track("song", 0);
  const base = scoreCandidate(t, cand(), { lrc: lyr }).score;
  assert.equal(scoreCandidate(t, cand(), { lrc: lyr, words: parseYrc("[10000,25000](10000,25000,0)x") }).score - base, 400);
  assert.equal(scoreCandidate(t, cand(), { lrc: lyr, words: parseYrc("[1000,1000](1000,1000,0)x") }).score - base, 0, "残缺的逐字不加分");
  assert.equal(scoreCandidate(t, cand(), { lrc: lyr, translation: lyr }).score - base, 50);
  const withDur = scoreCandidate(track("song", 300), cand({ durationMs: 200_000 }), { lrc: lyr });
  assert.equal(find(withDur.terms, "sourceDurationOff"), -400);
});

test("打分：本地是伴奏版时人声歌词不能用", () => {
  assert.equal(scoreCandidate(track("蜗牛 (伴奏)", 200), cand({ title: "蜗牛" }), { lrc: goodLrc }).terms[0]?.kind, "rejectInstrumentalTrack");
});

// 照 lrclib_test.go TestPickLRCLIBSearchResult 的形状：脏数据、时长、歌手、近似曲名。
test("rankSongCandidates：身份门 + 自报时长对得上的排前面", () => {
  const item = (title: string, durationSecs: number, artist = "Michael Jackson"): SongCandidate =>
    cand({ title, artists: [artist], album: "XSCAPE", durationMs: durationSecs * 1000, songId: `${title}/${durationSecs}` });
  const t = { title: "Blue Gangsta", artist: "Michael Jackson", durationMs: 255_000 };
  assert.deepEqual(rankSongCandidates([item("Blue Gangsta", 4), item("Blue Gangsta", 257)], t).map((c) => c.durationMs), [257_000, 4_000]);
  assert.deepEqual(rankSongCandidates([item("Blue Gangsta", 270), item("Blue Gangsta", 256), item("Blue Gangsta", 240)], t)
    .map((c) => c.durationMs), [256_000, 270_000, 240_000], "时长差一样时保持搜索结果的先后");
  assert.equal(rankSongCandidates([item("Blue Gangsta", 255, "Someone Else")], t).length, 0, "歌手对不上");
  assert.equal(rankSongCandidates([item("Real Love", 255)], { ...t, title: "Love" }).length, 0, "同歌手的近似曲名");
  assert.equal(rankSongCandidates([item("Blue Gangsta (Live)", 255), item("Blue Gangsta", 255)], t)[0]!.title, "Blue Gangsta", "精确同名优先");
  // 自报时长是第一排序键：差 12% 以上的同名条目排到时长对得上的条目后面，哪怕它标题档更高。
  assert.deepEqual(rankSongCandidates([item("Blue Gangsta", 400), item("Blue Gangsta (Remix)", 256)], t).map((c) => c.durationMs),
    [256_000, 400_000]);
});

test("对话体的歌不是职员表：「我说：…」「妈妈问：…」算歌词，真的署名照旧", () => {
  const talk = "[00:01.00]我说：你好\n[00:02.00]你说：再见\n[00:03.00]他说：好的\n[00:04.00]她说：不要";
  assert.equal(isCreditOnlyLrc(talk), false);
  assert.equal(contentLineCount(talk), 4);
  assert.equal(lastLrcTimestampSecs(talk), 4, "末句也算数");
  for (const line of ["我说：你好", "妈妈问：你去哪儿", "老师讲:要听话", "他答：不知道", "外婆：你吃了吗？", "阿姨：快跑！", "古人曰：学而时习之"]) {
    assert.equal(isDialogueLine(line), true, line);
    assert.equal(isCreditLine(line), false, line);
    assert.equal(isRelaxedCreditLine(line), false, line);
  }
  for (const line of ["作词：周杰伦", "演唱：甲", "主唱：乙", "母带工程师：丙", "制作人 : 丁", "指挥: 戊", "和声编写：己/庚", "OP：某某公司",
    "演唱：Wham!", "作曲：P!nk"]) {
    assert.equal(isDialogueLine(line), false, line);
    assert.equal(isRelaxedCreditLine(line), true, line);
  }
  // 同一个人名反复出现（对唱 / 对话写成「小明：…」）：不是职务
  const roles = "[00:01.00]小明：今天天气真好\n[00:02.00]小红：是啊出去走走\n[00:03.00]小明：去哪里好呢\n[00:04.00]小红：随便\n[00:05.00]小明：那就公园\n[00:06.00]小红：走吧";
  assert.equal(isCreditOnlyLrc(roles), false);
  // 职员表里碰巧有个职务写了两遍：还是职员表
  assert.equal(isCreditOnlyLrc("[00:00.00]作曲：甲\n[00:01.00]吉他：乙\n[00:02.00]吉他：丙\n[00:03.00]和声：丁\n[00:04.00]和声：戊\n[00:05.00]混音：己"), true);
  // 冒号前有空白的写法（宽松版多认的那一档）也不误伤对话
  assert.equal(isRelaxedCreditLine("妈妈说 ：你好"), false);
  assert.equal(isRelaxedCreditLine("制作人 ：甲"), true);
});

test("mayBeOtherVersion：版本词不一致、末句超出曲长、源报的是另一次录音才算；只是尾奏长不算", () => {
  const terms = (...kinds: string[]): ScoreTerm[] => kinds.map((kind) => ({ kind, points: -1 }));
  assert.equal(mayBeOtherVersion(terms("duration", "lines", "titleMatch"), true), false);
  assert.equal(mayBeOtherVersion(terms("versionTags"), true), true);
  assert.equal(mayBeOtherVersion(terms("durationOvershoot"), true), true);
  assert.equal(mayBeOtherVersion(terms("sourceDurationOff"), true), true);
  assert.equal(mayBeOtherVersion(terms("durationOff", "lines"), true), false, "源报的曲长对得上：只是尾奏长");
  assert.equal(mayBeOtherVersion(terms("durationOff", "lines"), false), true, "源没报曲长、没法旁证");
  assert.equal(mayBeOtherVersion([], false), false);

  // 接到真的打分上：本地现场版 330 秒，候选是 200 秒的录音室版
  const lrc = "[00:01.00]a\n[01:00.00]b\n[02:00.00]c\n[03:10.00]d";
  const live = scoreCandidate(track("Song (Live)", 330), cand({ title: "Song", durationMs: 200_000 }), { lrc });
  assert.equal(live.score, 1, "扣到底还是能用");
  assert.equal(mayBeOtherVersion(live.terms, true), true);
  // 6 分半的歌、词在 4 分 20 秒唱完（尾奏两分钟），源报的曲长一样：不算
  const outro = scoreCandidate(track("Song", 390), cand({ title: "Song", durationMs: 390_000 }), { lrc: "[00:10.00]a\n[02:00.00]b\n[04:20.00]c" });
  assert.equal(find(outro.terms, "durationOff"), -500);
  assert.equal(mayBeOtherVersion(outro.terms, true), false);
});
