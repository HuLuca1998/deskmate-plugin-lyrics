export function readSettings(v) {
    const offset = typeof v.offset === "number" ? v.offset : 0;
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
