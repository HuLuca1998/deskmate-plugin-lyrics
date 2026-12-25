import type { SourceName } from "../model.ts";
import type { Values } from "./deskmate.ts";

// 设置项的键和默认值：清单 deskmate-plugin.json 的 contributes.settings.fields 里写的是同一份，两边改要一起改。
export interface LyricsSettings {
  // 整体偏移（毫秒），正数是歌词提前
  offsetMs: number;
  second: "translation" | "next";
  sources: SourceName[];
}

// 清单里整体偏移的范围（秒）
const MAX_OFFSET_SECONDS = 5;

export function readSettings(v: Values): LyricsSettings {
  // 存盘来的值逐项看：不是有限数的当 0，超出清单范围的夹回去（NaN 会一路变成 startMs: null，宿主整份歌词都不收）
  const raw = typeof v.offset === "number" && Number.isFinite(v.offset) ? v.offset : 0;
  const offset = Math.max(-MAX_OFFSET_SECONDS, Math.min(MAX_OFFSET_SECONDS, raw));
  const sources: SourceName[] = [];
  if (v.sourceQq !== false) sources.push("qq");
  if (v.sourceNetease !== false) sources.push("netease");
  if (v.sourceLrclib !== false) sources.push("lrclib");
  return {
    offsetMs: Math.round(offset * 1000),
    second: v.secondLine === "next" ? "next" : "translation",
    sources,
  };
}
