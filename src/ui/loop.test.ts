import assert from "node:assert/strict";
import { test } from "node:test";
import { nextWake } from "./loop.ts";

test("不逐帧时：等到下一句开始或下一整秒，取近的；至少 16ms", () => {
  assert.equal(nextWake(10_200, 10_500, 1), 304, "下一句先到");
  assert.equal(nextWake(10_200, 20_000, 1), 804, "下一整秒先到");
  assert.equal(nextWake(10_200, undefined, 1), 804, "没有下一句");
  assert.equal(nextWake(10_995, 11_000, 1), 16, "太近就按一帧算");
  assert.equal(nextWake(10_000, 10_800, 2), 404, "倍速播放时等的时间减半");
});

test("可见性：新宿主和旧宿主都取消隐藏页的帧与定时器，恢复只补一帧", async () => {
  const { frameLoop } = await import("./loop.ts");
  const original = {
    raf: globalThis.requestAnimationFrame,
    cancel: globalThis.cancelAnimationFrame,
    timeout: globalThis.setTimeout,
    clear: globalThis.clearTimeout,
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
  };
  try {
    for (const host of [true, false]) {
      const frames = new Map<number, FrameRequestCallback>();
      const timers = new Map<number, () => void>();
      let id = 0;
      let change: ((visible: boolean) => void) | undefined;
      let documentChange: (() => void) | undefined;
      const doc = { hidden: true, addEventListener: (_: string, fn: () => void) => { documentChange = fn; } };
      Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
      globalThis.requestAnimationFrame = fn => { frames.set(++id, fn); return id; };
      globalThis.cancelAnimationFrame = key => { frames.delete(key); };
      globalThis.setTimeout = ((fn: () => void) => { timers.set(++id, fn); return id; }) as typeof setTimeout;
      globalThis.clearTimeout = ((key: number) => { timers.delete(key); }) as typeof clearTimeout;
      let draws = 0;
      let next: boolean | number = true;
      const kick = frameLoop(() => { draws++; return next; }, host ? {
        visible: () => false,
        onVisibility: fn => { change = fn; return () => {}; },
      } : undefined);
      const visibility = (visible: boolean) => {
        if (host) change!(visible);
        else { doc.hidden = !visible; documentChange!(); }
      };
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
    }
  } finally {
    globalThis.requestAnimationFrame = original.raf;
    globalThis.cancelAnimationFrame = original.cancel;
    globalThis.setTimeout = original.timeout;
    globalThis.clearTimeout = original.clear;
    if (original.document) Object.defineProperty(globalThis, "document", original.document);
    else Reflect.deleteProperty(globalThis, "document");
  }
});
