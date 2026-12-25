// Deskmate 插件接口 3.0 的上下文类型，按宿主的 plugins/runner.ts（命令的 ctx）和 plugins/page-sdk.ts（页面的 ctx）定义，只写这个插件用到的。

export type Values = Record<string, boolean | number | string>;

export interface NowPlaying {
  trackKey: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  positionMs: number;
  atMs: number;
  rate: number;
  playing: boolean;
  player: string;
  artwork?: string;
}

export interface Theme {
  scheme: "light" | "dark";
  locale: string;
  vars: Record<string, string>;
}

type Unsubscribe = () => void;

interface Store {
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
}

// 页面这边的 data / cache 另有变动通知（别的页面、命令写了都会来）；key 是变了的那一项，整份换了时是 null。
// 老一点的宿主没有，用之前先看在不在。
interface PageStore extends Store {
  onChange?(fn: (key: string | null) => void): Unsubscribe;
}

// 命令拿到的 ctx：每条命令一份，进程随时可能换新的，要留下来的只能写 data / cache。
export interface CommandContext {
  id: string;
  apiVersion: string;
  dataDir: string;
  cacheDir: string;
  mode: "normal" | "dev" | "test";
  // 超时、页面不等了：长命令看它停下
  signal: AbortSignal;
  log(...args: unknown[]): void;
  settings: { get(): Values };
  data: Store;
  cache: Store & { clear(): Promise<void> };
  widgets: { update(widget: string, view: Record<string, unknown> | null): Promise<void> };
  media: {
    // 这台电脑读不到正在播放时抛错
    now(): Promise<NowPlaying | null>;
    positionAt(np: Pick<NowPlaying, "positionMs" | "atMs" | "rate" | "durationMs">, nowMs?: number): number;
  };
  http: {
    fetch(
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ): Promise<{ status: number; headers: Record<string, string>; body: string; url: string }>;
  };
}

export type Command = (params: unknown, ctx: CommandContext) => Promise<unknown>;

interface Frame {
  width: number;
  height: number;
  cells?: { w: number; h: number };
  mode?: "card" | "expanded";
}

export interface PageContext {
  id: string;
  apiVersion: string;
  settings: {
    get(): Values;
    set(key: string, value: Values[string]): Promise<Values>;
    onChange(fn: (values: Values) => void): Unsubscribe;
  };
  data: PageStore;
  // onCleared：主人在设置里点了「清理缓存」
  cache: PageStore & { onCleared?(fn: () => void): Unsubscribe };
  media: {
    now(): Promise<NowPlaying | null>;
    onChange(fn: (np: NowPlaying | null, available: boolean) => void): Unsubscribe;
    control(action: "play" | "pause" | "toggle" | "next" | "previous"): Promise<void>;
    seek(positionMs: number): Promise<void>;
    positionAt(np: Pick<NowPlaying, "positionMs" | "atMs" | "rate" | "durationMs">, nowMs?: number): number;
  };
  desktop: { open(card: string): Promise<void>; close(card: string): Promise<void> };
  // 跑这个插件的一条命令（main 导出的 commands 里的一个）；命令抛错这里就 throw
  call<T = unknown>(command: string, params?: unknown): Promise<T>;
  theme(): Theme | undefined;
  onTheme(fn: (theme: Theme) => void): Unsubscribe;
  ui: {
    visible(): boolean;
    onVisibility(fn: (visible: boolean) => void): Unsubscribe;
    frame(): Frame | undefined;
    onFrame(fn: (frame: Frame) => void): Unsubscribe;
  };
}

// 地址写成变量，免得 TypeScript 在构建时解析宿主下发的 SDK。
export async function connect(): Promise<PageContext> {
  const url = "/__deskmate/sdk.js";
  const sdk = (await import(url)) as { connect(): Promise<PageContext> };
  return sdk.connect();
}
