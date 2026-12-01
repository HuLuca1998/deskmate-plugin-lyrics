// 画面的节拍：draw 回 true 下一帧接着画；回一个数字就隔这么多毫秒再画（没有逐字填色时，
// 只要在下一句开始、下一整秒时画一次）；回 false 就停，等有变化（kick）再起。
// Fable 5.2 两轮审查：桌面卡片常驻在屏幕上，原来不管有没有逐字都按刷新率空转。
export function frameLoop(draw) {
    let running = false;
    let timer;
    const step = () => {
        timer = undefined;
        const next = draw();
        if (next === true)
            requestAnimationFrame(step);
        else if (typeof next === "number")
            timer = setTimeout(step, Math.max(16, next));
        else
            running = false;
    };
    return () => {
        // 有变化：不管在等定时器还是停着，都马上画一帧
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
            running = false;
        }
        if (running)
            return;
        running = true;
        requestAnimationFrame(step);
    };
}
// 不逐帧时下一次该画的时间：下一句开始、或者下一整秒（时间显示要走），取近的
export function nextWake(posMs, nextLineStartMs, rate) {
    const toSecond = 1000 - (posMs % 1000);
    const toLine = nextLineStartMs !== undefined ? nextLineStartMs - posMs : Number.POSITIVE_INFINITY;
    const ms = Math.min(toSecond, toLine) / (rate || 1);
    return Math.max(16, Math.ceil(ms) + 4);
}
