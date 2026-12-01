// Deskmate 交给插件的 ctx 里本插件用到的部分（Deskmate 仓库 server/src/plugins/sdk-runtime.ts 的 PluginContext）。
// 插件仓库不依赖 Deskmate 仓库，这里抄一份；接口版本见 deskmate-plugin.json 的 engines.deskmate。
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
// 页面里拿 ctx：sdk 由 Deskmate 在插件自己的来源下发（/__deskmate/sdk.js）。
// 地址写成变量，免得 TypeScript 去找这个模块。
export async function connect() {
    const url = "/__deskmate/sdk.js";
    const sdk = (await import(__rewriteRelativeImportExtension(url)));
    return sdk.connect();
}
