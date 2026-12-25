# lyrics —— Deskmate 歌词插件的数据层

这个库是 Deskmate 第一个外来插件「歌词插件」的**数据层**：给一首歌（歌名、歌手、专辑、时长），从网易云音乐、QQ 音乐、LRCLIB 并发查歌词，挑出最可信的一份，解析成统一模型（`src/` 下的查词这一层不碰界面；插件的命令、组件和三张页面在 `src/plugin/`、`src/ui/`，见下文）。

查歌词的逻辑移植自开源 macOS 歌词 app [Yudaotor/lyrimuse](https://github.com/Yudaotor/lyrimuse)（GPL-3.0），本库因此同样以 GPL-3.0-only 发布。

## 运行环境

本版要求 Deskmate 插件接口 3.0（清单 `engines.deskmate` 为 `^3.0`）。插件没有常驻进程：`main` 导出两条命令，有调用时 Deskmate 才起进程，跑完闲 30 秒就退。

- `widgets`：清单里的触发器（`on`）在「音乐与歌词」或「透明歌词」组件露着时，换歌、暂停、拖进度、改设置、组件露出来那一刻各跑一次。它读正在播放、查缓存（没有就先交歌名再联网查），把整首带时间的歌词连同 `trackKey` 一次交给两个组件；之后挑当前句、逐字填色、暂停和拖进度都由 Deskmate 按正在播放的实时进度自己来。同一首、歌词和偏移都没变时不再交。组件都藏着时 Deskmate 不听正在播放，也不起插件进程。
- `lyrics`：页面要这首的歌词时调（页面先读缓存，没有才调），`{ fresh: true }` 是「重新找歌词」，找完也让组件换上。

单曲偏移存在 `ctx.data`，歌词缓存在 `ctx.cache`，页面和命令共用；偏移直接折进交给组件的时间里。清单无需声明媒体或联网权限。

QQ 的 QRC 使用纯 TypeScript 实现的定制 3DES，以及 Node 提供的 `DecompressionStream` 和 `TextDecoder`。

数据层接收调用方注入的 `HttpFn`。

```ts
type HttpFn = (req: { url: string; method?: "GET" | "POST"; headers?: Record<string, string>; body?: string })
  => Promise<{ status: number; headers: Record<string, string>; body: string }>;
```

生产环境使用命令的 `ctx.http.fetch`，由 Node 发出请求，支持 `Referer` / `User-Agent` / `Cookie`。注入的实现遵循以下约定。

- 原样转发 `headers`（下表各源都靠它们）；
- 非 2xx 也照常返回 `status` 和 `body`，不要抛错（各源按状态码与应答体区分「没问成」和「查无」）；
- 网络失败时抛错即可，库会把那一源当作没结果。

## 用法

```ts
import { searchLyrics } from "@deskmate-plugins/lyrics";

const result = await searchLyrics(
  { title: "浮夸", artist: "陈奕迅", album: "U87", durationMs: 283_000 },
  { http, sources: ["netease", "qq", "lrclib"], signal },
);
if (result) {
  result.lyrics;   // 统一模型，见下
  result.score;    // 打分，纯文本兜底时为 0
  result.matched;  // 源曲库里配到的那一条：{ title, artists, album, durationMs? }
  result.doubt;    // 时长或版本对不上、可能配的是另一个版本：歌词照用，界面提一句
}
```

- `sources` 省略时三个源都查；`signal` 取消时抛 `AbortError`。
- 全都过不了门时返回 `undefined`。
- 可选：`stats`（记这一次有几个请求没问成，一无所获时调用方据此分清「没问成」和「查无」）、`log`（吞掉的错误记一行）、`store`（能跨进程留住的小抽屉，QQ 的匿名会话放这里）。

## 统一模型

```ts
interface LyricLine {
  startMs: number; endMs: number; text: string;
  words?: { text: string; startMs: number; endMs: number }[];  // 逐字，只有逐字歌词才有
  translation?: string;                                         // 译文（网易云 tlyric、QQ trans）
}
interface Lyrics {
  source: "netease" | "qq" | "lrclib"; songId: string;
  lines: LyricLine[];
  synced: boolean;      // false = 纯文本，各行时间都是 0
  wordByWord: boolean;  // 至少一部分行带 words
}
```

时间都是毫秒、从曲首算起的绝对时间。逐行歌词的 `endMs` 是下一句的开始（最后一句 +5 秒）；逐字歌词照源里的行长和词长。

## 怎么挑

1. **身份门**：各源的搜索结果先过「歌名、歌手对得上」——歌名只认归一化后相等、去括号后相等、或中英双语别名，**绝不认子串**（「Real Love」不能配「Real Love Baby」）；歌手认合作署名里的任一位。源自报时长跟本地差 12% 以上的排到后面。每个源最多为排前两条的曲目取歌词。
2. **打分**（`src/match.ts`）：先判废——不是真的逐行带时间戳（至少 3 行、过半带时间戳、至少 3 个不同时间）、整份只是职员表或纯音乐占位、本地是伴奏版。然后累加：末句与时长吻合 +100～300、超过曲长 5 秒以上 −700、明显对不上 −500、源自报的是另一次录音 −400、**可用的逐字 +400**、真正在唱的行数（封顶 200）、版本限定词对不上（Live / Demo / 伴奏…）−600、专辑亲和 +40～150、标题吻合 +30～120、带译文 +50；扣完夹到 1。来源本身不加分。
3. **选择**：带时间戳且分数 ≥ 1 的取最高分（同分按 `sources` 先后）。逐字的 +400 让「逐字 > 逐行」在同等条件下成立，但一份时长、版本都对不上的逐字不会压过一份全对的逐行。一份带时间戳的都没有时，才退到歌名歌手都对得上的纯文本（「无时间」排最后）。
4. **可能是另一个版本**：现场版、重录版、加速版只搜得到原版时，扣到只剩 1 分的那份照样交出去（比没有强），但结果带 `doubt`。判据是 `mayBeOtherVersion`：版本限定词不一致、末句超出曲长、源自报曲长是另一次录音；只是末句离曲尾远（尾奏长的歌）不算。每个源排第一的候选带了 `doubt` 时，把排第二的也取回来比。

## 各源

| 源 | 搜索 | 取词 | 需要的请求头 |
|---|---|---|---|
| 网易云 | `music.163.com/api/search/get`，空或被拒时 `/api/cloudsearch/pc` | `/api/song/lyric/v1`（一次拿齐 lrc、tlyric、yrc 明文逐字），没问成退老接口 `/api/song/lyric`（没有逐字） | `Referer: https://music.163.com/`、`User-Agent` |
| QQ 音乐 | `c.y.qq.com` / `shc.y.qq.com` 的 `client_search_cp`（`new_json=1`） | 网关 `u.y.qq.com/cgi-bin/musicu.fcg` 先 `GetSession` 拿匿名会话，再 `GetPlayLyricInfo` 取 qrc 逐字与译文（3DES + zlib 的 hex 密文）；网关没问成走 `lyric_download.fcg`；两边都没给整行时问 `fcg_query_lyric_new.fcg` | 网页接口：`Referer: https://y.qq.com/`、浏览器 `User-Agent`；网关：`Content-Type: application/json`、`Cookie: tmeLoginType=-1;`、`User-Agent: okhttp/3.14.9` |
| LRCLIB | `lrclib.net/api/get`（先带专辑、再不带），都不中再 `/api/search`（各歌名变体并发） | 搜索应答里直接带歌词，不再请求 | `User-Agent`（LRCLIB 要求标识调用方，宿主可换成自己的） |

不需要登录，也不需要用户的 Cookie。网易云限流时照样回 HTTP 200，拒绝写在应答体的 `code` 里（如 405），库按「没问成」处理并换路。三个源回来的 JSON 都当外面来的数据逐项看类型，类型不对的字段当没有；应答体超过 2 MB 的当没问成。

## 隐私：正在听什么会发给谁

查歌词要把这首歌告诉歌词源。**发什么**：歌名、歌手，有的请求还带专辑名和时长（网易云的搜索词带专辑名；LRCLIB 的精确查询、QQ 取逐字歌词的那一步带专辑名和时长）。**发给谁**：网易云音乐（`music.163.com`）、QQ 音乐（`*.y.qq.com`）、LRCLIB（`lrclib.net`），按设置里开着的那几个。**什么时候发**：一首歌第一次要歌词、缓存里没有的时候——组件露着时换歌会自动查，打开歌词页、桌面歌词时也会；主人点「重新找歌词」会再查一次；没查成时页面露着会隔一阵自己再试。查到的存在本机缓存里，同一首不再发。

不带你的账号和 Cookie（QQ 那边用的是它自己发的匿名会话），也不发播放进度、播放器是哪个、别的歌；和任何联网请求一样，对面看得到这台电脑的网络地址。**怎么关**：设置里三个「从 … 找」的开关，关哪个就不再问哪个；三个都关了就完全不联网，只用已经缓存的。

## 来源

移植自 [Yudaotor/lyrimuse](https://github.com/Yudaotor/lyrimuse) 提交 `9d74d78`（2026-11-19），每个函数的注释里写了原文件名：

| 本库 | Lyrimuse 原文件 |
|---|---|
| `src/crypto/des3.ts` | `lyrimuse-engine/des3_qmusic.go`、`qq.go` 的 `decryptQRC` |
| `src/parse/lrc.ts` | `lyrimuse/Sources/LyrimuseCore/Lyrics/LRCParser.swift`、`lyrimuse-engine/wordtimedlrc.go`、`match.go`（`isTimedLRC`）、`shared/lyric-notices.json` |
| `src/parse/yrc.ts` | `lyrimuse/Sources/LyrimuseCore/Lyrics/YRCParser.swift`、`lyrimuse-engine/yrcwhitespace.go` |
| `src/parse/qrc.ts` | `lyrimuse-engine/qq.go`（`extractQRCLyricContent`、`qrcToYRC`、`qrcToLineLRC`、辅助轨清洗）、`qqfallback.go` |
| `src/names.ts` | `lyrimuse-engine/match.go`（归一化、歌名门、版本限定词、专辑分、歌手比对、搜索词变体）、`fold.go`、`artistnameform.go`、`titledash.go` |
| `src/match.ts` | `lyrimuse-engine/match.go`（`scoreLyricCandidateDetailed` 核心各档、判废、末句时间戳、时长、逐字覆盖率）、`lyricmarker.go`、`lyricspeaker.go`、`netease.go` |
| `src/sources/netease.ts` | `lyrimuse-engine/netease.go`、`neteasefallback.go` |
| `src/sources/qq.ts` | `lyrimuse-engine/qq.go`、`qqfallback.go` |
| `src/sources/lrclib.ts` | `lyrimuse-engine/lrclib.go` |

QQ 音乐 QRC 的 3DES 不是标准 DES，Lyrimuse 注明它逐字移植自社区逆向的实现：[WXRIW/QQMusicDecoder](https://github.com/WXRIW/QQMusicDecoder)（C#）与 [chenmozhijin/LDDC](https://github.com/chenmozhijin/LDDC)（Python）。本库保留全部魔数与位运算顺序，并用 Lyrimuse 原版 Go 代码跑出的已知答案逐字节核对。

测试样例大多搬自 Lyrimuse 的 Go 测试（`*_test.go`），期望值原样照抄，每条测试注释里写了出处。

## 与 Lyrimuse 的差异

第一版只搬核心，下面这些没有搬，行为可能与 Lyrimuse 不同：

- **繁简转换**：Lyrimuse 比对前先繁转简（`toSimplified`），本库没有，「周杰倫」配不上「周杰伦」。变音折叠用 NFD 去组合符号代替 Go 的逐字表。
- **打分**：没有跨源正文共识、末尾时间点互相印证、语种版本（粤语 / 国语）判决、同源加权、标题吻合撤销逐字加分、「同一次录音」的版本限定词豁免、歌名编号冲突、错语言歌词判废；行数直接按行数算，没有按每行词数折算，所以切得更碎的那份会多拿一点分；译文不区分语言。
- **歌手比对**：没有 CV 署名展开、「々」展开、手工别名表、仿冒号名单。
- **网易云**：没有 eapi 加密写法、备用主机、按端点分桶的退避节流、本地客户端曲库、「歌手对不上但时长 3% 内」的只给歌词兜底。
- **QQ**：没有 smartbox 补充搜索、按专辑找曲目、本机客户端缓存、假名标注、罗马音（模型里没有这个字段）。
- **LRCLIB**：没有 503 / 429 按 `Retry-After` 重试，没有解析 `lyricsfile`（里面的逐字与罗马音）。
- **查词这一层没有缓存**：每次调用都重新请求；缓存在插件那一层（`src/plugin/library.ts`，最近 500 首；查无只记 30 分钟，没问成不记；不带时间轴的、可能是另一个版本的留 7 天再查一次；读回来逐项检查）。QQ 的匿名会话例外：进程里记一份（`clearQqSession()` 可清），调用方给了 `store` 时另存一份跨进程用，用满 6 小时、或者被对面作废时换新的。
- 段落标记、署名行、QQ 歌词开头的「歌名 - 歌手」抬头行都原样留在 `lines` 里，要不要显示由界面决定（`src/plugin/timeline.ts` 的 `creditCount`）。

本库比 Lyrimuse 多做的几处（没有对应的 Go 代码）：歌名门认「 - 2011 Remaster」「 - Live」这种破折号后缀和纯符号歌名；版本词表补了加速 / 降速；歌手栏的「A feat. B」写法；歌词里的对话（「我说：…」）不当署名；同一个时间戳两行的双语 LRC 并成一句带译文的；译文按「一句只贴最近的一行」贴。

## 开发

```sh
npm install          # 只有 typescript 一个 devDependency，没有运行时依赖
npm test             # node --test，Node 直接跑 .ts（类型剥离）
npm run typecheck    # tsc --noEmit
npm run smoke        # 真实网络冒烟，不进 npm test
```

- 测试文件放在被测文件旁，`xxx.test.ts`；`types/node-test.d.ts` 是测试用的 `node:test` / `node:assert/strict` 最小声明（不装 `@types/node`）。
- 源码只能用 ES2023 + DOM 的类型；相对引用带 `.ts` 后缀；不用 `enum`、不用构造函数参数属性（Node 的类型剥离不支持）。

```
src/
  model.ts         统一模型
  http.ts          注入的 http 类型与请求小工具（限时、应答上限、逐项取值）
  index.ts         入口 searchLyrics：编排与拼装、译文贴行
  match.ts         打分与检索层挑选、署名行、「可能是另一个版本」
  names.ts         歌名、歌手、专辑的归一化与比对
  crypto/des3.ts   QQ qrc 的 3DES 解密与 zlib 解压
  parse/           lrc、yrc、qrc 三种格式的解析
  sources/         netease、qq、lrclib 三个源
  plugin/          插件这一层：命令（main）、缓存与偏移（library）、组件的样子（widget-view）、按进度找句子和键盘（timeline）
  ui/              三张页面：共用的状态（session）、滚动歌词（player-view）、底色（palette）、帧循环（loop）、各页的入口
ui/                页面的 html 和样式（颜色只从 Deskmate 的主题变量取，名字收在 common.css 开头）
scripts/smoke.ts   真实网络冒烟
```

## 许可

GPL-3.0-only，全文见 [LICENSE](LICENSE)。

## 作为 Deskmate 插件

仓库地址：https://github.com/HuLuca1998/deskmate-plugin-lyrics ，在 Deskmate 的「设置 → 插件 → 从地址安装」里填它。想固定在某一版就在 tag 一栏填版本号（比如 `v0.2.0`），不填就跟着 main，有新提交时在插件那一行点「检查更新」。

版本：
- **还没发版的改动**（审查后的一轮修补，版本号没动）：查词——歌名门认破折号后缀和纯符号歌名、译文贴行、对话体的歌、双语 LRC、畸形超长歌词不再卡住、三个源的数据逐项检查、QQ 会话跨进程留住；缓存——写不进不丢歌词、读回逐项检查、差一档的结果 7 天后重查；页面——不等查完歌词才出来、重新找时原来那份留着、没查成自己再试、几张页面互相跟上、颜色跟主题走并保证对比度、进度条和歌词行键盘走得到、「歌词可能不是这个版本」的提示、QQ 歌词开头的抬头和署名不再当歌词显示。
- **v0.7.2**：偏移按钮的提示改对；403、认证页、网易云把限流写在 body 里都算没问成；「重新找歌词」没查到时留着原来那份。
- **v0.7.1**：一个歌词源挂住不再拖垮整次查词（单请求 8 秒、单源 15 秒）；断网、超时、限流不再记成 30 分钟的「没找到」，页面分得清没查成和没找到。
- **v0.7.0**：迁移到 Deskmate 插件接口 3.0：没有常驻后台，组件靠清单触发器一次拿整首歌词、由 Deskmate 按进度往下走；页面先读缓存、没有才调命令查。
- **v0.6.0**：迁移到 Deskmate 插件接口 2.0，手动重新找歌词也由 Node 后台联网。
- **v0.3.1**：歌词菜单页右下角操作胶囊改为鼠标移出自动虚化淡隐，并左让位给 Deskmate 统一的右下角固定按钮（去掉重复桌面图标，双胶囊严丝合缝并排）。
- **v0.2.9**：组件精简为两款，配合 Deskmate 编辑态右下角弧形手柄拖拽自由缩放变身：「音乐与歌词」（带封面与播控，`2×1` 迷你胶囊至 `10×1` 宽胶囊、`4×2`～`8×2` 两行一体化卡、`5×3`～`8×3` 三行舞台）和「透明歌词」（无背景无控制纯透明悬浮歌词，`3×1`～`12×1`、`5×2`～`10×2`，长句可轻松拉宽至 8～12 格完整展示）。
- **v0.2.8**：修复桌面大窗口网格行被歌词列表撑高导致左侧封面/播控被推离视口及歌词不滚动的布局缺陷；桌面大窗口与菜单页均改为垂直正中（`50%`、`50vh`）定位当前实时歌词，前奏期自动对准第一句真歌词。
- **v0.2.7**：桌面大窗口改为独立设计的专属 UI 套件（`stage.html` + `stage.ts` + `stage.css`，`760×440`，不再复用菜单页），含右侧极细滚轨与悬浮玻璃胶囊套件（一键「回到当前实时歌词」、逐首偏移 `- 0.0s +`、刷新、译文显隐）；修复滚屏浏览后无法定位实时歌词的问题（浏览自动去虚化、点任意句跳转播放、3.5 秒独立定时器保底回中）；小卡片同步压缩至 `420×210` 液态玻璃圆角。
- **v0.2.6**：按灵动岛极限紧凑规范全面压缩组件尺寸并提供小/中/大适配：1 行高（`44px`）直接显示完整两行歌词；「两行歌词」压缩为 `3×1 / 4×1 / 5×1 / 4×2`、「透明歌词」全部 1 行高 `3×1 / 4×1 / 5×1 / 6×1`、「播放与歌词」压缩为 `4×1 / 5×1 / 4×2 / 5×2 / 5×3`。
- **v0.2.5**：组件重构为「两行歌词」（紧凑 `4×1 / 5×1 / 5×2 / 6×2`，专辑封面动态模糊背景）、新增「透明歌词」（无背景无边框纯悬浮逐字歌词，适合常驻灵动岛）与「播放与歌词」（`5×2 / 6×2 / 6×3 / 8×3`，封面 + 切歌控制 + 三行逐字歌词舞台一体化）。
- **v0.2.4**：桌面歌词支持小卡片（`440×244`，`card.html`）与大窗口（`820×500`，`stage.html`）双尺寸切换；小卡片新增底边全宽细进度条（WAAPI `scaleX`）与玻璃描边胶囊控件。
- **v0.2.3**：换封面时等淡出真的播完再换图。
- **v0.2.2**：播到头后不再空转；没封面时显示音符占位，不空一块；曲线默认值和 Deskmate 的 `--ease-out-soft` 一致；package.json 的版本号和清单同步。
- **v0.2.1**：没有逐字时不逐帧（只在下一句开始、下一整秒时醒一次），进度条用 Web Animations 线性推；浅色主题下菜单页出浅色版；卡片的提示改小字、圆角跟 Deskmate 的外框对齐；时长和曲线用 Deskmate 的统一动效档。
- **v0.2.0**：只在播放时逐帧画，每帧只改正在唱的字；只有后台查歌词和写缓存，页面等缓存；纯文本歌词能滚动；下一句提亮、换句淡入；要 Deskmate 插件接口 1.1。
- **v0.1.0**：第一版：菜单页、两行歌词组件、桌面歌词、五个设置项。

这个仓库本身就是 Deskmate 的外来插件（清单在 `deskmate-plugin.json`）：

- **装**：Deskmate 的设置 → 插件 → 从地址安装，填这个仓库的 git 地址或本机路径。要 Deskmate 读得到正在播放（`brew install media-control`）。
- **命令**（`src/plugin/main.ts`，组件的样子在 `src/plugin/widget-view.ts`）：组件露着时换歌就查歌词，按歌缓存在独立的 `ctx.cache` 中（单曲偏移存在 `ctx.data`）；一次把整首交给「音乐与歌词」和「透明歌词」两款组件，换句、逐字填色由 Deskmate 按进度画。整首超过 Deskmate 的 64 KB 上限时依次去掉唱过的逐字、去掉全部逐字、从上一句起往后截。
  **已知限制**：走到最后一步（截断）的很长的歌（400 句以上、或带长译文），组件唱过截到的最后一句就停在那儿，要等下一次触发（暂停、拖进度、换歌）才接上；菜单页和桌面歌词不受影响。「歌词可能不是这个版本」的提示组件上没有（组件的样子是 Deskmate 定的）。
- **菜单页**（`ui/index.html` + `src/ui/menu.ts`）：左边封面、歌名、进度和播放控制，右边滚动歌词、当前句逐字填色；右下的工具胶囊是回到正在唱的那句、重新找歌词、译文开关、这一首的偏移 − / +。
- **桌面歌词**（小卡片 `ui/card.html` + `src/ui/card.ts`，大窗口 `ui/stage.html` + `src/ui/stage.ts`）：支持双尺寸切换——小卡片为封面配色的卡、两行逐字歌词、悬停浮出的胶囊控件与底边细进度条；大窗口为左封面播放控制与右滚动逐字歌词。菜单页右下角或设置里可打开，悬停顶栏可一键切换尺寸。
- **颜色**：三张页面的颜色都从 Deskmate 的主题变量取，深浅主题、换主题都跟着走。底色是封面调出来的（深色主题压暗、浅色主题提亮，保证字的对比度 ≥ 4.5:1，算法和断言在 `src/ui/palette.ts` 和它的测试里）；没有封面时用主题自己的底。
- **键盘**：进度条是个滑块（左右键 5 秒、PageUp / PageDown 30 秒、Home 回开头）；歌词整列在 Tab 顺序里占一站，上下键选句、回车从那一句播放、Esc 回到正在唱的。
- **设置**：整体偏移、第二行显示译文还是下一句、三个歌词源的开关，都在清单里，由 Deskmate 生成设置项。
- **改了代码**：`npm run build` 编出 `dist/` 再提交。Deskmate 装插件时只拉仓库、不跑构建。
