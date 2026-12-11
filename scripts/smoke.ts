// 冒烟脚本：用真实网络对几首熟悉的歌各源查一遍，确认接口还活着。不进 npm test（依赖外网、结果随曲库变化）。
// 运行：npm run smoke（即 node scripts/smoke.ts）
//
// http 用运行时自带的 fetch 实现，与生产后台的 Node 网络请求使用同一套运行时。

import { searchLyrics, type HttpFn, type SourceName, type Track } from "../src/index.ts";

const tracks: Track[] = [
  { title: "晴天", artist: "周杰伦", album: "叶惠美", durationMs: 269_000 },
  { title: "浮夸", artist: "陈奕迅", album: "U87", durationMs: 283_000 },
  { title: "Billie Jean", artist: "Michael Jackson", album: "Thriller", durationMs: 294_000 },
];

const sources: SourceName[] = ["netease", "qq", "lrclib"];

function makeHttp(log: string[]): HttpFn {
  return async (req) => {
    const res = await fetch(req.url, {
      method: req.method ?? "GET",
      headers: req.headers ?? {},
      body: req.body ?? null,
      signal: AbortSignal.timeout(15_000),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    const u = new URL(req.url);
    log.push(`${res.status} ${req.method ?? "GET"} ${u.host}${u.pathname}`);
    return { status: res.status, headers, body: await res.text() };
  };
}

function fmt(ms: number): string {
  return `${String(Math.floor(ms / 60000)).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}

for (const track of tracks) {
  console.log(`\n=== ${track.artist} - ${track.title} ===`);
  for (const source of sources) {
    const log: string[] = [];
    const started = Date.now();
    try {
      const res = await searchLyrics(track, { http: makeHttp(log), sources: [source] });
      const took = Date.now() - started;
      if (!res) {
        console.log(`[${source}] 未命中（${took}ms）`);
      } else {
        const { lyrics, score, matched } = res;
        const withTr = lyrics.lines.filter((l) => l.translation).length;
        console.log(`[${source}] 命中 songId=${lyrics.songId} 分数=${score} 逐字=${lyrics.wordByWord} 有时间=${lyrics.synced} ` +
          `行数=${lyrics.lines.length} 带译文行=${withTr}（${took}ms）`);
        console.log(`  配到：${matched.artists.join("/")} - ${matched.title} 《${matched.album}》 ${matched.durationMs ?? "?"}ms`);
        for (const l of lyrics.lines.slice(0, 4)) {
          const words = l.words ? ` [${l.words.length} 词]` : "";
          console.log(`  ${fmt(l.startMs)} ${l.text}${words}${l.translation ? ` / ${l.translation}` : ""}`);
        }
      }
    } catch (e) {
      console.log(`[${source}] 出错：${(e as Error).message}`);
    }
    console.log(`  请求：${log.join("；")}`);
  }
}

const all = await searchLyrics(tracks[2]!, { http: makeHttp([]) });
console.log(`\n三源一起查 ${tracks[2]!.title}：选中 ${all?.lyrics.source ?? "无"}，分数 ${all?.score ?? "-"}`);
