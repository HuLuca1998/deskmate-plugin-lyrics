// Deskmate 2.0 的上下文类型，按 runner.ts 和 page-sdk.ts 定义。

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
  get(): Promise<Record<string, unknown>>;
  save(value: Record<string, unknown>): Promise<void>;
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
  onChange(fn: (key: string | null) => void): Unsubscribe;
}

interface SharedContext {
  id: string;
  apiVersion: string;
  settings: {
    get(): Values;
    set(key: string, value: Values[string]): Promise<Values>;
    onChange(fn: (values: Values) => void): Unsubscribe;
  };
  data: Store;
  cache: Store & {
    clear(): Promise<void>;
    onCleared(fn: () => void): Unsubscribe;
  };
  media: {
    now(): Promise<NowPlaying | null>;
    onChange(fn: (np: NowPlaying | null, available: boolean) => void): Unsubscribe;
    control(action: "play" | "pause" | "toggle" | "next" | "previous"): Promise<void>;
    seek(positionMs: number): Promise<void>;
    positionAt(np: Pick<NowPlaying, "positionMs" | "atMs" | "rate" | "durationMs">, nowMs?: number): number;
  };
  desktop: { open(card: string): Promise<void>; close(card: string): Promise<void> };
  broadcast(topic: string, data: unknown): Promise<void>;
  onMessage(topic: string, fn: (data: unknown) => void): Unsubscribe;
}

export interface BackendContext extends SharedContext {
  dir: string;
  dataDir: string;
  cacheDir: string;
  mode: "normal" | "test";
  log(...args: unknown[]): void;
  http: {
    fetch(
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ): Promise<{ status: number; headers: Record<string, string>; body: string; url: string }>;
  };
  widgets: { update(widget: string, view: Record<string, unknown> | null): Promise<void> };
  projects: { list(): Promise<{ id: string; name: string; path: string }[]> };
  open(target: unknown, opts?: { session?: string; source?: string }): Promise<unknown>;
  tools: {
    register(specs: {
      name: string;
      run(args: Record<string, unknown>, call: unknown): unknown;
    }[]): Promise<void>;
  };
  receipts: { handle(fn: (request: unknown) => unknown): Unsubscribe };
  context: { provide(fn: (request: unknown) => unknown): Unsubscribe };
  handle(method: string, fn: (params: unknown) => unknown): Unsubscribe;
  onPresence(fn: (presence: { open: number; visible: number }) => void): Unsubscribe;
  onDispose(fn: () => void | Promise<void>): Unsubscribe;
}

interface Frame {
  width: number;
  height: number;
  cells?: { w: number; h: number };
  mode?: "card" | "expanded";
}

export interface PageContext extends SharedContext {
  view: { id: string; session: string; project: string } | undefined;
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  open(target: Record<string, unknown>, opts?: { session?: string }): Promise<unknown>;
  onOpen(fn: (event: {
    target: Record<string, unknown>;
    source: "user" | "agent" | "follow";
  }) => void): Unsubscribe;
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
