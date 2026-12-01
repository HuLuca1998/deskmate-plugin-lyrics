// QQ 音乐 QRC 逐字歌词的 3DES 解密。
//
// 移植自 Yudaotor/lyrimuse 的 lyrimuse-engine/des3_qmusic.go（qm3DESDecrypt / qm3DESEncrypt 及其辅助函数）
// 和 qq.go 的 decryptQRC。Go 版注明它逐字移植自社区逆向的实现：
// https://github.com/WXRIW/QQMusicDecoder（C#）与 https://github.com/chenmozhijin/LDDC（Python）。
//
// 为什么手写：这不是标准 FIPS-46 DES（Go 标准库 crypto/des 解出来不是合法 zlib 流），
// 而且 WebCrypto 本来就不支持 3DES。魔数与位运算顺序原样保留，任何「看起来等价」的改写都可能对不上 QQ 的密文。
//
// JS 位运算是 32 位有符号的：Go 里 uint32 的右移在这里一律写 >>>，拼完的字用 >>> 0 拉回无符号。

const sbox: readonly (readonly number[])[] = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7,
    0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0,
    15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10,
    3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15,
    13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8,
    13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7,
    1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15,
    13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4,
    3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9,
    14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14,
    11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11,
    10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6,
    4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1,
    13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2,
    6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7,
    1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8,
    2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];

function sb(box: number, i: number): number {
  return sbox[box]![i]!;
}

// qmBitnum：取 a 里第 b 位（按 QQ 这套实现的字节序），放到第 c 位。
function bitnum(a: Uint8Array, b: number, c: number): number {
  const byte = a[Math.floor(b / 32) * 4 + 3 - Math.floor((b % 32) / 8)]!;
  return ((byte >> (7 - (b % 8))) & 1) << c;
}

function bitnumIntr(a: number, b: number, c: number): number {
  return ((a >>> (31 - b)) & 1) << c;
}

function bitnumIntl(a: number, b: number, c: number): number {
  return ((a << b) & 0x80000000) >>> c;
}

function sboxBit(a: number): number {
  return (a & 32) | ((a & 31) >> 1) | ((a & 1) << 4);
}

// 初始置换的两张位序表：s0 取第 i 个，s1 取第 i 个，对应 Go 版逐项展开的 32 次 qmBitnum。
const ipS0 = [57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const ipS1 = [56, 48, 40, 32, 24, 16, 8, 0, 58, 50, 42, 34, 26, 18, 10, 2,
  60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6];

function initialPermutation(input: Uint8Array): [number, number] {
  let s0 = 0;
  let s1 = 0;
  for (let i = 0; i < 32; i++) {
    s0 |= bitnum(input, ipS0[i]!, 31 - i);
    s1 |= bitnum(input, ipS1[i]!, 31 - i);
  }
  return [s0 >>> 0, s1 >>> 0];
}

// 逆置换。Go 版按 data[3],data[2],…逐个字节展开；规律是第 k 个输出字节（k=0..7 对应 data[3],[2],[1],[0],[7],[6],[5],[4]）
// 依次取 s1/s0 交错的第 (7-k)+8m 位。这里按同一张下标表循环，每一项的位号与 Go 版逐一对照过。
const ipInvOrder = [3, 2, 1, 0, 7, 6, 5, 4];

function inversePermutation(s0: number, s1: number): Uint8Array {
  const data = new Uint8Array(8);
  for (let k = 0; k < 8; k++) {
    const base = 7 - k;
    data[ipInvOrder[k]!] =
      bitnumIntr(s1, base, 7) | bitnumIntr(s0, base, 6) | bitnumIntr(s1, base + 8, 5) |
      bitnumIntr(s0, base + 8, 4) | bitnumIntr(s1, base + 16, 3) | bitnumIntr(s0, base + 16, 2) |
      bitnumIntr(s1, base + 24, 1) | bitnumIntr(s0, base + 24, 0);
  }
  return data;
}

// 16 轮里每一轮的子密钥：6 个字节，每字节低 6 位有效。
type RoundKey = number[];
type Schedule = RoundKey[];

// F 函数输出的 P 置换位序（Go 版 qmF 末尾那 32 项）。
const pPerm = [15, 6, 19, 20, 28, 11, 27, 16, 0, 14, 22, 25, 4, 17, 30, 9,
  1, 7, 23, 13, 31, 26, 2, 8, 18, 12, 29, 5, 21, 10, 3, 24];

function f(state: number, key: RoundKey): number {
  const t1 = (bitnumIntl(state, 31, 0) | ((state & 0xf0000000) >>> 1) | bitnumIntl(state, 4, 5) |
    bitnumIntl(state, 3, 6) | ((state & 0x0f000000) >>> 3) | bitnumIntl(state, 8, 11) |
    bitnumIntl(state, 7, 12) | ((state & 0x00f00000) >>> 5) | bitnumIntl(state, 12, 17) |
    bitnumIntl(state, 11, 18) | ((state & 0x000f0000) >>> 7) | bitnumIntl(state, 16, 23)) >>> 0;
  const t2 = (bitnumIntl(state, 15, 0) | ((state & 0x0000f000) << 15) | bitnumIntl(state, 20, 5) |
    bitnumIntl(state, 19, 6) | ((state & 0x00000f00) << 13) | bitnumIntl(state, 24, 11) |
    bitnumIntl(state, 23, 12) | ((state & 0x000000f0) << 11) | bitnumIntl(state, 28, 17) |
    bitnumIntl(state, 27, 18) | ((state & 0x0000000f) << 9) | bitnumIntl(state, 0, 23)) >>> 0;

  const l = [
    (t1 >>> 24) & 0xff, (t1 >>> 16) & 0xff, (t1 >>> 8) & 0xff,
    (t2 >>> 24) & 0xff, (t2 >>> 16) & 0xff, (t2 >>> 8) & 0xff,
  ].map((v, i) => v ^ key[i]!);
  const [l0, l1, l2, l3, l4, l5] = l as [number, number, number, number, number, number];

  const s = ((sb(0, sboxBit(l0 >> 2)) << 28) |
    (sb(1, sboxBit(((l0 & 0x03) << 4) | (l1 >> 4))) << 24) |
    (sb(2, sboxBit(((l1 & 0x0f) << 2) | (l2 >> 6))) << 20) |
    (sb(3, sboxBit(l2 & 0x3f)) << 16) |
    (sb(4, sboxBit(l3 >> 2)) << 12) |
    (sb(5, sboxBit(((l3 & 0x03) << 4) | (l4 >> 4))) << 8) |
    (sb(6, sboxBit(((l4 & 0x0f) << 2) | (l5 >> 6))) << 4) |
    sb(7, sboxBit(l5 & 0x3f))) >>> 0;

  let out = 0;
  for (let i = 0; i < 32; i++) out |= bitnumIntl(s, pPerm[i]!, i);
  return out >>> 0;
}

// qmCrypt：单 DES 16 轮 Feistel。加密还是解密完全由子密钥顺序决定，这个函数本身不知道。
function crypt(input: Uint8Array, key: Schedule): Uint8Array {
  let [s0, s1] = initialPermutation(input);
  for (let idx = 0; idx < 15; idx++) {
    const prev = s1;
    s1 = (f(s1, key[idx]!) ^ s0) >>> 0;
    s0 = prev;
  }
  s0 = (f(s1, key[15]!) ^ s0) >>> 0;
  return inversePermutation(s0, s1);
}

const keyRndShift = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const keyPermC = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35];
const keyPermD = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3];
const keyCompression = [13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36,
  46, 54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31];

type Mode = "encrypt" | "decrypt";

function keySchedule(key: Uint8Array, mode: Mode): Schedule {
  const schedule: Schedule = Array.from({ length: 16 }, () => [0, 0, 0, 0, 0, 0]);
  let c = 0;
  let d = 0;
  for (let i = 0; i < 28; i++) {
    c |= bitnum(key, keyPermC[i]!, 31 - i);
    d |= bitnum(key, keyPermD[i]!, 31 - i);
  }
  c >>>= 0;
  d >>>= 0;
  for (let i = 0; i < 16; i++) {
    const shift = keyRndShift[i]!;
    c = (((c << shift) | (c >>> (28 - shift))) & 0xfffffff0) >>> 0;
    d = (((d << shift) | (d >>> (28 - shift))) & 0xfffffff0) >>> 0;
    const togen = mode === "decrypt" ? 15 - i : i;
    const rk = schedule[togen]!;
    rk.fill(0);
    for (let j = 0; j < 24; j++) {
      rk[Math.floor(j / 8)]! |= bitnumIntr(c, keyCompression[j]!, 7 - (j % 8));
    }
    for (let j = 24; j < 48; j++) {
      rk[Math.floor(j / 8)]! |= bitnumIntr(d, keyCompression[j]! - 27, 7 - (j % 8));
    }
  }
  return schedule;
}

function run3(schedules: Schedule[], data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let off = 0; off + 8 <= data.length; off += 8) {
    let block = data.subarray(off, off + 8);
    for (const s of schedules) block = crypt(block, s);
    out.set(block, off);
  }
  return out;
}

// qm3DESDecrypt：EDE3 解密（D(k3)→E(k2)→D(k1)），ECB，8 字节一块、块间不链接。末尾不足 8 字节的部分不处理（留 0）。
export function qm3desDecrypt(key: Uint8Array, data: Uint8Array): Uint8Array {
  if (key.length !== 24) throw new Error("3DES 密钥必须是 24 字节");
  return run3([
    keySchedule(key.subarray(16, 24), "decrypt"),
    keySchedule(key.subarray(8, 16), "encrypt"),
    keySchedule(key.subarray(0, 8), "decrypt"),
  ], data);
}

// qm3DESEncrypt：上面的逆运算（E(k1)→D(k2)→E(k3)）。库本身用不到，只给测试造密文、做往返校验。
export function qm3desEncrypt(key: Uint8Array, data: Uint8Array): Uint8Array {
  if (key.length !== 24) throw new Error("3DES 密钥必须是 24 字节");
  return run3([
    keySchedule(key.subarray(0, 8), "encrypt"),
    keySchedule(key.subarray(8, 16), "decrypt"),
    keySchedule(key.subarray(16, 24), "encrypt"),
  ], data);
}

// qrcDESKey（qq.go）：GetPlayLyricInfo 的 lyric / trans / roma 三个字段共用的固定密钥，社区公开、不是账号凭据。
export const qrcKey = new TextEncoder().encode("!@#)(*$%123ZXC!@!@#)(NHL");

export function hexToBytes(hex: string): Uint8Array | undefined {
  const s = hex.trim();
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return undefined;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (const v of b) s += v.toString(16).padStart(2, "0");
  return s;
}

// 解压后的大小封顶，跟 Go 版 krcDecompressedMaxBytes 同值：防一份畸形密文解出巨量数据。
const maxInflatedBytes = 8 << 20;

// 用网页标准的 DecompressionStream 解 zlib。抛错（流不完整、校验错、尾部多余数据）一律返回 undefined。
async function inflateStrict(data: Uint8Array): Promise<Uint8Array | undefined> {
  const ds = new DecompressionStream("deflate");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  // 写端的错误跟读端是同一个，读端会拿到；这里吞掉免得变成未处理的 rejection。
  writer.write(data as Uint8Array<ArrayBuffer>).catch(() => {});
  writer.close().catch(() => {});
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxInflatedBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// QQ 的密文按 8 字节对齐，zlib 流后面常跟着几个补齐字节。Go 的 zlib.Reader 读到流尾就停、不管后面；
// 网页的 DecompressionStream 却会因为「尾部有多余数据」报错。补齐最多 7 字节，所以从尾部逐个去掉再试，
// 只有恰好是 zlib 流原长的那一次能通过 Adler-32 校验，不会把截断的流误当成功。
async function inflateZlibPadded(data: Uint8Array): Promise<Uint8Array | undefined> {
  for (let trim = 0; trim < 8 && trim < data.length; trim++) {
    const out = await inflateStrict(data.subarray(0, data.length - trim));
    if (out) return out;
  }
  return undefined;
}

// decryptQRC（qq.go）：hex 密文 → 3DES 解密 → zlib 解压 → UTF-8 文本（通常是 <QrcInfos> XML，译文轨可能直接是 LRC）。
// 解不开返回空串，调用方当这一轨没有。
export async function decryptQrc(hex: string): Promise<string> {
  const raw = hexToBytes(hex);
  if (!raw || raw.length === 0 || raw.length % 8 !== 0) return "";
  const dec = qm3desDecrypt(qrcKey, raw);
  const inflated = await inflateZlibPadded(dec);
  if (!inflated) return "";
  return new TextDecoder("utf-8").decode(inflated);
}
