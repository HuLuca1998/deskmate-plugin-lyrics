// 逐帧循环：只在正在播放时跑。暂停、没在放时画完这一帧就停，等有变化（kick）再起
// （Fable 5.2 审查第 12 条：桌面卡片常驻在屏幕上，原来一直按刷新率空转）。
export function frameLoop(draw) {
    let running = false;
    const step = () => {
        if (draw())
            requestAnimationFrame(step);
        else
            running = false;
    };
    return () => {
        if (running)
            return;
        running = true;
        requestAnimationFrame(step);
    };
}
