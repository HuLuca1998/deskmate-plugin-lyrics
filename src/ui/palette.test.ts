import assert from "node:assert/strict";
import { test } from "node:test";
import { ART_OPACITY, contrast, inkOf, luminance, MIN_CONTRAST, over, parseColor, type Rgb, softContrast, toneFor } from "./palette.ts";

const WHITE_INK: Rgb = [250, 250, 250]; // 深色主题的 --foreground
const BLACK_INK: Rgb = [10, 10, 10]; // 浅色主题的 --foreground

// 色相一圈每 30°，几种饱和度和明暗：封面什么颜色都可能
function wheel(): Rgb[] {
  const out: Rgb[] = [];
  const hsl = (h: number, s: number, l: number): Rgb => {
    const f = (n: number): number => {
      const k = (n + h / 30) % 12;
      const a = s * Math.min(l, 1 - l);
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return [f(0), f(8), f(4)];
  };
  for (let h = 0; h < 360; h += 30) for (const s of [1, 0.6, 0.2]) for (const l of [0.5, 0.25, 0.8]) out.push(hsl(h, s, l));
  out.push([255, 255, 255], [0, 0, 0], [128, 128, 128], [255, 200, 0], [195, 176, 145]);
  return out;
}

test("亮度和对比度按 WCAG 算", () => {
  assert.equal(luminance([255, 255, 255]), 1);
  assert.equal(luminance([0, 0, 0]), 0);
  assert.ok(Math.abs(contrast([255, 255, 255], [0, 0, 0]) - 21) < 1e-9);
  assert.ok(Math.abs(contrast([255, 255, 0], [255, 255, 255]) - 1.07) < 0.01, "纯黄对白几乎没有对比");
  assert.ok(Math.abs(contrast([118, 118, 118], [255, 255, 255]) - 4.54) < 0.01);
  assert.deepEqual(over([255, 255, 255], 0.5, [0, 0, 0]), [127.5, 127.5, 127.5]);
});

test("封面调出来的底色：色相一圈、各种明暗，主题的字和次要的字压在上面都过 4.5:1", () => {
  for (const ink of [WHITE_INK, BLACK_INK, [255, 255, 255] as Rgb, [0, 0, 0] as Rgb, [226, 232, 240] as Rgb, [30, 41, 59] as Rgb]) {
    for (const c of wheel()) {
      const ground = toneFor(c, ink);
      const label = `ink ${ink} cover ${c} → ${ground}`;
      assert.ok(contrast(ink, ground) >= 4.5, `${label}: ${contrast(ink, ground).toFixed(2)}`);
      assert.ok(softContrast(ink, ground) >= 4.5, `${label} soft: ${softContrast(ink, ground).toFixed(2)}`);
      assert.ok(softContrast(ink, ground) >= MIN_CONTRAST - 0.25, "留着余量");
    }
  }
});

test("以前压不暗的那几种封面（黄、绿、青、橙黄、卡其）现在够了；色相不变；本来就够暗的不多压", () => {
  // 按 HSL 的 L 压到 0.42 时白字对它们只有 1.6～2.3:1
  for (const c of [[255, 255, 0], [0, 255, 0], [0, 255, 255], [255, 200, 0], [195, 176, 145]] as Rgb[]) {
    assert.ok(contrast([255, 255, 255], toneFor(c, WHITE_INK)) >= 4.5, String(c));
  }
  const yellow = toneFor([255, 255, 0], WHITE_INK);
  assert.ok(yellow[0] === yellow[1] && yellow[2] === 0 && yellow[0] > 60, `还是黄色那一路（暗黄）：${yellow}`);
  // 蓝紫这类本来就暗的：停在原来的起点（HSL 亮度 0.42），不无谓地再压
  const blueDark = toneFor([58, 75, 216], WHITE_INK);
  assert.deepEqual(blueDark, [35, 51, 179]);
  assert.ok(Math.abs((Math.max(...blueDark) + Math.min(...blueDark)) / 510 - 0.42) < 0.005);
  // 浅色主题：往亮处走，还是那个色相
  const blue = toneFor([0, 0, 255], BLACK_INK);
  assert.ok(blue[2] === 255 && blue[0] === blue[1] && blue[0] > 90, `提亮了的蓝：${blue}`);
  assert.ok(luminance(toneFor([255, 255, 0], BLACK_INK)) > luminance(toneFor([255, 255, 0], WHITE_INK)));
  // 黑白灰的封面调出来还是灰的，不凭空染上颜色
  for (const gray of [[255, 255, 255], [0, 0, 0], [128, 128, 128], [200, 201, 199]] as Rgb[]) {
    for (const ink of [WHITE_INK, BLACK_INK]) {
      const g = toneFor(gray, ink);
      assert.ok(Math.max(...g) - Math.min(...g) <= 6, `${gray} → ${g}`);
    }
  }
  // 有一点颜色的照旧给足饱和度
  const dull = toneFor([120, 110, 100], WHITE_INK);
  assert.ok(Math.max(...dull) - Math.min(...dull) > 30, String(dull));
});

test("菜单页 / 大窗口：调好的渐变上叠着糊开的封面原图（最多占 ART_OPACITY）再盖主题的遮罩，最坏的封面下字也过 4.5:1", () => {
  // 遮罩是 Deskmate 的 --lyrics-scrim（深色主题近黑 46%，浅色主题白 56%）；和 ui/common.css 里 --veil 的退路是同一组数
  const schemes: { ink: Rgb; veil: Rgb; alpha: number }[] = [
    { ink: WHITE_INK, veil: [9, 9, 9], alpha: 0.46 },
    { ink: BLACK_INK, veil: [255, 255, 255], alpha: 0.56 },
  ];
  for (const { ink, veil, alpha } of schemes) {
    for (const c of wheel()) {
      const base = toneFor(c, ink);
      // 糊开的原图上某一块可能纯白、纯黑、或者就是封面那个没调过的颜色
      for (const art of [[255, 255, 255], [0, 0, 0], c] as Rgb[]) {
        const ground = over(veil, alpha, over(art, ART_OPACITY, base));
        const label = `ink ${ink} cover ${c} art ${art}`;
        assert.ok(contrast(ink, ground) >= 4.5, `${label}: ${contrast(ink, ground).toFixed(2)}`);
        assert.ok(softContrast(ink, ground) >= 4.5, `${label} soft: ${softContrast(ink, ground).toFixed(2)}`);
      }
    }
  }
});

test("主题消息里的颜色当字符串逐项读；读不出来按深浅给退路", () => {
  assert.deepEqual(parseColor("#fafafa"), [250, 250, 250]);
  assert.deepEqual(parseColor(" #FFF "), [255, 255, 255]);
  assert.deepEqual(parseColor("rgb(10 20 30)"), [10, 20, 30]);
  assert.deepEqual(parseColor("rgb(10, 20, 30)"), [10, 20, 30]);
  for (const bad of ["", "red", "#12345", "rgb(300 0 0)", "rgb(1 2 3 / 0.5)", "var(--x)", 5, null, undefined, {}]) {
    assert.equal(parseColor(bad), undefined, String(bad));
  }
  assert.deepEqual(inkOf({ scheme: "dark", vars: { "--foreground": "#e2e8f0" } }), [226, 232, 240]);
  assert.deepEqual(inkOf({ scheme: "light", vars: { "--foreground": "nonsense" } }), BLACK_INK);
  assert.deepEqual(inkOf({ scheme: "dark", vars: null }), WHITE_INK);
  assert.deepEqual(inkOf({ scheme: "light" }), BLACK_INK);
  assert.deepEqual(inkOf(undefined), WHITE_INK);
});
