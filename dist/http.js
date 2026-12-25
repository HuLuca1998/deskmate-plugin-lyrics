// 网络请求由宿主注入，库里不直接 fetch：插件接口 3.0 起命令跑在宿主起的 Node 进程里，由 ctx.http 代发，
// 能带 Referer / User-Agent / Cookie 这类浏览器不让页面设的头；测试里换成假的。
// 网络、存盘回来的东西一律当 unknown，用这几个逐项取：类型不对的当没有，不往下传
export function asRecord(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v) ? v : undefined;
}
export function asString(v) {
    return typeof v === "string" ? v : "";
}
export function asNumber(v) {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
export function asArray(v) {
    return Array.isArray(v) ? v : [];
}
// 这次请求没问成（被拒、被限流、答非所问）：记一笔，最后一无所获时调用方据此不当成「查无」
export function noteFailed(ctx) {
    if (ctx.stats)
        ctx.stats.failed += 1;
}
// 是不是被取消了：看信号本身，不只看错误的名字（宿主用自定义的 reason 取消时名字不是 AbortError）
export function isAbort(ctx, e) {
    return ctx.signal?.aborted === true || e?.name === "AbortError";
}
// 应答体最多认这么长（字符数）：歌词和搜索结果都是几十 KB；对面回一个几百 MB 的体，JSON.parse 会把进程撑爆
export const MAX_BODY_CHARS = 2_000_000;
// 一个请求连上了不回，会把整条命令拖到宿主的 60 秒上限，别的源早拿到的歌词也跟着丢：每个请求自己限时
export const REQUEST_TIMEOUT_MS = 8000;
// 发请求前先看取消信号；宿主的 http 不一定认 signal，至少别在已取消后再发新请求。
export async function request(ctx, req) {
    ctx.signal?.throwIfAborted();
    let timer;
    try {
        const res = await Promise.race([
            ctx.http(req),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("request timed out")), ctx.timeoutMs ?? REQUEST_TIMEOUT_MS);
            }),
        ]);
        ctx.signal?.throwIfAborted();
        // 宿主代发的应答也是外面来的：形状不对、体太大的都当没问成
        const r = asRecord(res);
        if (!r || typeof r.status !== "number" || typeof r.body !== "string")
            throw new Error("malformed http response");
        if (r.body.length > MAX_BODY_CHARS)
            throw new Error("response too large");
        return res;
    }
    catch (e) {
        if (!isAbort(ctx, e))
            noteFailed(ctx);
        throw e;
    }
    finally {
        clearTimeout(timer);
    }
}
// 取 JSON；非 200 或解不开都当没问成，返回 undefined。各源都按「没问成 ≠ 查无」区分，调用方据此换路。
export async function requestJson(ctx, req) {
    const res = await request(ctx, req);
    // 只有 404 是对面明说没有；别的状态（403 风控、429 限流、5xx、302 到认证页）都是没问成
    if (res.status !== 200) {
        if (res.status !== 404)
            noteFailed(ctx);
        return undefined;
    }
    try {
        return JSON.parse(res.body);
    }
    catch {
        // 回了 200 却不是 JSON（公司网、酒店网的认证页、被劫持的页面）：也是没问成
        noteFailed(ctx);
        return undefined;
    }
}
