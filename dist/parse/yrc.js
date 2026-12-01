// 网易云逐字歌词 yrc：每行 `[行始ms,行长ms]` 后跟若干 `(词始ms,词长ms,0)词`，时间单位是毫秒、绝对时间。
//
// 移植自 Yudaotor/lyrimuse：
//   - lyrimuse/Sources/LyrimuseCore/Lyrics/YRCParser.swift（逐行逐词解析、行首残字并进第一个词、畸形两段式元组）
//   - lyrimuse-engine/yrcwhitespace.go（yrcMergeWhitespaceTokens：纯空白词条并进前一个词）
const headRe = /^\[(\d+),(\d+)\]/;
// 词的边界只认三段式时间元组：词文本本身可能含字面括号（和声标注「(oh)」），不能用 [^(]* 截。
const wordMarkRe = /\((\d+),(\d+),(\d+)\)/g;
// 有的数据给标点配的元组缺第三段 flag，成了 (18040,2255)。既不是词边界也不是该显示的文字，先整个切掉。
const malformedTupleRe = /\(\d+,\d+\)/g;
// yrcMergeWhitespaceTokens（yrcwhitespace.go）：源把空格当成独立计时的词条，空格会占走前一个词的大部分时长，
// 表现成「某个字没有读条直接填满」。纯空白词并进前一个词（文本接上、终点延到空白词的终点）；
// 行首就是空白时当下一个词的前缀，时间不动。整行都是空白时原样返回（调用方会因正文为空丢掉这一行）。
export function mergeWhitespaceWords(words) {
    if (words.every((w) => w.text.trim() === ""))
        return words;
    const out = [];
    let prefix = "";
    for (const w of words) {
        if (w.text !== "" && w.text.trim() === "") {
            const prev = out[out.length - 1];
            if (prev) {
                prev.text += w.text;
                if (w.endMs > prev.endMs)
                    prev.endMs = w.endMs;
            }
            else {
                prefix += w.text;
            }
            continue;
        }
        out.push({ ...w, text: prefix + w.text });
        prefix = "";
    }
    return out;
}
// parseYrc：yrc 文本 → 带逐字的行。不是 `[数字,数字]` 开头的行（元信息、网易云 JSON 署名行）跳过；没有正文的行丢掉。
export function parseYrc(text) {
    const out = [];
    // CRLF 先归一：社区上传的数据常是 Windows 换行，不归一的话整份切不开（YRCParser.swift 同一处注释）。
    for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
        const head = headRe.exec(rawLine);
        if (!head)
            continue;
        const lineStart = Number(head[1]);
        const lineDur = Number(head[2]);
        const line = rawLine.slice(head[0].length).replace(malformedTupleRe, "");
        const marks = [...line.matchAll(wordMarkRe)];
        let words = [];
        // 行头之后、第一个词的时间元组之前还有字（`[311,775]歌名 (311,159,0)…`）：并进第一个词，起点提前到行首。
        let leading = marks.length > 0 ? line.slice(0, marks[0].index) : "";
        if (leading.trim() === "")
            leading = "";
        marks.forEach((m, i) => {
            const textStart = m.index + m[0].length;
            const textEnd = i + 1 < marks.length ? marks[i + 1].index : line.length;
            const wordText = line.slice(textStart, textEnd);
            if (wordText === "")
                return;
            const start = Number(m[1]);
            const end = start + Number(m[2]);
            if (words.length === 0 && leading !== "") {
                words.push({ text: leading + wordText, startMs: Math.min(lineStart, start), endMs: end });
                return;
            }
            words.push({ text: wordText, startMs: start, endMs: end });
        });
        words = mergeWhitespaceWords(words);
        const lineText = words.map((w) => w.text).join("").trim();
        if (lineText === "")
            continue;
        // 行长是 0 的数据按最后一个词的终点算，别让这一行一出现就结束。
        const endMs = lineDur > 0 ? lineStart + lineDur : words[words.length - 1].endMs;
        out.push({ startMs: lineStart, endMs, text: lineText, words });
    }
    return out.sort((a, b) => a.startMs - b.startMs);
}
