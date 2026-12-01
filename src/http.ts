// 网络请求由宿主注入，库里不直接 fetch：插件跑在 Chromium 沙箱渲染进程里，
// 生产环境由宿主在主进程代发，这样不受跨域限制，也能带 Referer / User-Agent / Cookie 这类浏览器不让页面设的头。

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

// 各源共用的请求上下文：注入的 http 加上取消信号。
export interface SourceContext {
  http: HttpFn;
  signal?: AbortSignal;
}

// 发请求前先看取消信号；宿主的 http 不一定认 signal，至少别在已取消后再发新请求。
export async function request(ctx: SourceContext, req: HttpRequest): Promise<HttpResponse> {
  ctx.signal?.throwIfAborted();
  const res = await ctx.http(req);
  ctx.signal?.throwIfAborted();
  return res;
}

// 取 JSON；非 200 或解不开都当没问成，返回 undefined。各源都按「没问成 ≠ 查无」区分，调用方据此换路。
export async function requestJson(ctx: SourceContext, req: HttpRequest): Promise<unknown> {
  const res = await request(ctx, req);
  if (res.status !== 200) return undefined;
  try {
    return JSON.parse(res.body) as unknown;
  } catch {
    return undefined;
  }
}
