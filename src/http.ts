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

// 能跨进程留住的小抽屉（插件那层接到 ctx.cache）：QQ 的匿名会话放这里，冷进程不用每首歌重拿一次。读出来的当 unknown 查。
export interface KeyValue {
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
}

// 各源共用的请求上下文：注入的 http 加上取消信号。
export interface SourceContext {
  http: HttpFn;
  signal?: AbortSignal;
  stats?: SearchStats;
  // 单个请求最多等多久（毫秒）；测试里调小
  timeoutMs?: number;
  // 吞掉的错误往这里记一行（哪个源、哪一步、什么错）：对面改了接口、解析抛错、解不开，表现都是「没找到」，没有这行分不清
  log?: (...args: unknown[]) => void;
  store?: KeyValue;
}

// 网络、存盘回来的东西一律当 unknown，用这几个逐项取：类型不对的当没有，不往下传
export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

// 这次请求没问成（被拒、被限流、答非所问）：记一笔，最后一无所获时调用方据此不当成「查无」
export function noteFailed(ctx: SourceContext): void {
  if (ctx.stats) ctx.stats.failed += 1;
}

// 是不是被取消了：看信号本身，不只看错误的名字（宿主用自定义的 reason 取消时名字不是 AbortError）
export function isAbort(ctx: Pick<SourceContext, "signal">, e: unknown): boolean {
  return ctx.signal?.aborted === true || (e as { name?: string } | undefined)?.name === "AbortError";
}

// 应答体最多认这么长（字符数）：歌词和搜索结果都是几十 KB；对面回一个几百 MB 的体，JSON.parse 会把进程撑爆
export const MAX_BODY_CHARS = 2_000_000;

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
    // 宿主代发的应答也是外面来的：形状不对、体太大的都当没问成
    const r = asRecord(res);
    if (!r || typeof r.status !== "number" || typeof r.body !== "string") throw new Error("malformed http response");
    if (r.body.length > MAX_BODY_CHARS) throw new Error("response too large");
    return res;
  } catch (e) {
    if (!isAbort(ctx, e)) noteFailed(ctx);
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
    if (res.status !== 404) noteFailed(ctx);
    return undefined;
  }
  try {
    return JSON.parse(res.body) as unknown;
  } catch {
    // 回了 200 却不是 JSON（公司网、酒店网的认证页、被劫持的页面）：也是没问成
    noteFailed(ctx);
    return undefined;
  }
}
