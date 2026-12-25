// 从封面取两种颜色做背景渐变，再把它们调到「主题的字压在上面看得清」：
// 深色主题（浅色的字）把封面颜色压暗，浅色主题（深色的字）把它提亮，色相留着。
// 字的颜色不写死，取 Deskmate 发来的主题变量 --foreground；看得清按 WCAG 的相对亮度算，不按 HSL 的 L——
// 以前只把 HSL 的 L 夹到 0.42，黄、绿、青的封面压完以后白字对比度只有 1.6～2.3:1。

export type Rgb = [number, number, number];

// 次要的字（歌手、时间、第二行歌词）在样式里是 --ink-soft：字色 88% 不透明度叠在底色上（ui/common.css）
export const SOFT_INK_ALPHA = 0.88;
// 调出来的底色要让次要的字也过 4.5:1，留一点余量给取整和渐变两端的插值
export const MIN_CONTRAST = 4.6;
// 菜单页、大窗口在调好的渐变上还叠着糊开的封面原图（多亮多暗都可能）：它最多占这么多（--art-opacity），
// 上面再盖一层主题的遮罩 --lyrics-scrim。最坏的封面（纯白 / 纯黑）下字也够清楚，算法和断言在 palette.test.ts。
export const ART_OPACITY = 0.45;

// 饱和度低于这个数的当黑白灰
const GRAY_SATURATION = 0.08;

// 没连上主题时的字色：和 ui/common.css 里 --ink 的退路一样
const FALLBACK_INK: Record<"dark" | "light", Rgb> = { dark: [250, 250, 250], light: [10, 10, 10] };

function channel(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

// WCAG 相对亮度（0～1）
export function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

// WCAG 对比度（1～21）
export function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// 半透明的 top 叠在 bottom 上是什么颜色（浏览器合成半透明就是这么在 sRGB 里按通道混的）
export function over(top: Rgb, alpha: number, bottom: Rgb): Rgb {
  return [0, 1, 2].map((i) => top[i]! * alpha + bottom[i]! * (1 - alpha)) as Rgb;
}

// 次要的字（--ink-soft）压在这个底色上的对比度
export function softContrast(ink: Rgb, ground: Rgb): number {
  return contrast(over(ink, SOFT_INK_ALPHA, ground), ground);
}

// 主题变量里的颜色（#rgb、#rrggbb、rgb(r g b)、rgb(r, g, b)）读成数；读不出来回 undefined。
// 主题消息是外面来的，当字符串逐项查。
export function parseColor(value: unknown): Rgb | undefined {
  if (typeof value !== "string") return undefined;
  const s = value.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
  }
  const m = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)$/i.exec(s);
  if (!m) return undefined;
  const rgb = [Number(m[1]), Number(m[2]), Number(m[3])] as Rgb;
  return rgb.every((v) => v <= 255) ? rgb : undefined;
}

// 这套主题的字是什么颜色
export function inkOf(theme: { scheme?: unknown; vars?: unknown } | undefined): Rgb {
  const vars = typeof theme?.vars === "object" && theme.vars !== null ? (theme.vars as Record<string, unknown>) : {};
  return parseColor(vars["--foreground"]) ?? FALLBACK_INK[theme?.scheme === "light" ? "light" : "dark"];
}

function toHsl([r, g, b]: Rgb): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === rn ? (gn - bn) / d + (gn < bn ? 6 : 0) : max === gn ? (bn - rn) / d + 2 : (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function fromHsl([h, s, l]: [number, number, number]): Rgb {
  const f = (n: number): number => {
    const k = (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

/**
 * 把一个封面颜色调成能垫在 ink 这种字下面的底色：色相不动，给一点饱和度免得灰成一片，
 * 亮度从一个好看的起点往「离字更远」的方向一步步挪，直到次要的字（88% 不透明度）也有 4.6:1。
 * 字是浅色就往暗挪，字是深色就往亮挪。
 */
export function toneFor(c: Rgb, ink: Rgb): Rgb {
  const [h, s, l] = toHsl(c);
  const lightInk = luminance(ink) > 0.4;
  // 有颜色的给足一点饱和度，免得灰成一片；本来就是黑白灰的封面不加——没有色相可言，硬加会凭空染成红褐色
  const sat = s < GRAY_SATURATION ? s : Math.max(s, 0.35);
  // 起点：浅色的字配中等偏暗（0.28～0.42），深色的字配偏亮（0.7～0.82）
  let level = lightInk ? Math.min(Math.max(l, 0.28), 0.42) : Math.min(Math.max(l, 0.7), 0.82);
  const step = lightInk ? -0.01 : 0.01;
  let out = fromHsl([h, sat, level]);
  while (softContrast(ink, out) < MIN_CONTRAST && level > 0 && level < 1) {
    level = Math.min(1, Math.max(0, level + step));
    out = fromHsl([h, sat, level]);
  }
  return out;
}

export function css([r, g, b]: Rgb): string {
  return `rgb(${Math.round(r)} ${Math.round(g)} ${Math.round(b)})`;
}

// 封面的两种颜色（左上、右下两块的平均色），已经调到 ink 压在上面看得清；
// 没封面、读不了（画不出来）回 undefined：页面就用主题自己的卡片底色，不另造颜色
export async function paletteOf(src: string | undefined, ink: Rgb): Promise<[Rgb, Rgb] | undefined> {
  if (!src) return undefined;
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 8;
    canvas.height = 8;
    const g = canvas.getContext("2d");
    if (!g) return undefined;
    g.drawImage(img, 0, 0, 8, 8);
    const avg = (x: number, y: number): Rgb => {
      const d = g.getImageData(x, y, 4, 4).data;
      let r = 0;
      let gr = 0;
      let b = 0;
      for (let i = 0; i < d.length; i += 4) {
        r += d[i] ?? 0;
        gr += d[i + 1] ?? 0;
        b += d[i + 2] ?? 0;
      }
      const n = d.length / 4;
      return [r / n, gr / n, b / n];
    };
    return [toneFor(avg(0, 0), ink), toneFor(avg(4, 4), ink)];
  } catch {
    return undefined;
  }
}

// 把调好的两种颜色（或「没有」）写到页面的那一块上：--c1 / --c2 是背景渐变的两端，没有时去掉、落回样式表里的主题底色
export function applyPalette(surface: HTMLElement, colors: [Rgb, Rgb] | undefined): void {
  if (colors) {
    surface.style.setProperty("--c1", css(colors[0]));
    surface.style.setProperty("--c2", css(colors[1]));
  } else {
    surface.style.removeProperty("--c1");
    surface.style.removeProperty("--c2");
  }
  surface.style.setProperty("--art-opacity", String(ART_OPACITY));
}
