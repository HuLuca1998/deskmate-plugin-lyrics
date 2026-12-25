// 歌词的统一模型。三个源、三种格式（LRC / yrc / qrc）解析完都落到这里，插件界面只认这一种。

export type SourceName = "netease" | "qq" | "lrclib";

export const allSources: readonly SourceName[] = ["netease", "qq", "lrclib"];

export interface LyricWord {
  text: string;
  startMs: number;
  endMs: number;
}

export interface LyricLine {
  startMs: number;
  endMs: number;
  text: string;
  // 逐字时间。只有 yrc / qrc / 增强 LRC 才有；逐行歌词没有这个字段。
  words?: LyricWord[];
  // 同一句的译文（网易云 tlyric、QQ trans、LRCLIB 没有）。
  translation?: string;
}

export interface Lyrics {
  source: SourceName;
  songId: string;
  lines: LyricLine[];
  // 行有真实时间戳。纯文本歌词为 false，此时各行 startMs / endMs 都是 0。
  synced: boolean;
  // 至少一部分行带逐字时间（words）。
  wordByWord: boolean;
  // 源曲库里配到的那一条（界面说明「配的是哪一版」用）。查词那层放在 SearchResult 里，插件存缓存时并进来；老缓存没有。
  matched?: MatchedSong;
  // 时长或版本对不上、可能配的是另一个版本（match.ts mayBeOtherVersion）：歌词照用，界面提一句。
  doubt?: boolean;
}

export interface MatchedSong {
  title: string;
  artists: string[];
  album: string;
  durationMs?: number;
}

// 要查歌词的那首歌，通常来自播放器上报。
export interface Track {
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
}
