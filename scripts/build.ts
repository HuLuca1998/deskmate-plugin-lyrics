// 打包插件：tsc 把 src 编到 dist（相对引用的 .ts 改成 .js），再把 ui/ 下的页面和样式拷到 dist/ui。
// Deskmate 装插件时不跑任何构建（adr-009 §2），所以 dist 要提交进仓库：改了代码先 npm run build 再提交。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
execFileSync(path.join(root, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });
const ui = path.join(root, "ui");
for (const name of fs.readdirSync(ui)) {
  fs.copyFileSync(path.join(ui, name), path.join(root, "dist", "ui", name));
}
console.log("built dist/");
