// 逐字歌词按帧画，逐行歌词等到下一次变化；隐藏时取消帧与定时器，恢复时补一帧。
export function frameLoop(draw, ui) {
    let running = false;
    let visible = ui?.onVisibility ? ui.visible() : !document.hidden;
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
        const next = draw();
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
    if (ui?.onVisibility)
        ui.onVisibility(onVisibility);
    else
        document.addEventListener("visibilitychange", () => onVisibility(!document.hidden));
    return kick;
}
// 不逐帧时下一次该画的时间：下一句开始、或者下一整秒（时间显示要走），取近的
export function nextWake(posMs, nextLineStartMs, rate) {
    const toSecond = 1000 - (posMs % 1000);
    const toLine = nextLineStartMs !== undefined ? nextLineStartMs - posMs : Number.POSITIVE_INFINITY;
    const ms = Math.min(toSecond, toLine) / (rate || 1);
    return Math.max(16, Math.ceil(ms) + 4);
}
