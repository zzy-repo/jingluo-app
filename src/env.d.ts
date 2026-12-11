declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}

declare module '*.css' {}

/**
 * ============================================================================
 * 构建期全局（5 个）—— **只允许 `packages/app-config/src/runtime.ts` 消费**（Issue #5）
 * ============================================================================
 *
 * 下面这五个标识符的「消费者」只有一个文件：`packages/app-config/src/runtime.ts`。
 * 共享业务层（`src/features|services|infrastructure/**`）一律 import `@jingluo/app-config`
 * （当前用相对路径，理由见 README），拿 `getAppConfig()` / 便利访问器，**不许**直接写这五个名字。
 *
 * 为什么：这五个名字本身是「某一种构建工具的注入手法」的产物 ——
 *   - 旧壳 rspack：`rspack.config.ts` 的 DefinePlugin 做编译期字符串直替；
 *   - 新壳 Expo/Metro：`apps/mobile/babel.config.js` 往文件顶部插 `globalThis.__X = <字面量>`；
 *   - node 单测：`tests/helpers/injected.mjs` 预加载兜底。
 * 业务层直接读它们，等于把「用哪个壳、怎么注入」变成业务代码的隐含前提。
 * 现在它们只是 `@jingluo/app-config` 的**注入实现细节**。
 *
 * 洁净度门禁：`node scripts/check-build-coupling.mjs` 扫上面三个目录，命中数必须为 0。
 * 确需豁免的地方写 `// build-coupling-allow: <理由>`（当前无豁免）。
 */

/** 公开 API 的地址，见 rspack.config.ts 的 createConfig（经 getApiOrigin() 读） */
declare const __API_ORIGIN__: string

/**
 * 是否内测构建（固定服务地址与模型，见 src/services/api/internalBuild.ts）。
 * 取值统一从 `getAppConfig().build.internalBuild` / `isInternalBuild()` 读。
 */
declare const __INTERNAL_BUILD__: boolean

/** 应用版本号（package.json 的 version）。统一从 `getAppConfig().version.version` 读 */
declare const __APP_VERSION__: string

/** Android versionCode（取自 package.json 的 androidVersionCode）。统一从 `getAppConfig().version.versionCode` 读 */
declare const __APP_VERSION_CODE__: number

/**
 * 服务端端点表，唯一来源是仓库根的 `config/endpoints.json`（Issue #274），
 * 由 rspack.config.ts 的 DefinePlugin 在构建期注入：
 *   - `chatBaseUrl`   对话上游（providers.ts 的 ours.defaults.baseUrl）
 *   - `inviteBaseUrl` 邀请 / 额度 / 卡密服务（invite/api.ts 的 INVITE_API_BASE）
 *   - `feedbackUrl`   反馈上传（diagnostics/config.ts 的 LEGACY_FEEDBACK_URL）
 *   - `legacyHosts`   已下线主机重写表（apiConfig.ts 的 LEGACY_HOSTS）
 *   - `dlPrimaryBase` / `dlFallbackBase` 分发首选机 / 回退机（updateManifest.ts 的
 *     PRIMARY_RELEASE_BASE / FALLBACK_RELEASE_BASE，Issue #269）
 * 源码里不许再出现地址字面量：`pnpm check:ip` / `pnpm check:endpoints` 会拦。
 * 非打包环境（`node --test` 直接 import .ts）由 tests/helpers/injected.mjs 兜底注入。
 *
 * 形状见 `packages/app-config/src/schema.ts` 的 `InjectedEndpoints`；取用见 `getEndpointTable()`
 * 等访问器。缺字段时 runtime.ts 给空串 / 空表并只在开发环境 warn 一次。
 */
declare const __ENDPOINTS__: {
  readonly chatBaseUrl: string
  readonly inviteBaseUrl: string
  readonly feedbackUrl: string
  readonly legacyHosts: readonly string[]
  readonly dlPrimaryBase: string
  readonly dlFallbackBase: string
  /** V2 预留：config/endpoints.json 的 contextCompaction 域（V1 为 window-only，不发请求） */
  readonly contextCompaction?: unknown
  readonly consume: {
    readonly baseUrl: string
    readonly apiV1Prefix: string
    readonly gatewayPrefix: string
    readonly timeoutMs: { readonly read: number; readonly write: number; readonly redeem: number }
  }
  readonly pay: {
    readonly baseUrl: string
    readonly timeoutMs: { readonly read: number; readonly write: number }
  }
}

/** Prism 语言包通过副作用注册到全局 Prism */
declare module 'prismjs/components/*' {}

/** KaTeX 化学公式扩展通过副作用注册到 KaTeX */
declare module 'katex/contrib/mhchem' {}
