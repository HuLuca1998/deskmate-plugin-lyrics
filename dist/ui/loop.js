// 逐字歌词按帧画，逐行歌词等到下一次变化；隐藏时取消帧与定时器，恢复时补一帧。
export function frameLoop(draw, ui) {
    let running = false;
    let visible = ui.visible();
    let timer;
    let frame;
    const stop = () => {
        clearTimeout(timer);
        if (frame !== undefined)
            cancelAnimationFrame(frame);
        timer = undefined;
        frame = undefined;
        running = false;
    };
    const step = () => {
        frame = undefined;
        timer = undefined;
        if (!visible)
            return;
        let next;
        try {
            next = draw();
        }
        catch (e) {
            // 画这一帧抛了错（一条坏数据、DOM 对不上）：把「正在跑」放下再抛。以前 running 一直是 true，
            // 之后每次 kick 都当它还在跑、直接返回，歌词定格、时间不走，直到页面藏起来再露出来
            running = false;
            throw e;
        }
        if (!visible)
            return;
        if (next === true)
            frame = requestAnimationFrame(step);
        else if (typeof next === "number")
            timer = setTimeout(step, Math.max(16, next));
        else
            running = false;
    };
    const kick = () => {
        if (!visible)
            return;
        if (timer !== undefined)
            stop();
        if (running)
            return;
        running = true;
        frame = requestAnimationFrame(step);
    };
    const onVisibility = (next) => {
        visible = next;
        if (visible)
            kick();
        else
            stop();
    };
    ui.onVisibility(onVisibility);
    return kick;
}
// 不逐帧时下一次该画的时间：下一句开始、或者下一整秒（时间显示要走），取近的。
// posMs 是加了偏移的歌词位置（找下一句用）；clockMs 是播放器的真实进度（时间显示用它），不给就当两个一样——
// 以前整秒也拿加了偏移的位置算，偏移不是整秒时左下角的时间要晚「偏移的小数部分」才跳。
export function nextWake(posMs, nextLineStartMs, rate, clockMs = posMs) {
    const toSecond = 1000 - (((clockMs % 1000) + 1000) % 1000);
    const toLine = nextLineStartMs !== undefined ? nextLineStartMs - posMs : Number.POSITIVE_INFINITY;
    const ms = Math.min(toSecond, toLine) / (rate > 0 ? rate : 1);
    // 位置是 NaN 时别把 NaN 交给 setTimeout（等于 0 延时，变成忙转）：一秒后再看
    if (!Number.isFinite(ms))
        return 1000;
    return Math.max(16, Math.ceil(ms) + 4);
}
