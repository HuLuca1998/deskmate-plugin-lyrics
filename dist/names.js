// 歌名、歌手、专辑名的归一化与比对：判「源曲库里这一条是不是本地这首歌」。
//
// 移植自 Yudaotor/lyrimuse 的 lyrimuse-engine：
//   match.go   normLoose、stripParens、parentheticalSegments、titleQualifierSegments、albumTokens、albumScore、
//              distinctRecordingVersionTags 及版本限定词那一套、versionTagsMismatch、lyricTitleAccepted、
//              titleMatchTierPoints、bilingualTitleEqual、stripTitleFeatCredit、artistMatches、artistCreditParts
//   fold.go    foldDiacritics、foldFullwidthAlnum、looseKeyRune
//   artistnameform.go  artistMatchKey、artistSpacingKey
// 没搬的见 README「与 Lyrimuse 的差异」：繁简转换、语种版本、编号冲突、CV 署名、歌手别名表等。
// ---- 归一化 ----
// foldFullwidthAlnum（fold.go）：全角字母数字折半角、全角空格折普通空格。日文标签常这么写，各源曲库多是半角。
function foldFullwidth(s) {
    return s.replace(/[　０-９Ａ-Ｚａ-ｚ]/g, (c) => (c === "　" ? " " : String.fromCharCode(c.charCodeAt(0) - 0xfee0)));
}
// foldDiacritics（fold.go）的替代：Go 版是一张逐字符表；这里用 NFD 拆开后去掉「写不写两可」的组合符号
// （Inherited 文字属性：拉丁、希腊、西里尔的变音，假名浊点），再补几个拆不开的连字。婆罗米系、泰文的元音符号是拼写的一部分，留着。
const ligatures = { "ß": "ss", "æ": "ae", "œ": "oe", "ø": "o", "đ": "d", "ł": "l", "þ": "th", "ð": "d", "ı": "i" };
export function foldDiacritics(s) {
    return s.normalize("NFD").replace(/[\p{Script=Inherited}\p{Script=Hebrew}\p{Script=Arabic}](?<=\p{M})/gu, "")
        .replace(/[ßæœøđłþðı]/g, (c) => ligatures[c] ?? c).normalize("NFC");
}
// normLoose（match.go）：比对键。全角折半角、小写、去变音，只留字母数字（和该留的组合符号）。
// 「(Radio Edit)」与「Radio Edit」、「:」与「/」、大小写、空格差异都在这一步抹平。
export function normLoose(s) {
    return foldDiacritics(foldFullwidth(s).toLowerCase()).replace(/[^\p{L}\p{N}\p{M}]/gu, "");
}
export function containsHan(s) {
    return /\p{Script=Han}/u.test(s);
}
function isCjk(c) {
    return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c);
}
const openBrackets = "([{（【［｛";
const closeBrackets = ")]}）】］｝";
// stripParens（match.go）：去掉所有括号段（半角全角都认），空白折叠。曲名常带「(with Akon)」「[feat. X]」「(Radio Edit)」这类噪音。
export function stripParens(s, open = openBrackets, close = closeBrackets) {
    let out = "";
    let depth = 0;
    for (const c of s) {
        if (open.includes(c))
            depth++;
        else if (close.includes(c))
            depth = Math.max(0, depth - 1);
        else if (depth === 0)
            out += c;
    }
    return out.split(/\s+/).filter(Boolean).join(" ");
}
// parentheticalSegments（match.go）：最外层括号里的各段文本；没闭合的最后一段也算。
export function parentheticalSegments(s) {
    const out = [];
    let cur = "";
    let depth = 0;
    for (const c of s) {
        if (openBrackets.includes(c)) {
            depth++;
            if (depth === 1) {
                cur = "";
                continue;
            }
        }
        else if (closeBrackets.includes(c) && depth > 0) {
            depth--;
            if (depth === 0) {
                out.push(cur);
                continue;
            }
        }
        if (depth > 0)
            cur += c;
    }
    if (depth > 0 && cur !== "")
        out.push(cur);
    return out;
}
// titleQualifierSegments（match.go）：版本限定词该出现的位置——括号段，加上最后一个「 - 」之后那段。
// 只看这些位置，才不会把「Live and Let Die」「Demolition」认成 live / demo。
function titleQualifierSegments(title) {
    const segs = parentheticalSegments(title);
    const i = title.lastIndexOf(" - ");
    if (i >= 0)
        segs.push(title.slice(i + 3));
    return segs;
}
// ---- 专辑 ----
const albumStop = new Set(["the", "a", "an", "and", "of", "in", "on", "at", "to", "for", "with", "book", "vol",
    "volume", "disc", "cd", "edition", "deluxe", "remastered", "part", "pt", "feat", "ft", "i", "ii", "iii", "iv"]);
function charKind(c) {
    if (/\p{N}/u.test(c))
        return "digit";
    if (/\p{L}/u.test(c))
        return isCjk(c) ? "cjk" : "latin";
    return "none";
}
// 按文字类别切词：非字母数字处断开，数字与字母、拉丁与 CJK 交界处也断开（「2011Live」「The One演唱会」）。CJK 内部不切。
function scriptTokens(s) {
    const toks = [];
    let cur = "";
    let prev = "none";
    for (const c of foldDiacritics(s.toLowerCase())) {
        const k = charKind(c);
        if (k === "none" || (prev !== "none" && k !== prev)) {
            if (cur)
                toks.push(cur);
            cur = "";
        }
        if (k !== "none")
            cur += c;
        prev = k;
    }
    if (cur)
        toks.push(cur);
    return toks;
}
// albumTokens（match.go）：专辑名的有效词元，单字和虚词不算。
export function albumTokens(s) {
    return new Set(scriptTokens(s).filter((t) => [...t].length > 1 && !albumStop.has(t)));
}
// albumScore（match.go）：200 = 归一化后相等；100 = 一边包含另一边；否则 = 共享词元数；0 = 无关。
// 完全相等必须严格高于包含：短专辑名「1999」几乎被所有重发版包含，同分的话原版会被顶掉。
export function albumScore(candidate, target) {
    if (!candidate || !target)
        return 0;
    const nc = normLoose(candidate);
    const nt = normLoose(target);
    if (nc === nt)
        return 200;
    if (nc && nt && (nc.includes(nt) || nt.includes(nc)))
        return 100;
    const ct = albumTokens(candidate);
    let n = 0;
    for (const t of albumTokens(target))
        if (ct.has(t))
            n++;
    return n;
}
// ---- 版本限定词 ----
// distinctRecordingVersionTags（match.go）：「另一次录音」的限定词。remaster / deluxe / feat. 是同一次录音的不同发行，故意不在表里。
const versionTags = ["demo", "original version", "single version", "live", "unplugged", "acoustic", "instrumental", "karaoke",
    "remix", "extended", "radio edit", "alternate", "alternative version", "rehearsal", "reprise", "a cappella", "acapella",
    "club mix", "radio mix", "house mix", "dub mix", "dance mix", "vocal mix", "club edit",
    "现场", "不插电", "伴奏", "纯音乐", "清唱", "混音", "加长版", "阿卡贝拉", "排练",
    "day version", "night version", "edit", "dj mix", "continuous mix", "inst", "off vocal", "offvocal", "オフボーカル",
    // 变速版：时间轴整体拉长或压短，配原版的词句句都对不上（Lyrimuse 的表里没有，这里补上）
    "sped up", "speed up", "nightcore", "slowed", "加速", "倍速", "降速", "慢速"];
const versionTagAliases = {
    "现场": "live", "不插电": "unplugged", "伴奏": "instrumental", "纯音乐": "instrumental", "inst": "instrumental",
    "off vocal": "instrumental", "offvocal": "instrumental", "オフボーカル": "instrumental", "清唱": "a cappella",
    "阿卡贝拉": "a cappella", "acapella": "a cappella", "混音": "remix", "加长版": "extended", "排练": "rehearsal",
    "continuous mix": "dj mix",
    "speed up": "sped up", "nightcore": "sped up", "加速": "sped up", "倍速": "sped up", "降速": "slowed", "慢速": "slowed",
};
const versionTagWordForms = { remix: ["remixes", "remixed"], demo: ["demos"] };
const cjkLiveMarkers = ["现场", "演唱会", "音乐会"];
function isAsciiTag(tag) {
    return /^[\x00-\x7f]*$/.test(tag);
}
// tokensContainVersionTag（match.go）：拉丁限定词按整词序列比，「Alive」不算 live。
function tokensContain(toks, tag) {
    const tagToks = tag.split(" ");
    const last = tagToks.length - 1;
    for (let i = 0; i + tagToks.length <= toks.length; i++) {
        if (tagToks.every((tt, j) => toks[i + j] === tt || (j === last && (versionTagWordForms[tt] ?? []).includes(toks[i + j])))) {
            return true;
        }
    }
    return false;
}
function segmentVersionTags(segs) {
    const out = new Set();
    for (const seg of segs) {
        const n = normLoose(seg);
        if (!n)
            continue;
        const toks = scriptTokens(seg);
        for (const tag of versionTags) {
            const hit = isAsciiTag(tag) ? tokensContain(toks, tag) : n.includes(normLoose(tag));
            if (hit)
                out.add(versionTagAliases[tag] ?? tag);
        }
        if (/dj[\p{L}0-9.]*版/u.test(n))
            out.add("dj混音");
        if (n === "mixed")
            out.add("dj mix");
        if (n.includes("演唱会") && !n.includes("主题曲"))
            out.add("live");
    }
    return out;
}
// titleVersionTags（match.go）：歌名（或专辑名）里声明的版本。
export function titleVersionTags(title) {
    return segmentVersionTags(titleQualifierSegments(title));
}
// recordingVersionTags（match.go）：歌名与专辑名合起来声明的版本；专辑名带中文现场标记（演唱会 / 现场 / 音乐会）视同 live。
export function recordingVersionTags(title, album) {
    const out = titleVersionTags(title);
    for (const t of titleVersionTags(album))
        out.add(t);
    if (!out.has("live")) {
        const marked = [...albumTokens(stripParens(album))].some((t) => cjkLiveMarkers.some((m) => t.includes(m)));
        const qualified = [title, album].some((s) => titleQualifierSegments(s).some((seg) => cjkLiveMarkers.some((m) => normLoose(seg).endsWith(m))));
        if (marked || qualified)
            out.add("live");
    }
    return out;
}
// versionTagsMismatch（match.go）：本地与候选声明的版本集合不一致 = 另一次录音（Live、Demo、伴奏……），时间轴对不上。
// 候选歌名和专辑都没报时没有证据，不算不一致。
export function versionTagsMismatch(localTitle, localAlbum, candTitle, candAlbum) {
    if (candTitle.trim() === "" && candAlbum.trim() === "")
        return false;
    const local = recordingVersionTags(localTitle, localAlbum);
    const cand = recordingVersionTags(candTitle, candAlbum);
    if (local.size !== cand.size)
        return true;
    for (const t of local)
        if (!cand.has(t))
            return true;
    return false;
}
// ---- 歌名 ----
// latinAliasPart（match.go）：双语标题里多出来的那段能不能当外文别名——全是拉丁字母，且不正好是个版本限定词（「稻香 Live」是另一个版本）。
function latinAliasPart(part) {
    if (!/^[a-z]+$/.test(part))
        return false;
    return !versionTags.some((tag) => isAsciiTag(tag) && part === normLoose(tag));
}
// bilingualTitleEqual（match.go）：「起源」与「起源 Origin」、「美丽的梭罗河」与「Bengawan Solo 美丽的梭罗河」。
// 短的那个要含汉字，多出来的只能是一段纯字母的前缀或后缀（「起源2」「起源之战」是另一首歌）。参数是 normLoose 过的。
export function bilingualTitleEqual(a, b) {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    if (!short || short.length === long.length || !containsHan(short))
        return false;
    if (long.startsWith(short))
        return latinAliasPart(long.slice(short.length));
    if (long.endsWith(short))
        return latinAliasPart(long.slice(0, long.length - short.length));
    return false;
}
// stripTitleFeatCredit（match.go）：去掉括号外的「feat. X」合作署名。
function stripFeat(title) {
    const m = /\b(?:featuring|feat\.|feat\b|ft\.|ft\b)\s*[\p{L}\p{N}]/iu.exec(title);
    if (!m || title.slice(0, m.index).trim() === "")
        return undefined;
    return title.slice(0, m.index);
}
// 归一化后什么都不剩的歌名（《÷》《?》《…》《!!!》这类纯符号、纯表情）：没法按字母数字比，退回「去掉空白后的原串相等」。
function symbolTitleEqual(a, b) {
    const ka = foldFullwidth(a).normalize("NFKC").replace(/\s+/g, "");
    const kb = foldFullwidth(b).normalize("NFKC").replace(/\s+/g, "");
    return ka !== "" && ka === kb;
}
// lyricTitleAccepted（match.go）：曲名过不过门。只认「归一化后相等」「各自去括号后相等」「双语别名」，
// **绝不认任意子串包含**——「Real Love」不能命中「Real Love Baby」。真正的版本差异交给 versionTagsMismatch 去扣分。
// 破折号后缀（Spotify / Apple Music 的「Hello - 2011 Remaster」「Hello - Live」）先当成括号写法再比：
// 只在尾段是版本词或曲库噪音时才转（dashTailAsBracket），「Hello - Goodbye」不动。
export function lyricTitleAccepted(candTitle, localTitle) {
    const nc = normLoose(candTitle);
    const nl = normLoose(localTitle);
    if (!nc || !nl)
        return !nc && !nl && symbolTitleEqual(candTitle, localTitle);
    if (nc === nl)
        return true;
    const cand = dashTailAsBracket(candTitle);
    const local = dashTailAsBracket(localTitle);
    const sc = normLoose(stripParens(cand));
    const sl = normLoose(stripParens(local));
    if (sc && sl && sc === sl)
        return true;
    // 本地歌名括号外带合作署名时，两边都去掉再比（只在本地带着时：本地「X」对候选「X feat. Y」可能是另一次录音）。
    const fl = stripFeat(stripParens(local));
    if (fl !== undefined) {
        const fc = stripFeat(stripParens(cand)) ?? stripParens(cand);
        if (normLoose(fc) && normLoose(fc) === normLoose(fl))
            return true;
    }
    return bilingualTitleEqual(sc, sl) || bilingualTitleEqual(nc, nl);
}
// titleMatchTierPoints（match.go）：标题吻合梯度。精确同名 120；去括号后相等且括号里没有版本词（纯噪音如 feat.）也 120，
// 有版本词 60；双语别名 30；其余 0。破折号后缀同样先当括号写法。
export function titleMatchTierPoints(candTitle, localTitle) {
    const nc = normLoose(candTitle);
    const nl = normLoose(localTitle);
    if (!nc || !nl)
        return !nc && !nl && symbolTitleEqual(candTitle, localTitle) ? 120 : 0;
    if (nc === nl)
        return 120;
    const cand = dashTailAsBracket(candTitle);
    const local = dashTailAsBracket(localTitle);
    const sc = normLoose(stripParens(cand));
    const sl = normLoose(stripParens(local));
    if (sc && sl && sc === sl) {
        const ct = segmentVersionTags(parentheticalSegments(cand));
        const lt = segmentVersionTags(parentheticalSegments(local));
        return ct.size === 0 && lt.size === 0 ? 120 : 60;
    }
    return bilingualTitleEqual(sc, sl) || bilingualTitleEqual(nc, nl) ? 30 : 0;
}
// ---- 歌手 ----
// artistMatchKey（artistnameform.go）：全角折半角、去变音、小写、去首尾空白。
function artistKey(s) {
    return foldDiacritics(foldFullwidth(s).toLowerCase()).trim();
}
// artistSpacingKey（artistnameform.go）：挨着汉字、假名、谚文和「&」的空白去掉（「G.E.M. 鄧紫棋」对「G.E.M.邓紫棋」）。
function spacingKey(s) {
    return s.replace(/\s+/g, (sp, off, all) => {
        const before = all[off - 1] ?? "";
        const after = all[off + sp.length] ?? "";
        return before === "&" || after === "&" || isCjk(before) || isCjk(after) ? "" : sp;
    });
}
// artistCreditParts（match.go）：合作署名按 / 、 & , ， × ＆ ／ ; ； 拆开（isArtistCreditMatchSep）。
// 只切出一段时不算（「周杰伦、」这种尾随分隔符是仿冒号特征）。「and」「x」这类词不当分隔符：「Simon and Garfunkel」是一个组合。
// 播放器常把合作者写进歌手栏（「A feat. B」「A ft. B」）：这几个词两边有空白时也当分隔。「・」「·」是外文人名里的间隔号，不拆。
function creditParts(s) {
    return s.split(/[/、&,，×＆／;；]|\s+(?:featuring|feat\.?|ft\.?)\s+/i).map((p) => p.trim()).filter(Boolean);
}
// 半角括号里的各段（「BTS (방탄소년단)」的「방탄소년단」）：括号里也是这个人的名字时，对面只写了那一半也该认。
function parenAliases(s) {
    return [...s.matchAll(/[([{]([^()[\]{}]+)[)\]}]/g)].map((m) => m[1].trim()).filter(Boolean);
}
// artistMatches（match.go，删减版）：同一组演唱者。整串相等、合作署名里有一段相等、去半角括号别名后相等、去 CJK 旁空白后相等。
export function artistMatches(a, b) {
    const na = artistKey(a);
    const nb = artistKey(b);
    if (!na || !nb)
        return false;
    if (na === nb)
        return true;
    const pa = creditParts(na);
    if (pa.length >= 2 && pa.includes(nb))
        return true;
    const pb = creditParts(nb);
    if (pb.length >= 2 && pb.includes(na))
        return true;
    // 两边都是多人署名：有一位共同成员就算（lyricSourceArtistMatches 的段集交集档）。
    if (pa.length >= 2 && pb.length >= 2 && pa.some((p) => pb.includes(p)))
        return true;
    // 「丁世光(Dean Ting)」：括号里是同一个人的外文名，只认半角括号（全角那种 QQ 韩国艺人写法会顶错版本，见 match.go 注释）。
    const sa = stripParens(na, "([{", ")]}");
    if (sa !== na && sa && artistMatches(sa, nb))
        return true;
    const sb = stripParens(nb, "([{", ")]}");
    if (sb !== nb && sb && artistMatches(na, sb))
        return true;
    // 括号里那一半和对面整串相等（只认整串相等，不递归：括号里常是「feat. X」这种不是别名的东西）。
    if (parenAliases(na).includes(nb) || parenAliases(nb).includes(na))
        return true;
    // 去掉 CJK 与「&」旁的空白后整套再比一次（Go 版同样是递归，「G.E.M. 邓紫棋 & 林俊杰」才能拆出「G.E.M.邓紫棋」）。
    const ka = spacingKey(na);
    const kb = spacingKey(nb);
    if ((ka !== na || kb !== nb) && artistMatches(ka, kb))
        return true;
    // 冠词「The」一侧有、一侧没有（「Jackson 5」对「The Jackson 5」），lyricSourceArtistMatches 的那一档。
    const ta = na.replace(/^the\s+/, "");
    const tb = nb.replace(/^the\s+/, "");
    return (ta !== na || tb !== nb) && ta === tb;
}
// 候选报了好几位歌手时，任一位对上就算。
export function anyArtistMatches(candidates, artist) {
    return candidates.some((c) => artistMatches(c, artist)) || artistMatches(candidates.join("/"), artist);
}
// ---- 搜索词 ----
// isCatalogNoiseSubtitle（titledash.go，简化成一条正则）：破折号尾段是曲库噪音（「- 2015 Remaster」「- Mono」）。
const catalogNoiseRe = /\b(remaster(ed)?|mono|stereo|deluxe|bonus track|anniversary|album version|soundtrack)\b|^from ["“'‘「《]/i;
// dashVersionTailAsBracket（titledash.go）：「X - 版本限定词 / 曲库噪音」当成「X (…)」处理；尾段是别的东西（「Hello - Goodbye」）不动。
function dashTailAsBracket(title) {
    const t = title.trim();
    const i = t.lastIndexOf(" - ");
    if (i <= 0)
        return t;
    const head = t.slice(0, i).trim();
    const tail = t.slice(i + 3).trim();
    if (!head || !tail)
        return t;
    if (titleVersionTags(`(${tail})`).size === 0 && !catalogNoiseRe.test(tail))
        return t;
    return `${head} (${tail})`;
}
// searchTitleVariants（match.go）：拿哪些歌名去搜，按顺序试。括号里是「另一次录音」的限定词时原样优先（去掉它会搜回另一版录音）；
// 其余（remaster、feat. 噪音）去括号优先——QQ 搜索框只要带括号就回 0 条，LRCLIB 带着 remaster 后缀又只回重制版。
// 判定始终用本地原样歌名，这里放宽的只是「拿什么去搜」。
export function searchTitleVariants(title) {
    const seen = new Set([title]);
    const stripped = [];
    for (const s of [stripParens(title), stripParens(dashTailAsBracket(title))]) {
        if (s && !seen.has(s)) {
            seen.add(s);
            stripped.push(s);
        }
    }
    if (stripped.length === 0)
        return [title];
    return titleVersionTags(title).size > 0 ? [title, ...stripped] : [...stripped, title];
}
