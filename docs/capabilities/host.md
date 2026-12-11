# 类别 3 盘点：平台与宿主能力假设（#209）

> 本文件是 **#209「能力探测替代一切假设」** 的类别 3（平台 / 宿主）盘点结果，范围是全仓 `src/**`，扫描器为 `scripts/lib/hostCapabilityAudit.mjs`。
>
> **快照基准：`084eccda`**（`origin/main` tip，2026-12-02 22:17 +0800；此前 `acf6826`）· 采集时间：2026-12-02 22:50 (+0800)
>
> **扫描范围**：`src/**` 的 **307** 个源文件。
>
> 拆分：`.ts` **306** / `.tsx` **0** / `.html` **1** = **307**（按实时复算：`src/**` 去 vendored 后的 `.ts / .tsx / .html` 全量）。上一版写 282，差额 5 个源文件是 W6-A/B/C 合入后新增的（`services/net/probe.ts`、`services/chat/pure/autoTitleQueue.ts`、`components/settings/restoreEntry.ts`、`components/settings/RestoreSnapshots.tsx`、`components/settings/ArchivePassphraseField.tsx`）。
>
> **本盘点只审计、只出单、只做工具，不修任何代码。** 每条真实漏洞都另开独立 Issue（见「真实漏洞与拆单」），修复在各自单里做，不在 #209 的 PR 里改产品代码。
>
> 全表由扫描器现算生成，没有手写第二份口径；判定规则见下一节，改口径必须同时改 `scripts/lib/hostCapabilityAudit.mjs` 与 `tests/unit/host-capability-audit.test.mjs`。

## 判定口径

兼容性下限是 **Android 11 原厂 WebView：Chromium 83.0.4103.106**（`rspack target=chrome83`，`browserslist: chrome >= 83`）。所以「这个能力支持不支持」只有一个合法问法：

**这一行代码在 Chrome 83 上会不会挂？**

| 结论 | 含义 |
| --- | --- |
| `已有兜底` | 调用点自己探测过（`typeof` / `?.` / `try…catch` / `isPluginAvailable`），或者 `src/index.html` 的启动守卫已把它列进 `REQUIRED`（探不到就画兼容性提示页、不启动应用） |
| `无风险` | 裸调用，但该 API 的引入版本号 ≤ 83，内核必然有，不需要探测 |
| `真实漏洞` | 裸调用，而该 API 在 WebView 83 / 原生宿主上**可能不存在或语义不同** |
| `需动态验证` | API 在，但行为（回调是否触发、采样率是否被采纳、插件是否已注册）静态看不出来，只能上真机 |

「处置」列的四个取值与结论的映射（唯一一份，在扫描器的 `DISPOSITIONS` 里）：

- `已有兜底` ← `已有兜底` / `无风险`（平台或启动守卫本身就是兜底，不需要再写代码）
- `需探测` ← `真实漏洞`（默认当作不存在，必须显式探测或改写法）
- `需动态验证` ← `需动态验证`
- `拆单` ← 已拆出独立 Issue 的真实漏洞（括号里是单号）

探测识别窗口：命中行的**前 15 行到后 4 行**。`typeof X` 里的 `X` 与能力名互为前后缀即算同一目标（`typeof navigator` 能覆盖 `navigator.onLine`）；块注释里的文字不算调用点。

## 盘点表

**总计 91 条命中**（`已有兜底` 48 / `无风险` 32 / `真实漏洞` 5 / `需动态验证` 6）；风险分布：高 4、中 7、低 80。

| 文件:行 | 假设内容 | 类别 | 风险(高/中/低) | 处置(已有兜底/需探测/需动态验证/拆单) |
| --- | --- | --- | --- | --- |
| `src/features/updates/startupGate.ts:138` | AbortController 引入于 Chrome 66，83 必有（启动守卫也把它列进 REQUIRED）（启动守卫也把它列进 REQUIRED） | 3 | 低 | 已有兜底 |
| `src/index.html:120` | Intl.DisplayNames 引入于 Chrome 81，勉强在 83 之内，但语言数据（ICU）齐不齐要实测 | 3 | 中 | 需动态验证 |
| `src/index.html:227` | CSS.escape 引入于 Chrome 46，83 必有（启动守卫也把它列进 REQUIRED）（启动守卫也把它列进 REQUIRED） | 3 | 低 | 已有兜底 |
| `src/index.html:262` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/index.html:362` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/index.html:472` | navigator.clipboard 非安全上下文下整体为 undefined（局域网 http 打开就不是安全上下文） | 3 | 低 | 已有兜底 |
| `src/services/api/apiConfig.ts:86` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/api/apiConfig.ts:95` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/api/apiConfig.ts:97` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/api/apiConfig.ts:136` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/api/client.ts:249` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/api/client.ts:278` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/api/client.ts:923` | @capacitor/core 随包发布，函数一定在；它回答的是「跑在壳里吗」不是「插件在吗」 | 3 | 低 | 已有兜底 |
| `src/services/api/speech.ts:32` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/api/speech.ts:67` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/api/sse.ts:292` | ReadableStream.getReader 引入于 Chrome 43，83 必有；真正要防的是 body 为 null | 3 | 低 | 已有兜底 |
| `src/services/attachments.ts:236` | AbortController 引入于 Chrome 66，83 必有（启动守卫也把它列进 REQUIRED）（启动守卫也把它列进 REQUIRED） | 3 | 低 | 已有兜底 |
| `src/services/chat/appAssets.ts:14` | createImageBitmap 引入于 Chrome 50，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/appAssets.ts:16` | createImageBitmap 引入于 Chrome 50，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/appAssets.ts:22` | URL.createObjectURL 引入于 Chrome 8，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/appAssets.ts:35` | URL.revokeObjectURL 引入于 Chrome 8，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/appAssets.ts:38` | URL.revokeObjectURL 引入于 Chrome 8，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/appAssets.ts:60` | toBlob 的回调在部分 WebView 上会拿到 null 甚至不触发，静态判不出 | 3 | 中 | 需动态验证 |
| `src/services/chat/autoTitle.ts:294` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/autoTitle.ts:302` | AbortController 引入于 Chrome 66，83 必有（启动守卫也把它列进 REQUIRED）（启动守卫也把它列进 REQUIRED） | 3 | 低 | 已有兜底 |
| `src/services/chat/background.ts:21` | URL.createObjectURL 引入于 Chrome 8，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/background.ts:22` | URL.revokeObjectURL 引入于 Chrome 8，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/backup.ts:177` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/backup.ts:275` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/backup.ts:317` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/backup.ts:329` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/db.ts:413` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/chat/db.ts:417` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/chat/db.ts:438` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/drafts.ts:79` | URL.createObjectURL 引入于 Chrome 8，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/drafts.ts:128` | URL.revokeObjectURL 引入于 Chrome 8，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/history/importArchive.ts:45` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/history/importArchive.ts:146` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/orchestrators/streamOrchestrator.ts:591` | AbortController 引入于 Chrome 66，83 必有（启动守卫也把它列进 REQUIRED）（启动守卫也把它列进 REQUIRED） | 3 | 低 | 已有兜底 |
| `src/services/chat/orchestrators/streamOrchestrator.ts:626` | AbortController 引入于 Chrome 66，83 必有（启动守卫也把它列进 REQUIRED）（启动守卫也把它列进 REQUIRED） | 3 | 低 | 已有兜底 |
| `src/services/chat/protection/idbBackends.ts:84` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/protection/restoreIdb.ts:321` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/chat/protection/restoreIdb.ts:356` | 配额溢出只能靠捕获 QuotaExceededError 区分「满了」和「不可用」 | 3 | 低 | 已有兜底 |
| `src/services/chat/protection/snapshotKeyManager.ts:261` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/chat/store.ts:255` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/chat/store.ts:259` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/chat/store.ts:298` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/capabilityTruth.ts:73` | visualViewport 引入于 Chrome 61，83 必有；键盘弹出后的行为仍需真机确认 | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/capabilityTruth.ts:77` | navigator.clipboard 非安全上下文下整体为 undefined（局域网 http 打开就不是安全上下文） | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/capabilityTruth.ts:80` | Intl.DisplayNames 引入于 Chrome 81，勉强在 83 之内，但语言数据（ICU）齐不齐要实测 | 3 | 中 | 需动态验证 |
| `src/services/diagnostics/collector.ts:374` | @capacitor/core 随包发布，函数一定在；native-bridge 没注入时会退化成 "web" | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:411` | navigator.onLine 是「有没有网卡」不是「能不能连上」，只能当弱信号用 | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:412` | navigator.onLine 是「有没有网卡」不是「能不能连上」，只能当弱信号用 | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:504` | registerPlugin 一定返回代理对象，但原生侧没注册时调用只会 reject；插件在不在要探测 | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:564` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:570` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:937` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:937` |  | 3 | 中 | 需探测 |
| `src/services/diagnostics/collector.ts:997` | 依赖 fetch 是本尊：页面把 window.fetch 换成包装后，任何「原生 fetch」假设（bind、clone、body 流）都不再成立 | 3 | 高 | 需探测 |
| `src/services/diagnostics/collector.ts:999` | 依赖 fetch 是本尊：页面把 window.fetch 换成包装后，任何「原生 fetch」假设（bind、clone、body 流）都不再成立 | 3 | 高 | 需探测 |
| `src/services/diagnostics/collector.ts:1146` | 依赖 fetch 是本尊：页面把 window.fetch 换成包装后，任何「原生 fetch」假设（bind、clone、body 流）都不再成立 | 3 | 高 | 需探测 |
| `src/services/diagnostics/collector.ts:1479` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:1489` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/diagnostics/collector.ts:1509` | registerPlugin 一定返回代理对象，但原生侧没注册时调用只会 reject；插件在不在要探测 | 3 | 中 | 需动态验证 |
| `src/services/invite/device.ts:90` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/invite/device.ts:97` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/invite/device.ts:176` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/invite/device.ts:183` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/invite/fingerprint.ts:228` | @capacitor/core 随包发布，函数一定在；它回答的是「跑在壳里吗」不是「插件在吗」 | 3 | 低 | 已有兜底 |
| `src/services/invite/fingerprint.ts:228` | @capacitor/core 随包发布，函数一定在；native-bridge 没注入时会退化成 "web" | 3 | 低 | 已有兜底 |
| `src/services/invite/fingerprint.ts:232` | registerPlugin 一定返回代理对象，但原生侧没注册时调用只会 reject；插件在不在要探测 | 3 | 中 | 需动态验证 |
| `src/services/location.ts:44` | Intl.DisplayNames 引入于 Chrome 81，勉强在 83 之内，但语言数据（ICU）齐不齐要实测 | 3 | 低 | 已有兜底 |
| `src/services/location.ts:48` | Intl.DisplayNames 引入于 Chrome 81，勉强在 83 之内，但语言数据（ICU）齐不齐要实测 | 3 | 低 | 已有兜底 |
| `src/services/net/call.ts:29` | AbortController 引入于 Chrome 66，83 必有（启动守卫也把它列进 REQUIRED）（启动守卫也把它列进 REQUIRED） | 3 | 低 | 已有兜底 |
| `src/services/net/call.ts:75` | ReadableStream.getReader 引入于 Chrome 43，83 必有；真正要防的是 body 为 null | 3 | 低 | 已有兜底 |
| `src/services/net/call.ts:130` | ReadableStream.getReader 引入于 Chrome 43，83 必有；真正要防的是 body 为 null | 3 | 低 | 已有兜底 |
| `src/services/net/call.ts:209` | ReadableStream.getReader 引入于 Chrome 43，83 必有；真正要防的是 body 为 null | 3 | 低 | 已有兜底 |
| `src/services/net/contextSyncTransport.ts:135` | ReadableStream.getReader 引入于 Chrome 43，83 必有；真正要防的是 body 为 null | 3 | 低 | 已有兜底 |
| `src/services/net/probe.ts:259` | ReadableStream.getReader 引入于 Chrome 43，83 必有；真正要防的是 body 为 null | 3 | 低 | 已有兜底 |
| `src/services/ours/storage.ts:22` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/settings.ts:90` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/settings.ts:99` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/settings.ts:101` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/services/speech/readAloud.ts:91` | AbortController 引入于 Chrome 66，83 必有（启动守卫也把它列进 REQUIRED）（启动守卫也把它列进 REQUIRED） | 3 | 低 | 已有兜底 |
| `src/services/speech/readAloud.ts:92` | AudioContext 的 sampleRate 选项与自动播放策略在不同宿主机型上表现不一致 | 3 | 中 | 需动态验证 |
| `src/services/speech/readAloud.ts:106` | ReadableStream.getReader 引入于 Chrome 43，83 必有；真正要防的是 body 为 null | 3 | 低 | 已有兜底 |
| `src/services/updateManifest.ts:258` | Body.text/arrayBuffer 引入于 Chrome 76，83 必有 | 3 | 低 | 已有兜底 |
| `src/services/updateManifest.ts:344` | localStorage 在无痕 / 配额满 / 分区存储受限时抛错，写入必须自带 try…catch | 3 | 低 | 已有兜底 |
| `src/utils/capabilities.ts:218` | isPluginAvailable 是判断「原生侧到底注册没注册这个插件」的唯一手段 | 3 | 低 | 已有兜底 |
| `src/utils/capabilities.ts:223` | isPluginAvailable 是判断「原生侧到底注册没注册这个插件」的唯一手段 | 3 | 低 | 已有兜底 |
| `src/utils/capabilities.ts:256` | 依赖 fetch 是本尊：页面把 window.fetch 换成包装后，任何「原生 fetch」假设（bind、clone、body 流）都不再成立 | 3 | 高 | 需探测 |

## 高危结论：依赖 fetch 是本尊

本类别唯一一条「引信已装好、还没扣扳机」的高危假设。

**页面上换掉 `window.fetch` 的代码在 `src/services/diagnostics/collector.ts`：**

- `:857` `let inNativeHttp = 0` —— 注释写的是「CapacitorHttp 内部会走 fetch：用它做重入标记」，即采集层自己知道 fetch 可能不是原生的；
- `:928-944` `readBytesOf()` —— 体积读取三档：`Content-Length` 声明值 → 流式响应（`text/event-stream`）主动放弃、报 `BYTES_UNMEASURABLE` → 其余才 `response.clone().text()` 实测（见 #211，已修；`:903` 的 `Number('') === 0` 不再把「没有这个头」当成 0 字节）；
- `:1046` `if (typeof window.fetch !== 'function') return` / `:1060` `const original = window.fetch.bind(window)` —— 把当时那个函数当作「原生 fetch」；
- `:1093` `const responseBytes = await readBytesOf(response)` —— 在把 `response` 交还调用方**之前** await（正因为这一行，`readBytesOf` 里任何会等到流关闭的读法都会卡住 SSE，见 #211）；
- `:1146` `window.fetch = patched` —— 页面级替换；
- `:1208` `installCapacitorHttpHook()` —— 另外再包一层 `Capacitor.nativePromise` 通道；
- `:1437` `installHooks()` 由 `src/main.tsx:77` 的 `initDiagnostics()` 在启动时调用，只有显式传 `installHooks: false` 才不装 → 生产包里这层包装**一直是活的**。

**Capacitor 侧会在什么条件下再换一次：** Capacitor Android 运行时的 `native-bridge`（**不是本仓文件**，在 @capacitor/android 里）先存 `win.CapacitorWebFetch = window.fetch`，再 `window.fetch = async (…) => …`，整段由 `doPatchHttp` 控制；Android 上 `doPatchHttp` 要求 `CapacitorHttp.isEnabled()`，而它读的是 `plugins.CapacitorHttp.enabled`（默认 `false`）。**本仓 `capacitor.config.ts` 没有这个条目，所以今天 fetch 还是原生的。** 风险不在「现在就挂」，而在于：

1. 只要有人为了让 `/buy` 之类的请求绕开 CORS 而打开 `plugins.CapacitorHttp.enabled`，`original` 就变成 `CapacitorWebFetch`，采集层记录的 `net_request` / `net_response` 语义立刻变味，而代码里没有任何一处探测这件事（见 #210）；
2. `inNativeHttp` 重入标记**挡不住**这条路径：原生替换走 `cap.nativePromise`，不经过 JS 侧 `CapacitorHttp` 代理对象，计数器不会加 → 同一条请求双份记录或标错通道；
3. 把 `response.body` 当流用的地方拿到的不再是真流：`src/services/api/client.ts:664-669`、`src/services/api/speech.ts:66-69`、`src/services/api/sse.ts:218`、`src/services/speech/readAloud.ts:106`、`packages/infrastructure/src/archive/zipWriter.ts:147` → SSE 退化成一次性到达；
4. 任何「fetch 恒等 / bind 之后仍是原生」的假设失效，例如 `src/services/updateManifest.ts` 里 `request: typeof fetch = fetch` 这个默认参数。

## 真实漏洞与拆单

本轮复算命中 **5 处 `真实漏洞`**，全部属于同一个家族（「fetch 是本尊」），拆了两单：

| 结论 | 位置 | 风险 | Issue |
| --- | --- | --- | --- |
| 页面级替换 `window.fetch`，并默认它是原生的 | `src/services/diagnostics/collector.ts:1146`（同族 `:997`、`:999` 的桥接常量、`src/utils/capabilities.ts:256` 的通道识别正则） | 高 | #210 |
| `readBytesOf()` 的 `response.clone().text()` 兜底：`bytes` 恒为 0，且兜底分支会阻塞流式响应 | `src/services/diagnostics/collector.ts:937`（配合 `:1093`） | 中 | #211（已修） |

两条都按类别 3 的规矩拆成独立 Issue 修复；#209 的 PR 只带扫描器、本文件与单测。

> **为什么 `#211` 修完了扫描器还记 4 处「真实漏洞」**：静态规则只判「这个调用点自己有没有探测」，不判「行为有没有被修好」。
> `#211` 改的是「流式响应不再读副本」，`readBytesOf` 里那行裸 `response.clone()` 仍在，规则照记；`window.fetch = patched` 同理。
> **规则不删**：删了就等于宣布「以后谁再写一遍也不会被抓」，这正是这份文档要防的事。

## 需动态验证（静态判不出来，必须上真机）

- `Intl.DisplayNames`（2 处：`src/index.html:120`、`src/services/diagnostics/capabilityTruth.ts:80`）：Chrome 81 才有，落在 83 之内，但语言数据（ICU）齐不齐要看具体机型；`src/index.html` 启动守卫已把它列进 `REQUIRED`，探不到会画提示页。
  **口径留痕**：`src/index.html:120` 那一行是**注释**（注释里写着「不检查 Intl.DisplayNames」），扫描器只做字面量匹配，注释行也算命中——为保住「0 命中就是真的 0 命中」，这条不一致不改规则，在这里写明。
- `Capacitor.registerPlugin`（2 处：`src/services/diagnostics/collector.ts:1509`、`src/services/invite/fingerprint.ts:232`）：`registerPlugin` 永远返回代理对象，插件没注册时只会在调用时 reject。**全仓 `isPluginAvailable` 只有 2 处命中**（`src/utils/capabilities.ts:218` / `:223`，同一个统一探测口），除它以外没有任何一处正面探测「原生侧到底注册没注册」。已人工核对：`android/app/src/main/java/com/example/deepseekchat/MainActivity.java:49-52` 注册了 4 个插件，Java 侧 `@PluginMethod` 名字与 JS 调用一一对应，**没有名字对不上的情况**；所有调用点也都有 `try…catch` 降级。但「插件注册失败 / 被裁剪 / 旧版本 APK 没有这个插件」这条路径仍无正面探测。本轮 #243 新增的 `DeviceFingerprint`（`invite/fingerprint.ts` 的 `registerPlugin`）也计入这几处；`CheckoutBrowser`（原 `ours/transport.ts:37`，`/buy` 收银台的原生桥）已随 #331 的旧支付链路停用一起删除，那条 `需动态验证` 命中不再存在。
- `canvas.toBlob`（1 处：`src/services/chat/appAssets.ts:60`）：回调可能拿到 `null`，个别 WebView 上不触发。
- `new AudioContext({ sampleRate })`（1 处：`src/services/speech/readAloud.ts:92`）：采样率选项与自动播放策略在真机上表现不一致。
- `visualViewport`：API 在（Chrome 61），键盘弹出后的 `resize` / `scroll` 时序与去抖仍需真机确认（这一条是人工补记，扫描器的结论本来就在 `已有兜底` 里）。

**未测边界（不许当成已通过）**：以上 6 条**一条都没有**在真机或模拟器上跑过。本次盘点是静态扫描 + 代码阅读，结论只覆盖「代码里有没有探测」这一层。

## 0 命中清单：未使用 → 无假设

以下能力在全仓 `src/**` 里 **0 命中**，当前不存在相关假设（是「没用」，不是「支持」）：

| 能力 | 为什么 0 命中 / 备注 |
| --- | --- |
| `navigator.share` / `canShare`（Web Share） | 未使用，分享走系统剪贴板 |
| `Notification` | 未使用（推送走原生插件） |
| `AbortSignal.timeout` / `AbortSignal.any` | 未使用，超时自己 `setTimeout` + `abort()` |
| `TransformStream` | 未使用 |
| `CompressionStream` | 未使用 |
| `requestIdleCallback` | 未使用 |
| `IntersectionObserver` / `MutationObserver` | 未使用，可见性靠 `ResizeObserver` + 滚动事件 |
| `XMLHttpRequest` / `sendBeacon` | 未使用，全部走 `fetch` |
| `Service Worker` | 未使用 |

**本轮复算推翻了上一版的一条结论**：上一版把 `Capacitor.isPluginAvailable` 记进这张 0 命中清单，写「插件存在性没有任何正面探测」。复算现在有 **2 处命中**（`src/utils/capabilities.ts:218` 的 `typeof capacitor.isPluginAvailable !== 'function'` 记为 `无风险`、`:223` 的调用点记为 `已有兜底`）——`#212` 统一探测口时补上的。所以它从 0 命中清单里挪走了，见「各能力命中数」表。

`QuotaExceededError` 本轮从这张清单里挪走了：复算在 `src/services/chat/protection/restoreIdb.ts` 的 `SnapshotQuotaError` 里有 **1 处**命中（`this.name = 'QuotaExceededError'` 那一行），但那是它自己的名字字面量，不是 DOMException 那个 API（扫描器按字面量匹配，记 `无风险`）。所以坏消息还在：`localStorage` 的写入**绝大多数**都自带 `try…catch`，但**没有一处**区分「配额满了」和「存储不可用」，配额满时用户看到的现象与隐私模式一致；而且按补全后的规则看，还有两处写入本地根本没有 `try…catch` —— `src/services/chat/db.ts:594`（迁移快照的 `migrationTextStore().write` 直接 `globalThis.localStorage.setItem`）与 `src/services/chat/protection/snapshotKeyManager.ts:261`（取到宿主对象后交给端口），失败会把异常抛给调用方，判定器按「调用点自己没有探测」记 `无风险`。这条不修，只记录：配额溢出与隐私模式的区分要等一个统一的存储端口。

## 各能力命中数

| 能力 | 命中 | 已有兜底 | 无风险 | 真实漏洞 | 需动态验证 |
| --- | --- | --- | --- | --- | --- |
| `localStorage` | 25 | 18 | 7 | 0 | 0 |
| `Body.text/arrayBuffer` | 16 | 5 | 11 | 0 | 0 |
| `AbortController` | 7 | 7 | 0 | 0 | 0 |
| `ReadableStream.getReader` | 7 | 3 | 4 | 0 | 0 |
| `Intl.DisplayNames` | 4 | 2 | 0 | 0 | 2 |
| `URL.revokeObjectURL` | 4 | 2 | 2 | 0 | 0 |
| `fetch 页面级拦截` | 4 | 0 | 0 | 4 | 0 |
| `Capacitor.registerPlugin` | 3 | 1 | 0 | 0 | 2 |
| `URL.createObjectURL` | 3 | 1 | 2 | 0 | 0 |
| `Capacitor.getPlatform` | 2 | 1 | 1 | 0 | 0 |
| `Capacitor.isNativePlatform` | 2 | 0 | 2 | 0 | 0 |
| `Capacitor.isPluginAvailable` | 2 | 1 | 1 | 0 | 0 |
| `createImageBitmap` | 2 | 2 | 0 | 0 | 0 |
| `navigator.clipboard` | 2 | 1 | 1 | 0 | 0 |
| `navigator.onLine` | 2 | 2 | 0 | 0 | 0 |
| `AudioContext` | 1 | 0 | 0 | 0 | 1 |
| `CSS.escape` | 1 | 1 | 0 | 0 | 0 |
| `QuotaExceededError` | 1 | 0 | 1 | 0 | 0 |
| `canvas.toBlob` | 1 | 0 | 0 | 0 | 1 |
| `fetch 响应体 clone` | 1 | 0 | 0 | 1 | 0 |
| `visualViewport` | 1 | 1 | 0 | 0 | 0 |

**总计 91 条命中**（`已有兜底` 48 / `无风险` 32 / `真实漏洞` 5 / `需动态验证` 6）；风险分布：高 4、中 7、低 80。

## 未覆盖的边界

1. **Android 原生侧只读核对，没进扫描器**：`android/app/src/main/java/**` 是 Java，扫描器只读 `.ts/.tsx/.html`。插件注册与方法名已人工核对（见「需动态验证」），未做任何修改。
2. **`src/polyfills/legacy.ts` 的 11 个 polyfill 不在本表**：那是类别 1（JS 语言能力），有独立门禁 `pnpm run check:legacy`。
3. **CSS 能力（flex gap 等）不在本表**：类别 2，有独立门禁 `pnpm run check:gap`。
4. **安全上下文没实测**：`navigator.clipboard` 只在 `http://localhost` / https 下存在，局域网 http 打开时整段为 `undefined`；代码里有 `?.` + `execCommand` 兜底，但 `execCommand` 这条路径没在真机上验过。
5. **存储配额没实测**：见上一节 `QuotaExceededError`。
7. **注释行也算命中**：`src/index.html:120` 是注释里的 `Intl.DisplayNames` 字样，扫描器按字面量匹配，注释行照记（见「需动态验证」）。
6. **没有跑任何设备 / 模拟器**：所有「必然存在」结论都是按 Chromium 版本号推的（`chrome ≤ 83`），不是实测。

## 复核记录

- 复核（2026-11-27，本单 P2-3 分支 `refactor/p2-3`）：新增 2 个 `.ts` 源文件（`src/services/contracts/api.ts`、`src/services/contracts/chat.ts`，纯类型与常量），扫描范围 217 → **219** 个源文件。两个新文件**不碰任何宿主能力**（无 storage / clipboard / fetch / Capacitor），命中总数与各能力计数、风险分布均未变。
- 复核（2026-11-20 11:40，本单 #451 分支 `feat/key-identity-451`）：新增 1 个 `.ts` 源文件（`src/services/invite/keyIdentity.ts`，Key 身份时间记录），扫描范围 211 → **212** 个源文件。新文件**不碰任何宿主能力**（纯计算，localStorage 读写仍只发生在 `src/services/api/apiConfig.ts` 的既有 `read` / `write` 两个函数里，没有新增调用点），命中总数与各能力计数、风险分布均未变。
- 复核（2026-11-19 18:32，基准 `452debb`，本单 #303 分支 HEAD `204bd6e`）：新增 1 个 `.ts` 源文件（`src/services/api/keyRejection.ts`），扫描范围 202 → **203** 个源文件（`.ts` 147 → **148**）。新文件不碰 storage / clipboard / fetch / Capacitor（只做 Key 指纹与 401 状态，网络请求仍在 `src/services/api/client.ts`），**命中总数仍是 119 条**，各能力计数与风险分布（高 4 / 中 10 / 低 105）未变；`src/services/api/client.ts` 的 4 处 `文件:行` 按本次实时复算重锚（`:155` / `:260` / `:646` / `:666`）。
- 复核（2026-11-19 18:35，基准 `68c4d9d`，本单 #305）：新增 1 个 `.ts` 源文件（`src/services/diagnostics/logView.ts`），扫描范围 199 → **200** 个源文件。新文件没有任何宿主能力调用（不碰 storage / clipboard / fetch / Capacitor，复制走既有的 `copyText` 工具），**命中总数仍是 119 条**，各能力计数与风险分布未变；`FeedbackDialog.tsx` 因新增日志预览区整体下移，`Capacitor.isNativePlatform` 的行号从 `:202` 修正为 `:241`。
- 复核（2026-11-19 18:50，基准 `7a65f55`，本单 #324 分支 HEAD）：新增 1 个 `.ts` 源文件（`src/services/chat/replyErrorReport.ts`），扫描范围 203 → **204** 个源文件。新文件没有任何宿主能力调用（不碰 storage / clipboard / fetch / Capacitor；复制仍走既有的 `copyText` 工具，脱敏仍走既有的 `scrubReportText`），**命中总数仍是 119 条**，各能力计数与风险分布未变。
- 复核（2026-11-19 19:20，基准 `1577841`，本单 #310 分支）：新增 2 个 `.ts` 源文件（`src/services/updateFailure.ts` / `src/services/updateReport.ts`），扫描范围 204 → **206** 个源文件。两个文件都不碰 storage / clipboard / fetch / Capacitor（复制仍走既有的 `src/utils/clipboard.ts`，诊断文本只做字符串拼接），**命中总数仍是 119 条**，各能力计数与风险分布（高 4 / 中 10 / 低 105）未变。
- 复核（2026-11-19 19:50，基准 `0c89bf5`，本单 #331 分支 `chore/331-retire-buy`）：旧支付链路（`/buy` 收银台、`/api/buy` 建单、`/api/order` 查单、订单存档）整条删除，`transport.ts` 里的 `CheckoutBrowser` 插件（`registerPlugin`，原 `:37`，`需动态验证`）随之消失，因此命中总数 119 → **118**、`需动态验证` 9 → **8**、风险分布「中」10 → **9**；扫描范围 205 → **204** 个源文件（`.ts` 仍是 149：删 `orderStore.ts` / `returnParams.ts`、加 `storage.ts`）。`transport.ts` 其余 3 处命中按实时复算重锚：`Capacitor.isNativePlatform` `:39` → **`:20`**、`AbortController` `:57`、`Body.text/arrayBuffer` `:140` → **`:69`**。
- 复核（2026-11-19 20:05，基准 `42a3a68`，本单 #339 分支 `fix/deepseek-model-residue-339`）：新增 1 个 `.ts` 源文件（`src/services/api/configMigration.ts`，扫描范围 204 → **205** 个源文件）。迁移模块**不直接碰 localStorage**：版本号的读写走 `apiConfig.ts` 新增的 `readConfigValue` / `writeConfigValue`（配置层仍是宿主能力的唯一入口），所以 **命中总数仍是 118 条**，各能力计数与风险分布（高 4 / 中 9 / 低 105）未变。`apiConfig.ts` 顶部注释多了一行，3 处 `localStorage` 命中按实时复算重锚：`:57` → **`:58`**、`:66` → **`:67`**、`:68` → **`:69`**；`src/main.tsx` 的 `initDiagnostics()` 因为前面插入了一行 `migrateConfigOnce()` 从 `:66` 移到 **`:68`**。
- 复核（2026-11-20 01:00，基准 `519a721`，本单 #421 分支 `feat/email-adapt`）：新增 2 个 `.ts` 源文件（`src/services/invite/email.ts`、`src/services/invite/emailCooldown.ts` 发码倒计时纯函数），扫描范围 208 → **210** 个源文件。新文件不碰 storage / clipboard / fetch / Capacitor（设备码存储走注入的 `storage` 接口，网络走注入的传输层），**命中总数仍是 118 条**，各能力计数与风险分布未变；`OursServicesDialog.tsx` 新增的邮箱区复用既有 `Button` / 输入框写法，未新增宿主能力调用。
- 复核（2026-11-20 08:30，基准 `dfe6db0`，本单 #434 / #374 分支 `fix/error-readability-434-374`）：新增 1 个 `.ts` 源文件（`src/services/api/keyFailure.ts`：Key 失效的细分与尾号，不碰 storage / clipboard / fetch / Capacitor），扫描范围 210 → **211** 个源文件（`.ts` 152 → **153**）。命中总数 121 → **122**：`src/services/api/client.ts` 的 `htmlResponseDetail()` 新增一处 `response.text()`（读上游 HTML 报错页的正文前 200 字，给 #434 的折叠区），所以 `Body.text/arrayBuffer` 15 → **16**（`已有兜底` 9 → **10**），风险分布 低 108 → **109**（高 4 / 中 9 未变）。`src/services/api/client.ts` 的 4 处 `文件:行` 与 `src/services/chat/store.ts` 的 1 处按本次实时复算重锚：`:155` → **`:168`**、`:260` → **`:289`**、`:646` → **`:688`**、`:666` → **`:708`**、store.ts `:1281` → **`:1315`**。
- 复核（2026-11-20 12:20，基准 `e5ee313`，本单 #386 分支 `feat/scroll-to-bottom-386`）：新增 1 个 `.tsx`（`src/components/session/ScrollToBottomButton.tsx`）与 1 个 `.ts`（同名 `.module.css.d.ts` 类型声明），扫描范围 212 → **214** 个源文件。新文件不碰 storage / clipboard / fetch / Capacitor，也不直接调 `matchMedia`（reduced-motion 判定走既有的 `src/utils/usePresence.ts` 的 `prefersReducedMotion()`），**命中总数仍是 122 条**，各能力计数与风险分布（高 4 / 中 9 / 低 109）未变；`src/components/messages/MessageList.tsx` 因新增 import 与一段按钮状态逻辑整体下移，`ResizeObserver` 两处从 `:110` / `:125` → **`:195` / `:212`**、`CSS.escape` 从 `:195` → **`:282`**。

- 复核（2026-11-27，P2-5 分支 `refactor/p2-5`）：新增 2 个 `.ts` 源文件（`src/services/chat/pureSessions.ts`、`src/services/chat/sessionRepository.ts`），扫描范围 217 → **219** 个源文件。两文件不触碰任何宿主能力，**命中总数仍是 123**，结论分布（已有兜底 71 / 无风险 38 / 真实漏洞 5 / 需动态验证 9）与风险分布（高 4 / 中 10 / 低 109）未变。
- 复核（2026-11-27，C6-fix，P2 统一复审 §8-5）：扫描范围 219 → **242** 个源文件。命中总数 123 → **124**（`无风险` 38 → **39**，风险分布低 109 → **110**；`已有兜底` 71、`真实漏洞` 5、`需动态验证` 9 不变），差额是 `Body.text/arrayBuffer` 16 → **17**（新增 `src/services/chat/protection/idbBackends.ts:64` 的 `blob.arrayBuffer()`，无风险）。注意：本表 §明细里的部分 `文件:行` 已落后于代码（P2 抽离后行号位移，测试只钉统计数字不钉 host 明细行号），不在本次范围，需要时另开单按实跑命中清单重生成。

- 复核（2026-11-27，P3 合入后 `integration/p3` @ `e8613657`）：按 `tests/unit/capabilities-docs-sync.test.mjs` 的口径重算（`src/**` 去 vendored，`.ts / .tsx / .html` 全量 268 个文件）：扫描范围 242 → **268**，命中总数 124 → **130**（`无风险` 39 → **43**，风险分布低 110 → **116**；`已有兜底` 73、`真实漏洞` 5、`需动态验证` 9、风险高 4 / 中 10 不变）。两处差额：`Body.text/arrayBuffer` 17 → **18**（新增 `src/services/chat/protection/restoreIdb.ts` 的 `readStagedFile` 里 `row.blob.arrayBuffer()`，无风险）、`QuotaExceededError` 0 → **1**（`restoreIdb.ts` 的 `SnapshotQuotaError` 里 `this.name = 'QuotaExceededError'` 字面量，无风险，已从「0 命中清单」移出并记进「各能力命中数」表）。注意：§明细「盘点表」里的部分 `文件:行` 仍落后于代码（测试只钉统计数字与各能力计数，不钉明细行号），本次不动，需要时另开单按实跑命中清单重生成。
- 复核（2026-11-27，WP W5-7 `docs/capabilities/*` 终态重算，基线 `integration/p3` @ `0f6ff34`）：Wave 4 / Wave 5 十四个分支全部合入后重算。扫描范围 268 → **282**（`.ts` 211 → **225**，`.tsx` 56 / `.html` 1 未变）；命中总数 130 → **135**（`已有兜底` 73 → **72** / `无风险` 43 → **49** / `真实漏洞` **5** 不变 / `需动态验证` **9** 不变；风险分布 低 116 → **121**，高 4 / 中 10 不变）。差额集中在三处：`Body.text/arrayBuffer` 18 → **22**（`src/services/chat/backup.ts:268/:310/:322`、`packages/infrastructure/src/archive/zipReader.ts:71/:89`（`9d2b3501` 归档切片下沉后重锚；下沉前在 `src/services/chat/history/zipReader.ts`，原行号 `:52/:70`）这些 `arrayBuffer()` / `blob.text()` 调用点）、`localStorage` 16 → **18**、`AbortController` 15 → **14**。**本次把 §盘点表的 135 行 `文件:行` 全部按实跑命中清单重生成**（上一版长期落后于代码，见上一条复核写明的「本次不动」），并同步重锚 §高危结论、§真实漏洞与拆单、§需动态验证 里引用的行号：`inNativeHttp` `:835` → **`:857`**、`readBytesOf()` `:887-945` → **`:928-944`**、`Number('') === 0` 注释 `:846` → **`:903`**、`typeof window.fetch !== 'function'` `:1037` → **`:1046`**、`window.fetch.bind(window)` `:1038` → **`:1060`**、`bytes: await readBytesOf(response)` `:1078` → **`:1093`**、`window.fetch = patched` `:1108` → **`:1146`**、`installCapacitorHttpHook()` `:1171-1241` → **`:1208`**、`installHooks()` `:1385-1399` → **`:1437`**、`src/main.tsx:68` → **`:75`**、`collector.ts:1459` → **`:1509`**、`appUpdate.ts:34` → **`:40`**、`src/index.html:120`（「为什么不检查 `Intl.DisplayNames`」那段注释，原记 `:17`）。
- 复核（2026-11-27，W6-DOC 按 `d35285cc` 终态重算，基线 `integration/p3` @ `d35285cc`）：W6-A/B/C 合入后新增 5 个源文件（3 个 `.ts` + 2 个 `.tsx`），扫描范围 282 → **287**（`.ts` 225 → **228**，`.tsx` 56 → **58**，`.html` 1 未变）。命中总数仍是 **135**，但分布动了：`已有兜底` 72 → **70**、`无风险` 49 → **51**（风险分布 高 4 / 中 10 / 低 121 未变）。三处变化：① 新增 `src/services/net/probe.ts:227` 的 `stream.getReader()`（`无风险`）—— W6-c 把探测搬进 NetProbe 端口后，新文件里唯一的一条命中；② `src/services/api/client.ts` 少了 2 处（`:800` 的 `AbortController`、`:831` 的 `response.text()`，随 W6-c 改接口消失），`:225` / `:254` 下移到 **`:226` / `:255`**；③ `src/services/chat/backup.ts` 的 `Body.text/arrayBuffer` 从 3 处变 **4 处**（`:197/:239/:251` → **`:153/:250/:292/:304`**，W6-B 重写了快照恢复那一段），其中后三处没有 `try…catch` 探测 → 记 `无风险`，于是这条能力从 10 / 12 变 **9 / 13**。连带：`AbortController` 14 处 → **13 处**（13 / 0 / 0 / 0）、`ReadableStream.getReader` 6 处 → **7 处**（3 / 4 / 0 / 0）。**本次把 §盘点表 135 行 `文件:行` 全部按实跑命中清单重生成**（上一版有 11 处行号落后：`SettingsDialog.tsx:1076` → **`:1123`**、`client.ts:225/:254/:800/:811/:831` → **`:226/:255/:804`（另两处不再命中）**、`backup.ts` 3 处、`idbBackends.ts:64` → **`:79`**、`restoreIdb.ts` 的 `arrayBuffer()` 与 `SnapshotQuotaError`（原记 `:138` / `:173`，当时重锚为 `:210` / `:245`）），并同步了 0 命中清单里的 `SnapshotQuotaError`（原记 `:173`，当时重锚为 `:245`） 与高危结论里的 `src/main.tsx:75` → **`:77`**。判定口径与「#211 已修」「规则不删」这两处人工判定一个字未动。
- 复核（2026-11-27，W9-07「能力台账自动复算器」+ localStorage 规则补全，基线 `integration/p3` @ `8c7bbf52`）：本轮起扫描范围行、「总计 … 条命中」行（两处）、§盘点表（整表重生成）与「各能力命中数」表全部由 `scripts/sync-capabilities-docs.mjs` 从 `scripts/lib/hostCapabilityAudit.mjs` 的实跑结果重写，`--check` 只比对、不一致 exit 1。扫描范围 287 → **466** 个源文件（`.ts` 228 → **407**、`.tsx` **58**、`.html` **1**，与 api/css 两篇同源）。命中总数 135 → **141**（`已有兜底` **76** / `无风险` **52** / `真实漏洞` **5** / `需动态验证` **8**；风险分布 高 **4** / 中 **9** / 低 **128**），差额分两块：① 扫描范围扩大本身带来 1 条（`src/services/net/probe.ts` 一类的 W6 之后新增文件）；② **`localStorage` 规则补全带来 5 条** —— 原规则只认 `localStorage.getItem/setItem/removeItem/clear` 这种方法调用，漏掉了两种同样在假定宿主存储的形态：可用性探测 `typeof localStorage === 'undefined' ? … : localStorage`（`src/services/api/apiConfig.ts:135`、`src/services/ours/storage.ts:22`、`src/services/updateManifest.ts:343`，都在 `try…catch` 里 → `已有兜底`）与「把宿主对象整体取出来交给端口」（`src/infrastructure/platform/deviceIdentityPortWeb.ts:46` 取到后先探 `getItem`/`setItem` 是否可调、`src/services/chat/protection/snapshotKeyManager.ts:261` 交给快照密钥介质 → 判 `无风险`）。`localStorage` 因此 18 → **23** 处，这也是 `无风险` 49 → 52 与「中」10 → **9** 的来源之一（`src/components/settings/AppUpdateField.tsx:88-89` 的注释记录了 `registerPlugin('Browser')` 随旧支付链路删除、句柄已收敛到 `runtimeInfoPort`（原记行号 `:103`），`需动态验证` 9 → 8、该能力 5 处 → 4 处）。规则改动写在 `scripts/lib/hostCapabilityAudit.mjs` 的 `localStorage` 条目里（含为什么算「碰了宿主存储」的注释），判定链、风险口径、`DISPOSITIONS` 一个字没动，`tests/unit/host-capability-audit.test.mjs` 17 例全绿。§需动态验证 的四条清单按实跑重算（`Intl.DisplayNames` 2 处、`registerPlugin` 4 处、`canvas.toBlob` 1 处、`AudioContext` 1 处），「以上 9 条」→ **「以上 8 条」**。本轮**没有**上真机，结论仍只覆盖「代码里有没有探测」这一层。
