import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex, decryptQrc, hexToBytes, qm3desDecrypt, qm3desEncrypt, qrcKey } from "./des3.ts";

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

// 取自 qqqrcline_test.go 的 qqTestQRCContent / qqTestQRCXML：Go 版 qqEncryptQRCForTest 同法造的密文
// （zlib 压缩、补 0 到 8 字节对齐——这份补了 5 个字节——再 3DES 加密）。补齐字节正好考验解压对尾部多余数据的容忍。
const goQrcCipher = "adb55e0840a0dcfe7e6ad7ee8082ffcdc5785d41180906cfe55f5e663c3c4ff8989648b5cb44d117673cfbd9fb3f8ce073276eeef0e07454bbfbe73a75bb70207e0eb02e710202c095bbe6aef7202844209be47c97babf3e7dfb97959c28d19e8634418b938d66679c7542d6247bedd181ecee4406c8f7726aae005e9b9819e78019b1cbd2f552aca3d45c89fed161755fe0a6a0367ca9f312e92021d853eae41f829b04e22a38d8947d9bf481f68a20ac54fb33167e375b776d69751b6414ef6ec35ba921697d549aeb6ff3f0c6d9ef4b3375239c5a71b8be4b29cb857257edb8c0f7d3f66634e6cc2612a23099d67e55c86d8b5fcdf7e43d66905afa6bb0aec6dce91f902788fc2d6d9d694f1b071a77b9e506168b62ba";

const qqTestQRCContent = "[ti:测试曲]\n" +
  "[0,800]测试曲(0,400) - (400,100)歌手(500,300)\n" +
  "[1000,900]第(1000,300)一(1300,300)句(1600,300)\n" +
  "[2000,900]第(2000,300)二(2300,300)句(2600,300)\n" +
  "[3000,900]第(3000,300)三(3300,300)句(3600,300)\n" +
  "[4000,900]第(4000,300)四(4300,300)句(4600,300)";

const qqTestQRCXML = '<?xml version="1.0" encoding="utf-8"?>' + "\n" +
  '<QrcInfos><QrcHeadInfo SaveTime="1" Version="100"/><LyricInfo LyricCount="1">' +
  '<Lyric_1 LyricType="1" LyricContent="' + qqTestQRCContent + '"/></LyricInfo></QrcInfos>';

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
