// Deskmate 交给插件的 ctx 里本插件用到的部分（Deskmate 仓库 server/src/plugins/sdk-runtime.ts 的 PluginContext）。
// 插件仓库不依赖 Deskmate 仓库，这里抄一份；接口版本见 deskmate-plugin.json 的 engines.deskmate。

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

export interface PluginContext {
  id: string;
  ui?: {
    visible(): boolean;
    onVisibility(fn: (visible: boolean) => void): () => void;
  };
  onDispose?(fn: () => void | Promise<void>): () => void;
  settings: { get(): Values; onChange(fn: (values: Values) => void): () => void };
  data: {
    onChange?(fn: (key: string | null) => void): () => void;
    get(): Promise<Record<string, unknown>>;
    save(value: Record<string, unknown>): Promise<void>;
    // 插件接口 1.1：只读、只改一个键，几处同时存也不会互相盖掉
    read(key: string): Promise<unknown>;
    write(key: string, value: unknown): Promise<void>;
  };
  // 插件接口 1.3：独立隔离的可清理缓存（~/.deskmate/cache/plugins/lyrics/，上限 16MB）
  cache?: {
    onChange?(fn: (key: string | null) => void): () => void;
    get(): Promise<Record<string, unknown>>;
    save(value: Record<string, unknown>): Promise<void>;
    read(key: string): Promise<unknown>;
    write(key: string, value: unknown): Promise<void>;
    clear(): Promise<void>;
    onCleared(fn: () => void): () => void;
  };
  http: {
    fetch(
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  };
  widgets: { update(widget: string, view: Record<string, unknown> | null): Promise<void> };
  media: {
    now(): Promise<NowPlaying | null>;
    onChange(fn: (np: NowPlaying | null, available: boolean) => void): () => void;
    control(action: "play" | "pause" | "toggle" | "next" | "previous"): Promise<void>;
    seek(positionMs: number): Promise<void>;
    positionAt(np: NowPlaying, nowMs?: number): number;
  };
  desktop: { open(card: string): Promise<void>; close(card: string): Promise<void> };
  pet?: {
    setActivity(
      activity: {
        event?: string;
        state: "vibing" | "working" | "waiting" | "sleeping" | "error";
        posture?: "roam" | "perch";
        tempo?: "slow" | "normal" | "fast";
        bubble?: string;
        action?: { type: "openPanel" | "openDesktop"; target: string };
      } | null,
    ): Promise<void>;
    react(reaction: {
      event?: string;
      kind: "notify" | "celebrate" | "hop" | "wave" | "curious" | "error";
      mood?: "info" | "ok" | "warn" | "danger";
      bubble?: string;
      durationMs?: number;
      action?: { type: "openPanel" | "openDesktop"; target: string };
    }): Promise<void>;
  };
  theme(): Theme | undefined;
  onTheme(fn: (theme: Theme) => void): () => void;
}

// 页面里拿 ctx：sdk 由 Deskmate 在插件自己的来源下发（/__deskmate/sdk.js）。
// 地址写成变量，免得 TypeScript 去找这个模块。
export async function connect(): Promise<PluginContext> {
  const url = "/__deskmate/sdk.js";
  const sdk = (await import(url)) as { connect(): Promise<PluginContext> };
  return sdk.connect();
}
