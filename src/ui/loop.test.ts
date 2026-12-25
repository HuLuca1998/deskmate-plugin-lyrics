import assert from "node:assert/strict";
import { test } from "node:test";
import { nextWake } from "./loop.ts";

test("不逐帧时：等到下一句开始或下一整秒，取近的；至少 16ms", () => {
  assert.equal(nextWake(10_200, 10_500, 1), 304, "下一句先到");
  assert.equal(nextWake(10_200, 20_000, 1), 804, "下一整秒先到");
  assert.equal(nextWake(10_200, undefined, 1), 804, "没有下一句");
  assert.equal(nextWake(10_995, 11_000, 1), 16, "太近就按一帧算");
  assert.equal(nextWake(10_000, 10_800, 2), 404, "倍速播放时等的时间减半");
  // 歌词位置带着 0.5 秒偏移：整秒按播放器的真实进度算，不按加了偏移的
  assert.equal(nextWake(10_700, undefined, 1, 10_200), 804);
  assert.equal(nextWake(10_700, 10_900, 1, 10_200), 204, "下一句还是按歌词位置算");
  assert.equal(nextWake(Number.NaN, undefined, 1), 1000, "位置算不出来时一秒后再看，不交 NaN 出去");
  assert.equal(nextWake(10_200, undefined, 0), 804, "速度是 0 按 1 算");
});

test("画一帧抛了错：这一次的错照样抛出去，但之后还能接着画", async () => {
  const { frameLoop } = await import("./loop.ts");
  const original = { raf: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  try {
    const frames: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = (fn) => frames.push(fn);
    globalThis.cancelAnimationFrame = () => {};
    let draws = 0;
    let broken = true;
    const kick = frameLoop(() => {
      draws++;
      if (broken) throw new Error("bad line");
      return false;
    }, { visible: () => true, onVisibility: () => () => {} });
    kick();
    assert.equal(frames.length, 1);
    let thrown = "";
    try {
      frames.shift()!(0);
    } catch (e) {
      thrown = (e as Error).message;
    }
    assert.equal(thrown, "bad line");
    // 数据好了以后再 kick：要重新排上一帧
    broken = false;
    kick();
    assert.equal(frames.length, 1, "没有卡在「正在跑」");
    frames.shift()!(0);
    assert.equal(draws, 2);
  } finally {
    globalThis.requestAnimationFrame = original.raf;
    globalThis.cancelAnimationFrame = original.cancel;
  }
});

test("可见性：宿主取消隐藏页的帧与定时器，恢复只补一帧", async () => {
  const { frameLoop } = await import("./loop.ts");
  const original = {
    raf: globalThis.requestAnimationFrame,
    cancel: globalThis.cancelAnimationFrame,
    timeout: globalThis.setTimeout,
    clear: globalThis.clearTimeout,
  };
  try {
    const frames = new Map<number, FrameRequestCallback>();
    const timers = new Map<number, () => void>();
    let id = 0;
    let change: ((visible: boolean) => void) | undefined;
    globalThis.requestAnimationFrame = fn => { frames.set(++id, fn); return id; };
    globalThis.cancelAnimationFrame = key => { frames.delete(key); };
    globalThis.setTimeout = ((fn: () => void) => { timers.set(++id, fn); return id; }) as typeof setTimeout;
    globalThis.clearTimeout = ((key: number) => { timers.delete(key); }) as typeof clearTimeout;
    let draws = 0;
    let next: boolean | number = true;
    const kick = frameLoop(() => { draws++; return next; }, {
      visible: () => false,
      onVisibility: fn => { change = fn; return () => {}; },
    });
    const visibility = (visible: boolean) => change!(visible);
    const frame = () => {
      const [key, fn] = [...frames][0]!;
      frames.delete(key);
      fn(0);
    };
    kick();
    assert.equal(frames.size, 0, "初始隐藏不排帧");
    visibility(true);
    kick();
    assert.equal(frames.size, 1, "恢复与 kick 不重复排帧");
    frame();
    assert.equal(draws, 1);
    assert.equal(frames.size, 1, "逐字动画继续下一帧");
    visibility(false);
    assert.equal(frames.size, 0, "隐藏取消 RAF");
    kick();
    assert.equal(frames.size, 0);
    visibility(true);
    next = 500;
    frame();
    assert.equal(draws, 2);
    assert.equal(timers.size, 1);
    visibility(false);
    assert.equal(timers.size, 0, "隐藏取消延时唤醒");
    visibility(true);
    next = false;
    frame();
    assert.equal(draws, 3);
    assert.equal(frames.size + timers.size, 0);
  } finally {
    globalThis.requestAnimationFrame = original.raf;
    globalThis.cancelAnimationFrame = original.cancel;
    globalThis.setTimeout = original.timeout;
    globalThis.clearTimeout = original.clear;
  }
});
