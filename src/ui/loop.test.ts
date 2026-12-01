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
