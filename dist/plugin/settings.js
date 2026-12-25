// 清单里整体偏移的范围（秒）
const MAX_OFFSET_SECONDS = 5;
export function readSettings(v) {
    // 存盘来的值逐项看：不是有限数的当 0，超出清单范围的夹回去（NaN 会一路变成 startMs: null，宿主整份歌词都不收）
    const raw = typeof v.offset === "number" && Number.isFinite(v.offset) ? v.offset : 0;
    const offset = Math.max(-MAX_OFFSET_SECONDS, Math.min(MAX_OFFSET_SECONDS, raw));
    const sources = [];
    if (v.sourceQq !== false)
        sources.push("qq");
    if (v.sourceNetease !== false)
        sources.push("netease");
    if (v.sourceLrclib !== false)
        sources.push("lrclib");
    return {
        offsetMs: Math.round(offset * 1000),
        second: v.secondLine === "next" ? "next" : "translation",
        sources,
    };
}
