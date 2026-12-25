// 歌词插件数据层的入口：各源并发搜索 → 过身份门的候选取歌词 → 打分 → 挑最可信的一份拼成统一模型。
//
// 编排对应 Yudaotor/lyrimuse 的 lyrimuse-engine/enrich.go（各源并发、收齐后统一打分挑冠军），
// 只保留核心：没有缓存、重试轮、跨源共识与印证。
import { isAbort } from "./http.js";
import { isCreditOnlyLrc, scoreCandidate, usableWordTiming, } from "./match.js";
import { allSources } from "./model.js";
import { anyArtistMatches, lyricTitleAccepted } from "./names.js";
import { lrcTimestampRe, parseLrc } from "./parse/lrc.js";
import { lrclibSource } from "./sources/lrclib.js";
import { neteaseSource } from "./sources/netease.js";
import { qqSource } from "./sources/qq.js";
export { parseLrc } from "./parse/lrc.js";
export { parseYrc } from "./parse/yrc.js";
export { parseQrc } from "./parse/qrc.js";
export { decryptQrc } from "./crypto/des3.js";
// 一个源里要串行试几个主机、搜完再取词：整个源也限时，超了按这一源没结果算，不拖着别的源
export const SOURCE_TIMEOUT_MS = 15_000;
const registry = { netease: neteaseSource, qq: qqSource, lrclib: lrclibSource };
// 每个源最多为几条候选取歌词：排第一的取回来不能用（没词、只有署名）时再试下一条，不无限往下翻。
const maxFetchPerSource = 2;
// 译文按起点就近贴到行上（App 的 LyricsSyncEngine 用 700ms）：网易云 / QQ 的译文与整行同一套轴，逐字那套轴会差几十毫秒。
const translationToleranceMs = 700;
async function runSource(src, track, ctx, order, limitMs) {
    let timer;
    const late = new Promise((resolve) => {
        timer = setTimeout(() => {
            if (ctx.stats)
                ctx.stats.failed += 1;
            resolve([]);
        }, limitMs);
    });
    try {
        return await Promise.race([fetchSource(src, track, ctx, order), late]);
    }
    finally {
        clearTimeout(timer);
    }
}
async function fetchSource(src, track, ctx, order) {
    const out = [];
    try {
        const cands = await src.search(track, ctx);
        for (const cand of cands.slice(0, maxFetchPerSource)) {
            const payload = await src.fetchLyrics(cand, track, ctx);
            if (!payload)
                continue;
            const { score } = scoreCandidate(track, cand, payload);
            out.push({ cand, payload, score, order });
            if (score > 0)
                break;
        }
    }
    catch (e) {
        // 取消要往外抛；别的错误（网络、源改了接口）只算这一源没结果，不拖累别的源——但记一行，不然和「没找到」分不清。
        if (isAbort(ctx, e))
            throw e;
        ctx.log?.("lyrics", src.name, e?.name ?? "error", e?.message ?? "");
    }
    return out;
}
function attachTranslation(lines, translationLrc) {
    if (!translationLrc)
        return;
    const tr = parseLrc(translationLrc).filter((l) => l.text !== "");
    if (tr.length === 0)
        return;
    for (const line of lines) {
        let best;
        for (const t of tr) {
            const d = Math.abs(t.startMs - line.startMs);
            if (d <= translationToleranceMs && (!best || d < Math.abs(best.startMs - line.startMs)))
                best = t;
        }
        if (best && best.text !== line.text)
            line.translation = best.text;
    }
}
// 不带时间戳的歌词：去掉残留的时间戳和元信息标签，一行一句，时间都记 0。
function plainLines(text) {
    return text.replace(/\r\n?/g, "\n").split("\n")
        .map((l) => l.replace(lrcTimestampRe, "").trim())
        .filter((l) => l !== "" && !/^\[[A-Za-z_]+:[^\]]*\]$/.test(l))
        .map((text) => ({ startMs: 0, endMs: 0, text }));
}
// 拼成统一模型：可用的逐字（覆盖率过线）优先，其次逐行 LRC（可能本身带增强 LRC 逐字），最后纯文本。
export function buildLyrics(source, songId, payload) {
    let lines;
    let synced = true;
    if (usableWordTiming(payload.lrc, payload.words)) {
        lines = payload.words.map((l) => ({ ...l, words: l.words?.map((w) => ({ ...w })) }));
    }
    else if (payload.lrc) {
        lines = parseLrc(payload.lrc).filter((l) => l.text !== "");
    }
    else {
        lines = plainLines(payload.plain ?? "");
        synced = false;
    }
    if (lines.length === 0)
        return undefined;
    if (synced)
        attachTranslation(lines, payload.translation);
    return { source, songId, lines, synced, wordByWord: lines.some((l) => (l.words?.length ?? 0) > 0) };
}
// searchLyrics：查一首歌的歌词。各源并发；都没有过关的返回 undefined。
// 选择顺序：带时间戳且打分 ≥ 1 的里取分最高（逐字 +400，所以同等条件下逐字 > 逐行），同分按 sources 的先后；
// 一份带时间戳的都没有时，才退到歌名、歌手都对得上的纯文本歌词。
export async function searchLyrics(track, opts) {
    const ctx = {
        http: opts.http,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.stats ? { stats: opts.stats } : {}),
        ...(opts.requestTimeoutMs ? { timeoutMs: opts.requestTimeoutMs } : {}),
        ...(opts.log ? { log: opts.log } : {}),
        ...(opts.store ? { store: opts.store } : {}),
    };
    const names = opts.sources ?? [...allSources];
    const limit = opts.sourceTimeoutMs ?? SOURCE_TIMEOUT_MS;
    const results = (await Promise.all(names.map((n, i) => runSource(registry[n], track, ctx, i, limit)))).flat();
    opts.signal?.throwIfAborted();
    const synced = results.filter((r) => r.score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
    for (const r of synced) {
        const lyrics = buildLyrics(r.cand.source, r.cand.songId, r.payload);
        if (lyrics)
            return { lyrics, score: r.score, matched: matchedOf(r.cand) };
    }
    const plain = results
        .filter((r) => r.payload.plain && !r.payload.lrc && !isCreditOnlyLrc(r.payload.plain))
        .filter((r) => lyricTitleAccepted(r.cand.title, track.title) && anyArtistMatches(r.cand.artists, track.artist))
        .sort((a, b) => a.order - b.order);
    for (const r of plain) {
        const lyrics = buildLyrics(r.cand.source, r.cand.songId, { lrc: "", plain: r.payload.plain });
        if (lyrics)
            return { lyrics, score: 0, matched: matchedOf(r.cand) };
    }
    return undefined;
}
function matchedOf(c) {
    const m = { title: c.title, artists: c.artists, album: c.album };
    if (c.durationMs !== undefined)
        m.durationMs = c.durationMs;
    return m;
}
