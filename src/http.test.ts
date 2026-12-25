import { test } from "node:test";
import assert from "node:assert/strict";
import {
  asArray, asNumber, asRecord, asString, isAbort, MAX_BODY_CHARS, request, requestJson, type HttpResponse, type SourceContext,
} from "./http.ts";

function ctxWith(reply: () => Promise<unknown>, over: Partial<SourceContext> = {}): SourceContext & { stats: { failed: number } } {
  return { http: reply as SourceContext["http"], stats: { failed: 0 }, ...over };
}

const ok = (body: string, status = 200): HttpResponse => ({ status, headers: {}, body });

test("request：应答体太大、形状不对都当没问成，不往下交", async () => {
  const big = ctxWith(async () => ok("x".repeat(MAX_BODY_CHARS + 1)));
  await assert.rejects(request(big, { url: "https://a.test/" }));
  assert.equal(big.stats.failed, 1);

  const edge = ctxWith(async () => ok("x".repeat(MAX_BODY_CHARS)));
  assert.equal((await request(edge, { url: "https://a.test/" })).body.length, MAX_BODY_CHARS, "正好在上限上的照收");
  assert.equal(edge.stats.failed, 0);

  for (const bad of [null, "text", { status: "200", headers: {}, body: "" }, { status: 200, headers: {}, body: 5 }, { status: 200 }]) {
    const c = ctxWith(async () => bad);
    await assert.rejects(request(c, { url: "https://a.test/" }), JSON.stringify(bad));
    assert.equal(c.stats.failed, 1);
  }
});

test("request：到时限不等了算没问成；被取消的不算", async () => {
  const hung = ctxWith(() => new Promise(() => {}), { timeoutMs: 20 });
  await assert.rejects(request(hung, { url: "https://a.test/" }));
  assert.equal(hung.stats.failed, 1);

  const ac = new AbortController();
  // 宿主用自定义的 reason 取消：错误名不是 AbortError，也得认出来是取消
  const cancelled = ctxWith(() => new Promise((_, reject) => ac.signal.addEventListener("abort", () => reject(new Error("host gave up")))), {
    signal: ac.signal,
  });
  const pending = request(cancelled, { url: "https://a.test/" });
  ac.abort(new Error("host gave up"));
  await assert.rejects(pending);
  assert.equal(cancelled.stats.failed, 0, "取消不是没问成");
  assert.equal(isAbort({ signal: ac.signal }, new Error("whatever")), true);
  assert.equal(isAbort({}, new Error("whatever")), false);
  assert.equal(isAbort({}, Object.assign(new Error("x"), { name: "AbortError" })), true);
});

test("requestJson：只有 404 是对面明说没有，别的状态和解不开的 JSON 都记没问成", async () => {
  const cases: [HttpResponse, unknown, number][] = [
    [ok('{"a":1}'), { a: 1 }, 0], [ok("", 404), undefined, 0], [ok("", 403), undefined, 1], [ok("", 429), undefined, 1],
    [ok("", 502), undefined, 1], [ok("<html>login</html>"), undefined, 1],
  ];
  for (const [reply, want, failed] of cases) {
    const c = ctxWith(async () => reply);
    assert.deepEqual(await requestJson(c, { url: "https://a.test/" }), want, `${reply.status} ${reply.body}`);
    assert.equal(c.stats.failed, failed, `${reply.status} ${reply.body}`);
  }
});

test("逐项取值：类型不对的当没有", () => {
  assert.deepEqual(asRecord({ a: 1 }), { a: 1 });
  for (const v of [null, undefined, 1, "s", [1], true]) assert.equal(asRecord(v), undefined);
  assert.equal(asString("x"), "x");
  for (const v of [null, undefined, 1, {}, []]) assert.equal(asString(v), "");
  assert.equal(asNumber(3), 3);
  for (const v of [null, "3", Number.NaN, Number.POSITIVE_INFINITY, {}]) assert.equal(asNumber(v), undefined);
  assert.deepEqual(asArray([1]), [1]);
  for (const v of [null, "abc", { length: 1 }]) assert.deepEqual(asArray(v), []);
});
