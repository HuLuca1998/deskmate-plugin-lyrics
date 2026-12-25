import { clock, creditCount, lineIndexAt, secondLine, wordsPending } from "../plugin/timeline.js";
import { el, icon, iconButton, LinePainter, lineEl, setImage, setNote, showFatal, texts } from "./dom.js";
import { frameLoop, nextWake } from "./loop.js";
import { applyPalette, inkOf, paletteOf } from "./palette.js";
import { createProgressSync } from "./player-view.js";
import { matchedLabel, noteKey, Session } from "./session.js";
import { offsetLabel } from "./tools.js";
// 桌面卡片（参考图二）：封面颜色的渐变卡片，上面小封面和歌名，中间两行大字歌词，
// 鼠标移上去才浮出播放控制和这首歌的偏移（− / +）。窗口本身透明无框，由 Deskmate 开（ctx.desktop）。
const s = await Session.start().catch((e) => {
    showFatal();
    throw e;
});
const t = () => texts(s.ctx.theme()?.locale ?? navigator.language);
const art = el("img", "art");
art.alt = "";
art.decoding = "async";
const title = el("b", "title");
const artist = el("span", "artist");
const time = el("span", "time");
// 时间后面跟一句小字：正在重新找、播放器没响应这类，不占歌词的位置
const note = el("span", "note");
note.setAttribute("role", "status");
const status = el("span", "status");
status.append(time, note);
const text = el("div", "text");
text.append(title, artist, status);
const head = el("header", "head");
head.append(art, text);
const now = el("div", "now");
const next = el("div", "next");
const lines = el("section", "lines");
lines.append(now, next);
const playBtn = iconButton("play", t().play, () => void s.act(() => s.ctx.media.control("toggle")));
const play = el("div", "pill");
play.append(iconButton("prev", t().prev, () => void s.act(() => s.ctx.media.control("previous"))), playBtn, iconButton("next", t().next, () => void s.act(() => s.ctx.media.control("next"))));
const offsetText = el("span", "offset");
const offset = el("div", "pill");
offset.append(el("span", "label", t().offset), iconButton("minus", t().later, () => void s.nudge(-100)), offsetText, iconButton("plus", t().earlier, () => void s.nudge(100)));
const controls = el("footer", "controls");
controls.append(play, offset);
const progressFill = el("div", "progress-fill");
const progress = el("div", "progress");
progress.append(progressFill);
const card = el("main", "card");
card.append(head, lines, controls, progress);
document.body.append(card);
let lastArt;
let shown = { lyrics: null, index: -2 };
// 两行歌词除了「哪份歌词、第几句」还看这几样；它们变了才重画那两行
let face = "";
let painter;
const syncProgress = createProgressSync(progressFill, s);
// 每换一次封面记一个号：解码、取色都要等，等回来发现号变了（又换了一张、换了主题）就不动
let artTurn = 0;
async function swapArt(src) {
    const turn = ++artTurn;
    if (src) {
        const img = new Image();
        img.src = src;
        await img.decode().catch(() => { });
        if (turn !== artTurn)
            return;
    }
    setImage(art, src);
    // 底色按现在主题的字色调（深色主题压暗、浅色主题提亮）；没封面就落回主题的卡片底色
    const colors = await paletteOf(src, inkOf(s.ctx.theme()));
    if (turn === artTurn)
        applyPalette(card, colors);
}
function render() {
    const np = s.np;
    document.body.dataset.state = s.state;
    title.textContent = np?.title ?? t().idle;
    artist.textContent = np?.artist ?? "";
    if (np?.artwork !== lastArt) {
        lastArt = np?.artwork;
        void swapArt(lastArt);
    }
    playBtn.replaceChildren(icon(np?.playing ? "pause" : "play"));
    playBtn.title = np?.playing ? t().pause : t().play;
    playBtn.setAttribute("aria-label", playBtn.title);
    offsetText.textContent = offsetLabel(s.extraMs);
    // 时间后面那句小字；「只有不带时间的歌词」不放这儿，放在第二行（见 showLine）
    const key = noteKey(s, true);
    setNote(note, t(), key === "plainOnly" ? undefined : key, matchedLabel(s.lyrics?.matched));
    // 暂停、拖进度、调偏移都会走到这里：两行歌词没变就不重画，不然换句的淡入动画每次都重播一遍
    const nextFace = [s.state, np?.title ?? "", s.settings.second, s.ctx.theme()?.locale ?? "", key ?? ""].join("\n");
    if (nextFace !== face) {
        face = nextFace;
        shown = { lyrics: null, index: -2 };
    }
    syncProgress();
    kick();
}
// 换句时重画两行，新的一句淡入、略微上移（只动 opacity 和 transform）
function showLine(i) {
    const all = s.lyrics?.synced ? s.lyrics.lines : [];
    const credits = creditCount(all, s.np ?? undefined);
    // 还在署名行里：当没开始唱，第一行放歌名
    const line = i < credits ? undefined : all[i];
    let box;
    if (line?.text.trim()) {
        box = lineEl({ startMs: line.startMs, endMs: line.endMs, text: line.text, ...(line.words ? { words: line.words } : {}) }, "main-line");
        painter = new LinePainter(box, line);
    }
    else {
        painter = undefined;
        // 卡片上没有「重新找歌词」按钮，没查成时用不提按钮的那句
        const msg = s.state === "ready" ? (s.np?.title ?? "") : s.state === "error" ? t().errorCard : t()[s.state];
        // 提示（没找到歌词、没在放）用小一号的字，不和歌词抢（Fable 5.2 第二轮审查第 11 条）
        box = el("div", s.state === "ready" ? "main-line" : "main-line msg", msg);
    }
    now.replaceChildren(box);
    // 只找到不带时间轴的歌词：卡片显示不了，第二行说一声去哪儿看（以前只显示歌名，看不出是没歌词还是有但没时间轴）
    next.textContent = all.length
        ? (secondLine(all, Math.max(i, credits - 1), s.settings.second) ?? "")
        : noteKey(s, true) === "plainOnly"
            ? t().plainOnly
            : "";
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const enter = [
            { opacity: 0, transform: "translateY(6px)" },
            { opacity: 1, transform: "none" },
        ];
        box.animate(enter, { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
        next.animate(enter, { duration: 200, delay: 40, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", fill: "backwards" });
    }
}
let lastSecond = -1;
const kick = frameLoop(() => {
    const np = s.np;
    const raw = np ? s.ctx.media.positionAt(np) : 0;
    const sec = Math.floor(raw / 1000);
    if (sec !== lastSecond) {
        lastSecond = sec;
        time.textContent = np ? `${clock(raw)}${np.durationMs ? ` / ${clock(np.durationMs)}` : ""}` : "";
    }
    const pos = s.position();
    const all = s.lyrics?.synced ? s.lyrics.lines : [];
    const i = lineIndexAt(all, pos);
    if (shown.lyrics !== s.lyrics || shown.index !== i) {
        shown = { lyrics: s.lyrics, index: i };
        showLine(i);
    }
    painter?.paint(pos);
    // 暂停、没在放：画完这一帧就停，等有变化再起；当前句有逐字才逐帧，
    // 没有（逐行歌词、没找到歌词）就只在下一句开始、下一整秒时醒一次
    if (!np?.playing)
        return false;
    // 播到头了（位置被总长封顶）而播放器还报着在放：不再醒，等它换歌或停（Fable 5.2 最后复查）
    if (np.durationMs && raw >= np.durationMs)
        return false;
    // 这一句的字还没唱完才逐帧；唱完了（间奏、尾奏）不空转
    if (painter && wordsPending(all[i], pos))
        return true;
    return nextWake(pos, all[i + 1]?.startMs, np.rate, raw);
}, s.ctx.ui);
s.onChange(render);
s.ctx.onTheme(() => {
    render();
    // 字的颜色跟着主题变了：底色照新的字色重调
    void swapArt(lastArt);
});
render();
