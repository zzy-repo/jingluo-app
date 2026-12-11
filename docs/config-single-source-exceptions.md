# `check-config-single-source` 的例外清单（每条都写清「为什么这里必须是字面量」）

门禁脚本：`scripts/check-config-single-source.mjs`（`pnpm check:config-single-source`）。
它守三件事的唯一真源：包名 → `config/appIdentity.json`，服务地址 → `config/endpoints.json`，
版本号 → 根 `package.json`。

**例外不等于豁免红线。** 加一条例外前置条件只有两个，必须同时成立：

1. 这处字面量**不是真源的副本**（它表达的是另一类事实，或是生成物）；
2. 把它改成引用**会让真源更假**（伪造真源），或根本没有可引用的上游。

所谓「有理由的例外」，指的就是这两条都能回答。回答不了就老老实实改代码，不要往表里加。

---

## 1. `apps/mobile/android/**` —— expo prebuild 生成物（PATH_EXEMPTIONS）

命中：`app/build.gradle` 的 `namespace` / `applicationId`（CFG-PKG ×2）、`versionName`（CFG-VERSION ×1）、
`app/src/main/AndroidManifest.xml` 的 FileProvider `authorities`（CFG-PKG ×1）。

为什么例外：

- **整目录不入库**：`.gitignore` 第 71 行是 `apps/mobile/android/`，`git ls-files apps/mobile/android` 返回 0 条。
  它每次都是由 `apps/mobile/package.json` 的 `prebuild: expo prebuild` 重新长出来的。
- 真源已经收口在上游：`app.config.ts` 读 `config/appIdentity.json`（包名）与根 `package.json`
  （`version` / `androidVersionCode`）；FileProvider 的 authority 由
  `apps/mobile/plugins/withAndroidNativeModules.ts` 从 `cfg.android.package` 拼成 `${applicationId}.fileprovider`。
- 手改生成物有两个后果，都很坏：改不进库（下一个人 clone 出来还是旧的）；下次 prebuild 直接覆盖，
  于是「我改绿了」变成一次性的假绿。

> 判定：这是**生成物**，不是第二份真源。门禁要拦的是「人在源码里又抄了一份」，不是「构建工具写了输出目录」。

## 2. `apps/mobile/babel.config.js`、`apps/mobile/metro.config.js` —— 上游公开 API origin（THIRD_PARTY_HOST_FILES）

命中：`__API_ORIGIN__` 的默认值 `https://api.deepseek.com`（Babel 注入 / Metro 兜底 globals 各一处）。

为什么例外：

- **它不是本应用的服务地址**。`config/endpoints.json` 表达的是「一台机器三个端口 + 分发地址」的服务发现
  （`chatBaseUrl` / `consume.baseUrl` / `download.*`）。`api.deepseek.com` 是**上游公开 API 的 origin**，
  两者不是同一类事实；把它塞进 `endpoints.json` 会让「换机器只改一处」这个假设失真，运行时还得多读一个键。
- **三条注入实现彼此不可 import**：`rspack.config.ts`（Web 编译期直替）、`packages/app-config/src/runtime.ts`
  （运行时默认值）、`apps/mobile/babel.config.js` / `apps/mobile/metro.config.js`（Babel / Metro 进程写
  `globalThis`）跑在互不相干的进程 / 工具链里，任何一方 require 另一方的 TS 源都不成立。
- `scripts/check-config-parity.mjs` ⑤ 会用正则**逐字比对这批默认值**：`runtime.ts` 的 `DEFAULT_API_ORIGIN`、
  同包 `app-config.test.ts` 的测试镜像、`rspack.config.ts` 的 `apiOrigin` 默认参数、`babel.config.js` 的
  `__API_ORIGIN__`、`metro.config.js` 的 `g.__API_ORIGIN__` 兜底、`ModelsScreen.tsx` 展示的
  `OFFICIAL_BASE_URL`（清单就是该脚本里的 `ORIGIN_COPIES`）。把它们改成引用，parity 门禁会
  「解析不出 `__API_ORIGIN__`」而变红 —— 也就是说，这里的字面量是被另一道门禁**要求**存在的。

> 判定：独立配置 + 被 parity 门禁钉住的同源镜像。改它会同时踩两条红线，所以登记为例外而不是「改绿」。

### 2.1 两个概念：可配置兜底 vs 官方渠道地址（#64）

- `DEFAULT_API_ORIGIN`（`packages/app-config/src/runtime.ts`）是**可配置**的公开 API 地址在「没注入时」的兜底，
  允许因为换部署环境 / 换公开 API 域名而改；
- 官方渠道地址是不变量，只有 DeepSeek 官方改域名时才改。

两者当前**同值**（`https://api.deepseek.com`），但语义不同。`#64` 之前 `packages/app-config/src/index.ts`
还多一份同值 `DEEPSEEK_OFFICIAL_BASE_URL`，而 parity 规则 ⑤ 只盯三处 —— 改一边忘一边永远不红。现在规则 ⑤
把全部副本（含测试镜像与 UI 展示副本）逐处比对：**只改一处 → exit 1 并点名两者**。将来若两个地址真的要
分家，必须同时改所有副本、在评审里说明原因、并更新这条规则，不许偷偷加一份新字面量。

## 3. `apps/mobile/src/shell/adapters/modelsDeps.ts` —— 上游厂商 API 默认 baseUrl（THIRD_PARTY_HOST_FILES）

命中：内置源 / 第三方源的默认 `baseUrl`（`https://api.deepseek.com/v1`、`https://api.openai.com/v1` 等 5 处）。

为什么例外：

- 这些是**用户可自行配置的模型服务商地址**（DeepSeek 官方、OpenAI），不是本应用的端点，不在 `allowedHosts` 里，
  也不参与端点切换。
- 本文件是这批默认值的唯一字面量位置（别处只能读配置或走注入）。
- 边界纪律：本轮（门禁收口）的改动范围**不含** UI / 模型域业务代码。等 models 域迁出
  `apps/mobile/src/presentation` 边界、收成 `thirdPartyHosts.ts` 那样的常量模块时，再一并把这里改成 import。

## 4. 两处行内豁免（`// config-single-source-allow: <理由>`）

| 位置 | 内容 | 为什么要留 |
| --- | --- | --- |
| `scripts/verify-chains.mjs`（APK 链的允许集合） | `com.example.jingluo.rnlab` | **身份断言**不是第二份真源：判定 APK 的 package 是否属于「生产包名（`config/appIdentity.json`）+ RN 实验室包名（`app.config.ts` 的 `RNLAB=1` 一次性覆盖）」这个集合。断言必须写出被断言的字符串，否则断言本身无法成立（同 `scripts/lib/appIdentity.mjs` 的 `PUBLISHED_IDENTITY` 口径）。 |
| `apps/mobile/app/_layout.tsx`（`appUpdate.installed.version`） | `'1.4.0-beta.10'` | 壳层对 `__APP_VERSION__` **注入缺失**的兜底默认值。`__APP_VERSION__` 由 babel/metro 从根 `package.json` 生成，这里的同值兜底只为「注入缺失也不崩」；改成引用需要动 UI 壳层装配，不在本单范围（版本字面量在 UI 代码里按规矩「留」）。 |

## 5. 明确**不**登记为例外的一处：`apps/mobile/src/presentation/models/modelsRuntime.ts:129`

```ts
// 文件自己的注释：消费服务生产网关（config/endpoints.json 的 consume.baseUrl）
export const DEFAULT_CONSUME_BASE_URL = 'https://api.nekoai.com.cn'
// config/endpoints.json: consume.baseUrl = 'https://apia.ecsafe.cn'
```

这不是「独立配置」，而是**副本 + 已漂移**：它自称等于 `consume.baseUrl`，但真源已经迁到 `apia.ecsafe.cn`，
照它兜底会打到旧网关。登记成例外等于把一处真 bug 洗成合规，所以**不登记**，门禁保持红。

该文件在 `apps/mobile/src/presentation/**`（UI 主线领地），本单不改；作为遗留项交接。
修法（一处一行）：删掉这个兜底常量、改成从注入的 `endpoints.consume.baseUrl` 取（缺失即抛错，别猜地址）。

