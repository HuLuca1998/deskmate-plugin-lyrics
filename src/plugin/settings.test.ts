import assert from "node:assert/strict";
import { test } from "node:test";
import { readSettings } from "./settings.ts";

test("设置：默认值、三个源的开关、第二行", () => {
  assert.deepEqual(readSettings({}), { offsetMs: 0, second: "translation", sources: ["qq", "netease", "lrclib"] });
  assert.deepEqual(readSettings({ sourceQq: false, sourceLrclib: false }).sources, ["netease"]);
  assert.deepEqual(readSettings({ sourceQq: false, sourceNetease: false, sourceLrclib: false }).sources, []);
  assert.equal(readSettings({ secondLine: "next" }).second, "next");
  assert.equal(readSettings({ secondLine: "whatever" }).second, "translation");
});

test("设置：整体偏移不是有限数的当 0，超出清单范围（±5 秒）的夹回去", () => {
  assert.equal(readSettings({ offset: 0.3 }).offsetMs, 300);
  assert.equal(readSettings({ offset: -1.25 }).offsetMs, -1250);
  assert.equal(readSettings({ offset: Number.NaN }).offsetMs, 0);
  assert.equal(readSettings({ offset: Number.POSITIVE_INFINITY }).offsetMs, 0);
  assert.equal(readSettings({ offset: "2" }).offsetMs, 0);
  assert.equal(readSettings({ offset: 1e9 }).offsetMs, 5000);
  assert.equal(readSettings({ offset: -99 }).offsetMs, -5000);
});
