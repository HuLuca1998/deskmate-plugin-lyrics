// Deskmate 2.0 的上下文类型，按 runner.ts 和 page-sdk.ts 定义。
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
