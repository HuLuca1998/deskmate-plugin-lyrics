import type { PluginContext } from "../plugin/deskmate.ts";

// 逐字歌词按帧画，逐行歌词等到下一次变化；隐藏时取消帧与定时器，恢复时补一帧。
export function frameLoop(draw: () => boolean | number, ui?: PluginContext["ui"]): () => void {
  let running = false;
  let visible = ui?.onVisibility ? ui.visible() : !document.hidden;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  const stop = (): void => {
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
    timer = undefined;
    frame = undefined;
    running = false;
  };
  const step = (): void => {
    frame = undefined;
    timer = undefined;
    if (!visible) return;
    const next = draw();
    if (!visible) return;
    if (next === true) frame = requestAnimationFrame(step);
    else if (typeof next === "number") timer = setTimeout(step, Math.max(16, next));
    else running = false;
  };
  const kick = (): void => {
    if (!visible) return;
    if (timer !== undefined) stop();
    if (running) return;
    running = true;
    frame = requestAnimationFrame(step);
  };
  const onVisibility = (next: boolean): void => {
    visible = next;
    if (visible) kick();
    else stop();
  };
  if (ui?.onVisibility) ui.onVisibility(onVisibility);
  else document.addEventListener("visibilitychange", () => onVisibility(!document.hidden));
  return kick;
}

// 不逐帧时下一次该画的时间：下一句开始、或者下一整秒（时间显示要走），取近的
export function nextWake(posMs: number, nextLineStartMs: number | undefined, rate: number): number {
  const toSecond = 1000 - (posMs % 1000);
  const toLine = nextLineStartMs !== undefined ? nextLineStartMs - posMs : Number.POSITIVE_INFINITY;
  const ms = Math.min(toSecond, toLine) / (rate || 1);
  return Math.max(16, Math.ceil(ms) + 4);
}
