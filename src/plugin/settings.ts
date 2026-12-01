import type { SourceName } from "../model.ts";
import type { Values } from "./deskmate.ts";

// 设置项的键和默认值：清单 deskmate-plugin.json 的 contributes.settings.fields 里写的是同一份，两边改要一起改。
export interface LyricsSettings {
  // 整体偏移（毫秒），正数是歌词提前
  offsetMs: number;
  second: "translation" | "next";
  sources: SourceName[];
}

export function readSettings(v: Values): LyricsSettings {
  const offset = typeof v.offset === "number" ? v.offset : 0;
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
