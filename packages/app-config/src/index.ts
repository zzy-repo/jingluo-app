/**
 * `@jingluo/app-config` 的导出面（Issue #5 / #6）。
 *
 * 业务层只需要两样东西：
 *
 *   - `getAppConfig()`：一次拿全（结构见 `schema.ts` 的 `AppConfig`）；
 *   - 便利访问器：只关心一个值时用它，读起来比 `getAppConfig().endpoints.chatBaseUrl` 短。
 *
 * 约定：**共享层不许出现构建期全局标识符**（`__ENDPOINTS__` 等五个），也不许写地址 / 版本 /
 * 包名的字面量副本 —— 前者由 `scripts/check-build-coupling.mjs` 扫；后者里**唯一被批准的字面量**
 * 是 `runtime.ts` 的 `DEFAULT_API_ORIGIN`（「没注入时的兜底」）。它与测试镜像 `app-config.test.ts`、
 * 两个壳的注入默认值（`rspack.config.ts` / `apps/mobile/babel.config.js` / `apps/mobile/metro.config.js`）
 * 以及模型来源页展示的 `OFFICIAL_BASE_URL` **必须同值**，由 `scripts/check-config-parity.mjs` 规则 ⑤
 * 逐处比对（#64：这里曾多出一份 `DEEPSEEK_OFFICIAL_BASE_URL`，门禁当时只盯三处，改一边忘一边不会红）。
 * 要新增一份地址字面量，必须同时把它登记进那条规则的 `ORIGIN_COPIES`；要真正「分家」，得同时改所有副本
 * 并在评审里说明，别偷偷加一份。
 */
import { getAppConfig } from './runtime.js'
import type {
  AppConfig,
  AppIdentityFile,
  AppVersionInfo,
  BuildVariant,
  EndpointsFile,
  InjectedConsumeConfig,
  InjectedEndpoints,
  InjectedPayConfig,
  RootIdentity,
} from './schema.js'

export { getAppConfig } from './runtime.js'
export type {
  AppConfig,
  AppIdentityFile,
  AppVersionInfo,
  BuildVariant,
  EndpointsFile,
  InjectedConsumeConfig,
  InjectedEndpoints,
  InjectedPayConfig,
  RootIdentity,
}

/** 对话上游 base（`config/endpoints.json` 的 `chatBaseUrl`） */
export const getChatBaseUrl = (): string => getAppConfig().endpoints.chatBaseUrl

/** 邀请 / 额度 / 卡密服务 base（`inviteBaseUrl`） */
export const getInviteBaseUrl = (): string => getAppConfig().endpoints.inviteBaseUrl

/** 反馈上传完整 URL（`feedbackUrl`） */
export const getFeedbackUrl = (): string => getAppConfig().endpoints.feedbackUrl

/** 已下线主机重写表（`legacyHosts`） */
export const getLegacyHosts = (): readonly string[] => getAppConfig().endpoints.legacyHosts

/** 上下文压缩端点域（可选，V2 预留）；`undefined` = 本构建不接压缩 */
export const getContextCompactionEndpoints = (): unknown => getAppConfig().endpoints.contextCompaction

/** 分发首选机（`download.primaryBase`） */
export const getDlPrimaryBase = (): string => getAppConfig().endpoints.dlPrimaryBase

/** 分发回退机（`download.fallbackBase`） */
export const getDlFallbackBase = (): string => getAppConfig().endpoints.dlFallbackBase

/** 额度消费服务配置（`consume`） */
export const getConsumeConfig = (): InjectedConsumeConfig => getAppConfig().endpoints.consume

/** 支付服务配置（`pay`） */
export const getPayConfig = (): InjectedPayConfig => getAppConfig().endpoints.pay

/** 公开 API 地址（旧壳的 `__API_ORIGIN__`） */
export const getApiOrigin = (): string => getAppConfig().build.apiOrigin

/** 是否内测构建 */
export const isInternalBuild = (): boolean => getAppConfig().build.internalBuild

/** 应用版本名 */
export const getAppVersion = (): string => getAppConfig().version.version

/** Android versionCode */
export const getAppVersionCode = (): number => getAppConfig().version.versionCode
