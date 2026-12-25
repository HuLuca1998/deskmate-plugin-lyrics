import { test } from "node:test";
import assert from "node:assert/strict";
import {
  albumScore, albumTokens, anyArtistMatches, artistMatches, bilingualTitleEqual, lyricTitleAccepted, normLoose,
  searchTitleVariants, titleMatchTierPoints, versionTagsMismatch,
} from "./names.ts";

test("normLoose：大小写、空白、标点、全角、变音都抹平", () => {
  assert.equal(normLoose("Blue  Gangsta"), "bluegangsta");
  assert.equal(normLoose("ＬＯＶＥ　１２"), "love12");
  assert.equal(normLoose("Beyoncé"), "beyonce");
  assert.equal(normLoose("Straße"), "strasse");
  assert.equal(normLoose("起源 (Live)"), "起源live");
});

// 取自 match_test.go TestVersionTagsMismatch，用例原样照抄。
test("versionTagsMismatch：另一次录音才算不一致", () => {
  const cases: [string, string, string, string, string, boolean][] = [
    ["正式版 vs Original Version", "Blue Gangsta", "", "Blue Gangsta (Original Version)", "", true],
    ["正式版 vs Demo", "Beat It", "", "Beat It (Demo)", "", true],
    ["正式版 vs Live", "Billie Jean", "", "Billie Jean (Live)", "", true],
    ["Demo vs 正式版", "Beat It (Demo)", "", "Beat It", "", true],
    ["Original Version vs 正式版", "Blue Gangsta (Original Version)", "", "Blue Gangsta", "", true],
    ["两边都是 Live", "Billie Jean (Live)", "", "Billie Jean [Live]", "", false],
    ["两边都干净", "Blue Gangsta", "", "Blue Gangsta", "", false],
    ["正式版 vs Remastered", "Thriller", "", "Thriller (2001 Remastered)", "", false],
    ["正式版 vs Deluxe", "Bad", "", "Bad (Deluxe Edition)", "", false],
    ["候选歌名为空", "Blue Gangsta", "", "", "", false],
    ["候选歌名只有空白", "Blue Gangsta", "", "   ", "", false],
    ["Live and Let Die 不是 live 版", "Live and Let Die", "", "Live and Let Die", "", false],
    ["正式版 vs 伴奏", "蜗牛 (伴奏)", "", "蜗牛", "", true],
    ["两边都是伴奏", "蜗牛 (伴奏)", "", "蜗牛 (伴奏)", "", false],
    ["不插电的夏天 不是不插电版", "不插电的夏天", "", "不插电的夏天", "", false],
    ["歌名干净但专辑是现场版", "1999", "The Hits/The B-Sides", "1999", "Nude Tour, 1990 (Remastered, Live On Broadcasting)", true],
    ["专辑对得上(连字符写法)", "1999", "The Hits/The B-Sides", "1999", "The Hits-The B-Sides", false],
    ["合集 vs 原始专辑", "1999", "The Hits/The B-Sides", "1999", "1999", false],
    ["限定词一个写歌名一个写专辑", "Layla (Acoustic)", "", "Layla", "Unplugged (Acoustic)", false],
    ["已知缺口:专辑名里的裸词限定词抓不到", "Come As You Are", "MTV Unplugged in New York", "Come As You Are", "Nevermind", false],
    ["专辑写 Remastered 不算版本差异", "Thriller", "Thriller", "Thriller", "Thriller (2001 Remastered Edition)", false],
    ["专辑名裸词 Alive 不算 live", "Song", "Alive", "Song", "Some Album", false],
    ["候选元数据全空", "Blue Gangsta", "Bad", "", "", false],
  ];
  for (const [label, lt, la, ct, ca, want] of cases) assert.equal(versionTagsMismatch(lt, la, ct, ca), want, label);
});

// 取自 match_test.go TestLyricTitleAccepted 与 lrclib_test.go TestLRCLIBTitleGate。
test("lyricTitleAccepted：相等或去括号后相等，绝不认子串", () => {
  const cases: [string, string, string, boolean][] = [
    ["完全一致", "In My Room", "In My Room", true],
    ["候选没有版本后缀:去括号后相等,认", "In My Room", "In My Room (Remastered 2014)", true],
    ["本地没有、候选有:同理", "In My Room (Remastered 2014)", "In My Room", true],
    ["两边括号内容不同但主名相同:认", "Hello (Live)", "Hello (Studio)", true],
    ["括号完全一致", "In My Room (Remastered 2014)", "In My Room (Remastered 2014)", true],
    ["大小写/空格不算差异", "never let go (remastered 2014)", "Never Let Go (Remastered 2014)", true],
    ["根本是两首歌", "First Love", "In My Room", false],
    ["子串:候选是本地的前缀,不认", "Real Love", "Real Love Baby", false],
    ["子串:本地是候选的前缀,不认", "Real Love Baby", "Real Love", false],
    ["子串:短词命中长曲名,不认", "Love", "Real Love", false],
    ["空串两侧都不认", "", "In My Room", false],
    ["双语后缀:候选带英文别名,认", "起源 Origin", "起源", true],
    ["双语后缀:反向(本地带别名),认", "起源", "起源 Origin", true],
    ["双语后缀 + 括号叠加,认", "起源 Origin (Live)", "起源", true],
    ["纯英文前缀关系仍不认", "Love Song", "Love", false],
    ["尾巴带数字不认", "起源2", "起源", false],
    ["尾巴含汉字不认", "起源之战", "起源", false],
    ["双语前缀:外文原名在前、中文名在括号里,认", "Bengawan Solo (美丽的梭罗河)", "美丽的梭罗河", true],
    ["双语前缀:不带括号,认", "Bengawan Solo 美丽的梭罗河", "美丽的梭罗河", true],
    ["双语前缀:反向,认", "美丽的梭罗河", "Bengawan Solo (美丽的梭罗河)", true],
    ["头上含汉字不认", "最后的起源", "起源", false],
    ["头上带数字不认", "2 起源", "起源", false],
    ["LRCLIB:空白差异归一化后相等", "Blue  Gangsta", "Blue Gangsta", true],
    ["LRCLIB:本地带括号后缀", "Blue Gangsta", "Blue Gangsta (feat. X)", true],
    ["LRCLIB:候选包含本地曲名", "Real Love", "Love", false],
    ["LRCLIB:完全不同", "Beat It", "Bad", false],
  ];
  for (const [label, cand, local, want] of cases) assert.equal(lyricTitleAccepted(cand, local), want, label);
  assert.equal(lyricTitleAccepted("In My Room", ""), false, "本地标题为空不该认");
  assert.equal(lyricTitleAccepted("Song", "Song feat. Someone"), true, "本地括号外的合作署名去掉再比");
});

// 取自 matchnormalize_test.go TestBilingualTitleTailIsNotAVersionTag。
test("bilingualTitleEqual：多出来的那段是版本词时不算别名", () => {
  assert.ok(!bilingualTitleEqual("稻香", "稻香live"));
  assert.ok(!bilingualTitleEqual("稻香", "稻香remix"));
  assert.ok(bilingualTitleEqual("稻香", "稻香ricefield"));
  assert.ok(!bilingualTitleEqual("稻香", "live稻香"));
  assert.ok(bilingualTitleEqual("美丽的梭罗河", "bengawansolo美丽的梭罗河"));
});

// 取自 match_test.go TestTitleMatchTierPoints。
test("titleMatchTierPoints：标题吻合梯度", () => {
  const cases: [string, string, string, number][] = [
    ["精确同名", "月食", "月食", 120],
    ["大小写与空白不敏感", "Blue  Gangsta", "blue gangsta", 120],
    ["feat 噪音括号升回精确档", "Song (feat. Rick Ross)", "Song", 120],
    ["版本括号只到括号档", "Song (Live)", "Song", 60],
    ["中英双语同名", "起源 Origin", "起源", 30],
    ["完全不同的歌名", "Another Tune", "Song", 0],
    ["候选没报标题", "", "Song", 0],
    ["中文版本括号只到括号档(伴奏)", "蜗牛 (伴奏)", "蜗牛", 60],
    ["中文版本括号只到括号档(伴奏版)", "蜗牛 (伴奏版)", "蜗牛", 60],
  ];
  for (const [label, cand, local, want] of cases) assert.equal(titleMatchTierPoints(cand, local), want, label);
});

// 取自 match_test.go TestAlbumTokensLatinCJKBoundary / TestAlbumScoreCrossScriptGlue。
test("albumTokens / albumScore", () => {
  const t1 = albumTokens("The One演唱会");
  assert.ok(t1.has("one") && t1.has("演唱会") && !t1.has("one演唱会"));
  const t2 = albumTokens("2011Live");
  assert.ok(t2.has("2011") && t2.has("live"));
  assert.deepEqual([...albumTokens("周杰伦地表最强世界巡回演唱会")], ["周杰伦地表最强世界巡回演唱会"]);
  assert.ok(albumScore("The One演唱会", "The One 周杰伦演唱会") >= 1);
  assert.equal(albumScore("八度空间", "The One 周杰伦演唱会"), 0);
  assert.equal(albumScore("U87", "U87"), 200);
  assert.equal(albumScore("1999 (Super Deluxe Edition)", "1999"), 100);
  assert.equal(albumScore("", "1999"), 0);
});

// 取自 matchnormalize_test.go 与 artistnameform_test.go（不依赖繁简转换、CV 署名展开的那部分）。
test("artistMatches：变音、合作署名、括号别名、CJK 旁空白", () => {
  const cases: [string, string, boolean][] = [
    ["Beyoncé", "Beyonce", true],
    ["Elley Duhé", "elley duhe", true],
    ["周杰伦-", "周杰伦", false],
    ["Beyoncé.", "Beyonce", false],
    ["水濑祈 (水瀬いのり)", "花澤香菜", false],
    ["歌手甲 (feat. 歌手乙)", "歌手乙", false],
    ["歌手甲 (别名甲)", "别名乙", false],
    ["歌手甲 (别名甲)", "歌手甲-", false],
    ["米津 玄師", "米津玄師", true],
    ["Khalil Fong & Fiona Sit", "Khalil Fong&Fiona Sit", true],
    ["周杰伦", "周 杰伦", true],
    ["周杰伦", "周杰伦 -", false],
    ["周杰伦", "周杰伦 、", false],
    ["G.E.M. 邓紫棋 & 林俊杰", "G.E.M.邓紫棋", true],
    ["丁世光(Dean Ting)", "丁世光", true],
    ["陈奕迅/王菲", "王菲", true],
    ["Yamê, Tiakola", "Yame/Tiakola", true],
    ["The Jackson 5", "Jackson 5", true],
    ["Simon and Garfunkel", "Simon", false],
  ];
  for (const [a, b, want] of cases) assert.equal(artistMatches(a, b), want, `${a} vs ${b}`);
  assert.ok(anyArtistMatches(["UMI", "V"], "UMI"));
  assert.ok(!anyArtistMatches(["Someone Else"], "Michael Jackson"));
});

// 取自 match_test.go TestSearchTitleVariants。
test("searchTitleVariants：版本限定词原样优先，噪音括号去掉优先", () => {
  const cases: [string, string, string[]][] = [
    ["没有括号:只有一条", "Automatic", ["Automatic"]],
    ["噪音括号:裸标题优先,原样作兜底", "Automatic (Remastered 2014)", ["Automatic", "Automatic (Remastered 2014)"]],
    ["方括号同样算", "Hold My Hand [feat. Akon]", ["Hold My Hand", "Hold My Hand [feat. Akon]"]],
    ["整个标题都在括号里", "(Untitled)", ["(Untitled)"]],
    ["空标题", "", [""]],
    ["版本限定词:原样优先", "Billie Jean (Single Version)", ["Billie Jean (Single Version)", "Billie Jean"]],
    ["live 同理", "Hello (Live)", ["Hello (Live)", "Hello"]],
    ["remaster 不算另一次录音", "Hello (Remastered 2015)", ["Hello", "Hello (Remastered 2015)"]],
    ["破折号写法的版本限定词", "Hello - Live at Wembley", ["Hello - Live at Wembley", "Hello"]],
    ["破折号写法的曲库噪音", "Hello - 2015 Remaster", ["Hello", "Hello - 2015 Remaster"]],
    ["破折号尾段不是限定词:不动", "Hello - Goodbye", ["Hello - Goodbye"]],
  ];
  for (const [label, title, want] of cases) assert.deepEqual(searchTitleVariants(title), want, label);
});

test("歌名门：破折号后缀（Spotify / Apple Music 的写法）当括号后缀认，尾段不是版本词的不动", () => {
  const cases: [string, string, boolean][] = [
    ["Hello", "Hello - 2011 Remaster", true],
    ["Hello", "Hello - Live", true],
    ["晴天", "晴天 - Live", true],
    ["Hello (Remastered 2011)", "Hello - 2011 Remaster", true],
    ["Hello - Live at Wembley", "Hello", true],
    ["Billie Jean", "Billie Jean - Single Version", true],
    ["Let It Go", 'Let It Go - From "Frozen"', true],
    ["Hello", "Hello - Goodbye", false],
    ["Goodbye", "Hello - Goodbye", false],
    ["Real Love", "Real Love Baby - Live", false],
  ];
  for (const [cand, local, want] of cases) assert.equal(lyricTitleAccepted(cand, local), want, `${cand} vs ${local}`);
  assert.equal(titleMatchTierPoints("Hello", "Hello - 2011 Remaster"), 120, "曲库噪音不降档");
  assert.equal(titleMatchTierPoints("Hello", "Hello - Live"), 60, "版本词只到括号档");
  assert.equal(titleMatchTierPoints("Hello", "Hello - Goodbye"), 0);
  assert.equal(versionTagsMismatch("Hello - Live", "", "Hello", ""), true, "过了门，版本差异照样扣分");
});

test("歌名门：纯符号、纯表情的歌名按原串比，不再一律不认", () => {
  for (const t of ["?", "÷", "…", "!!!", "❤️"]) {
    assert.equal(lyricTitleAccepted(t, t), true, t);
    assert.equal(titleMatchTierPoints(t, t), 120, t);
  }
  assert.equal(lyricTitleAccepted("？", "?"), true, "全角半角算同一个");
  assert.equal(lyricTitleAccepted("?", "!"), false);
  assert.equal(lyricTitleAccepted("?", "Hello"), false);
  assert.equal(lyricTitleAccepted("", ""), false);
  assert.equal(lyricTitleAccepted("   ", "  "), false);
});

test("变速版是另一条时间轴：加速 / 降速 / Nightcore 对原版算版本不一致", () => {
  assert.equal(versionTagsMismatch("Song (Sped Up)", "", "Song", ""), true);
  assert.equal(versionTagsMismatch("Song (Slowed + Reverb)", "", "Song", ""), true);
  assert.equal(versionTagsMismatch("Song - Nightcore", "", "Song", ""), true);
  assert.equal(versionTagsMismatch("歌 (加速版)", "", "歌", ""), true);
  assert.equal(versionTagsMismatch("歌 (0.8倍降速)", "", "歌 (降速版)", ""), false, "两边都是降速");
  assert.equal(versionTagsMismatch("Song (Sped Up)", "", "Song (Slowed)", ""), true, "加速和降速不是一回事");
  assert.equal(versionTagsMismatch("心跳加速", "", "心跳加速", ""), false, "歌名本身带这两个字的不算");
  assert.equal(titleMatchTierPoints("Song (Sped Up)", "Song"), 60);
});

test("歌手栏里写着合作者（feat. / ft.）、括号里是另一种写法的名字", () => {
  const cases: [string, string, boolean][] = [
    ["A feat. B", "A", true],
    ["A ft. B", "B", true],
    ["Alpha Featuring Beta", "alpha", true],
    ["BTS (방탄소년단)", "방탄소년단", true],
    ["방탄소년단", "BTS (방탄소년단)", true],
    ["Afeat. B", "A", false],
    ["Left Feature", "Left", false],
    ["マイケル・ジャクソン", "マイケル", false],
    ["泰勒·斯威夫特", "泰勒", false],
    ["歌手甲 (feat. 歌手乙)", "歌手乙", false],
    ["歌手甲 (别名甲)", "别名乙", false],
  ];
  for (const [a, b, want] of cases) assert.equal(artistMatches(a, b), want, `${a} vs ${b}`);
});
