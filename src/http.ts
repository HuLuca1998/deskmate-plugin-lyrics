// 网络请求由宿主注入，库里不直接 fetch：插件接口 3.0 起命令跑在宿主起的 Node 进程里，由 ctx.http 代发，
// 能带 Referer / User-Agent / Cookie 这类浏览器不让页面设的头；测试里换成假的。

export interface HttpRequest {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;

// 一次查词里「没问成」的次数（连不上、超时、限流、对面出错）：最后一无所获时用它分清「查无」和「没问成」。
export interface SearchStats {
  failed: number;
}

// 各源共用的请求上下文：注入的 http 加上取消信号。
export interface SourceContext {
  http: HttpFn;
  signal?: AbortSignal;
  stats?: SearchStats;
  // 单个请求最多等多久（毫秒）；测试里调小
  timeoutMs?: number;
}

// 一个请求连上了不回，会把整条命令拖到宿主的 60 秒上限，别的源早拿到的歌词也跟着丢：每个请求自己限时
export const REQUEST_TIMEOUT_MS = 8000;

// 发请求前先看取消信号；宿主的 http 不一定认 signal，至少别在已取消后再发新请求。
export async function request(ctx: SourceContext, req: HttpRequest): Promise<HttpResponse> {
  ctx.signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      ctx.http(req),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("request timed out")), ctx.timeoutMs ?? REQUEST_TIMEOUT_MS);
      }),
    ]);
    ctx.signal?.throwIfAborted();
    return res;
  } catch (e) {
    if ((e as { name?: string } | undefined)?.name !== "AbortError" && ctx.stats) ctx.stats.failed += 1;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 取 JSON；非 200 或解不开都当没问成，返回 undefined。各源都按「没问成 ≠ 查无」区分，调用方据此换路。
export async function requestJson(ctx: SourceContext, req: HttpRequest): Promise<unknown> {
  const res = await request(ctx, req);
  // 只有 404 是对面明说没有；别的状态（403 风控、429 限流、5xx、302 到认证页）都是没问成
  if (res.status !== 200) {
    if (res.status !== 404 && ctx.stats) ctx.stats.failed += 1;
    return undefined;
  }
  try {
    return JSON.parse(res.body) as unknown;
  } catch {
    // 回了 200 却不是 JSON（公司网、酒店网的认证页、被劫持的页面）：也是没问成
    if (ctx.stats) ctx.stats.failed += 1;
    return undefined;
  }
}
