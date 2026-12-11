/**
 * 构建期注入的五个全局的**类型声明**（只有类型，没有值）。
 *
 * ## 为什么包内要自带一份
 *
 * `src/runtime.ts` 是全仓唯一允许出现这五个标识符的地方，但「标识符在类型层面存在」这件事
 * 原本是靠根 `src/env.d.ts` 提供的 —— 那是 **Web 树** 的文件，本包独立 `tsc -p` 时看不见它，
 * 于是 `Cannot find name '__ENDPOINTS__'`。声明缺在包里，「包级独立性」（Issue #19 验收项 1）
 * 就不成立：包能跑只是因为它恰好被放进了某个更大的 tsconfig 里。
 *
 * 所以声明跟着代码走：谁读这些全局，谁负责声明它们的形状。**值仍然只有注入方给**
 * （旧壳 rspack DefinePlugin / 新壳 apps/mobile/babel.config.js / node 单测 tests/helpers/injected.mjs），
 * 这里一个默认值都不提供 —— 声明文件里写死值就成了第二个真源。
 *
 * 根 `src/env.d.ts` 保持原样（本轮不改消费方）：它服务于 Web 树的编译单元，
 * 与本文件互不引用。两边都是 `declare const`，只有「同一个 program 里同时看到两份」才会冲突，
 * 而根 `tsconfig.json` 的 include 只有 `["src", "rspack.config.ts"]`，不含 `packages/**`，
 * 本包也只 `tsc -p` 自己的 tsconfig —— 两个编译单元不相交。
 *
 * 形状与 `schema.ts` 的 `InjectedEndpoints` / `AppVersionInfo` / `BuildVariant` 一一对应，
 * 改字段时两边同时改（`check-config-parity` 会盯住真源文件那一侧）。
 */

/** 是否内测构建（`AppConfig.build.internalBuild`） */
declare const __INTERNAL_BUILD__: boolean

/** App versionName（`AppConfig.version.version`） */
declare const __APP_VERSION__: string

/** Android versionCode（`AppConfig.version.versionCode`） */
declare const __APP_VERSION_CODE__: number

/** 公开 API 地址（`AppConfig.build.apiOrigin`） */
declare const __API_ORIGIN__: string

/** 端点表（`AppConfig.endpoints`，形状见 `schema.ts` 的 `InjectedEndpoints`） */
declare const __ENDPOINTS__: {
  readonly chatBaseUrl: string
  readonly inviteBaseUrl: string
  readonly feedbackUrl: string
  readonly legacyHosts: readonly string[]
  readonly dlPrimaryBase: string
  readonly dlFallbackBase: string
  readonly consume: {
    readonly baseUrl: string
    readonly apiV1Prefix: string
    readonly gatewayPrefix: string
    readonly timeoutMs: {
      readonly read: number
      readonly write: number
      readonly redeem: number
    }
  }
  readonly pay: {
    readonly baseUrl: string
    readonly timeoutMs: {
      readonly read: number
      readonly write: number
    }
  }
}
