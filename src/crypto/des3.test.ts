import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex, decryptQrc, hexToBytes, qm3desDecrypt, qm3desEncrypt, qrcKey } from "./des3.ts";
import { goQrcCipher, qqTestQRCXML } from "./des3.fixture.ts";

// 已知答案：用 Lyrimuse 原版 des3_qmusic.go 的 qm3DESDecrypt / qm3DESEncrypt 在 Go 里对这几段输入跑出来的结果
// （生成程序只是把 des3_qmusic.go 原样拷出来调用，没改一行）。TS 版逐字节一致才算移植对了。
const goVectors: { input: string; dec: string; enc: string }[] = [
  { input: "0000000000000000", dec: "d4f80aa34ca0b59c", enc: "a27b02aa779bf226" },
  { input: "0123456789abcdef", dec: "5a92c2297192224e", enc: "6c6467a1fc44c95b" },
  { input: "ffffffffffffffff0011223344556677", dec: "5b0da514d22899133f706d43d53196a8", enc: "4b789c44381642a356be465ce5104218" },
];

test("3DES 解密 / 加密与 Go 原版逐字节一致", () => {
  for (const v of goVectors) {
    const input = hexToBytes(v.input)!;
    assert.equal(bytesToHex(qm3desDecrypt(qrcKey, input)), v.dec, "解密 " + v.input);
    assert.equal(bytesToHex(qm3desEncrypt(qrcKey, input)), v.enc, "加密 " + v.input);
  }
});

test("加密再解密回到原文", () => {
  const plain = new TextEncoder().encode("[0,800]测试(0,400)曲(400,400)!!");
  const padded = new Uint8Array(Math.ceil(plain.length / 8) * 8);
  padded.set(plain);
  assert.deepEqual(qm3desDecrypt(qrcKey, qm3desEncrypt(qrcKey, padded)), padded);
});

test("decryptQrc 解开 Go 造的 QRC 密文（含 8 字节补齐）", async () => {
  assert.equal(await decryptQrc(goQrcCipher), qqTestQRCXML);
  assert.equal(await decryptQrc(goQrcCipher.toUpperCase()), qqTestQRCXML, "大写 hex 也认");
});

test("decryptQrc 解不开时返回空串", async () => {
  assert.equal(await decryptQrc(""), "");
  assert.equal(await decryptQrc("zz"), "");
  assert.equal(await decryptQrc("00112233"), "", "长度不是 8 的倍数");
  assert.equal(await decryptQrc("0000000000000000"), "", "解出来不是 zlib 流");
});
