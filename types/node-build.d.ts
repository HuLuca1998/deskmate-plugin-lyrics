// 构建脚本 scripts/build.ts 用到的几个 Node 函数：同 node-test.d.ts，不装 @types/node，手写最小声明。
// src 里的运行时代码不得引用这些模块（插件跑在没有 Node 的沙箱里）。

declare module "node:child_process" {
  export function execFileSync(file: string, args: string[], options?: { cwd?: string; stdio?: "inherit" | "pipe" }): unknown;
}

declare module "node:fs" {
  const fs: {
    rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
    readdirSync(path: string): string[];
    copyFileSync(from: string, to: string): void;
  };
  export default fs;
}

declare module "node:path" {
  const path: { join(...parts: string[]): string };
  export default path;
}

declare module "node:url" {
  export function fileURLToPath(url: URL): string;
}
