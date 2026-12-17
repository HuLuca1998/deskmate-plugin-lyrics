// Deskmate 插件接口 3.0 的上下文类型，按宿主的 plugins/runner.ts（命令的 ctx）和 plugins/page-sdk.ts（页面的 ctx）定义，只写这个插件用到的。
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
// 地址写成变量，免得 TypeScript 在构建时解析宿主下发的 SDK。
export async function connect() {
    const url = "/__deskmate/sdk.js";
    const sdk = (await import(__rewriteRelativeImportExtension(url)));
    return sdk.connect();
}
