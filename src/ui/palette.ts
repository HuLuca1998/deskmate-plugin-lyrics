// 从封面取两种颜色，做背景渐变（桌面卡片、菜单页没封面时）：缩到 8×8 取左上和右下两块的平均色，
// 再把亮度压到白字看得清的范围（白字对底色的对比度要够，亮度上限 0.42 时约 4.5:1 以上）。

export type Rgb = [number, number, number];

export const FALLBACK: [Rgb, Rgb] = [
  [58, 75, 216],
  [106, 63, 184],
];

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

// 压到白字能看清的亮度，并给一点饱和度，免得灰成一片
export function forWhiteText(c: Rgb): Rgb {
  const [h, s, l] = toHsl(c);
  return fromHsl([h, Math.max(s, 0.35), Math.min(Math.max(l, 0.28), 0.42)]);
}

export function css([r, g, b]: Rgb): string {
  return `rgb(${r} ${g} ${b})`;
}

// 封面的两种颜色；读不了（没封面、画不出来）回 FALLBACK
export async function paletteOf(src: string | undefined): Promise<[Rgb, Rgb]> {
  if (!src) return FALLBACK;
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 8;
    canvas.height = 8;
    const g = canvas.getContext("2d");
    if (!g) return FALLBACK;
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
    return [forWhiteText(avg(0, 0)), forWhiteText(avg(4, 4))];
  } catch {
    return FALLBACK;
  }
}
