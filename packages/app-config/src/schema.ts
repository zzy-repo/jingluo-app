/**
 * 应用配置的**完整类型**（Issue #6：配置只有一个真源）。
 *
 * 本文件是「配置长什么样」的唯一定义，字段与三份真源文件逐一对应：
 *
 *   - {@link EndpointsFile}  ← `config/endpoints.json`
 *   - {@link AppIdentityFile} ← `config/appIdentity.json`
 *   - {@link RootIdentity}   ← 仓库根 `package.json` 的 `version` / `androidVersionCode`
 *
 * 三者与本文的字段一致性由 `scripts/check-config-parity.mjs` 强制（多一个字段、少一个字段都红），
 * 所以「改配置」和「改类型」必须同时发生 —— 这就是「只有一个真源」在类型层面上的落实。
 *
 * 两个层次要分清：
 *
 *   1. **文件形状**（`*File`）：真源文件的全部字段，包含只在构建脚本里用、运行时不读的部分
 *      （白名单、超时、applicationId 等）。
 *   2. **运行时视图**（{@link AppConfig}）：构建期真正被注入进产物、业务代码真正用得到的子集。
 *      运行时拿不到的东西**不假装有**，宁可没有字段也不要编一个默认值。
 */

/** `config/endpoints.json` —— 服务端端点表（Issue #274 起的唯一来源） */
export interface EndpointsFile {
  /** 对话上游 base（providers.ts 的 ours.defaults.baseUrl） */
  chatBaseUrl: string
  /** 邀请 / 额度 / 卡密服务 base（invite/api.ts 的 INVITE_API_BASE） */
  inviteBaseUrl: string
  /** 反馈上传完整 URL（diagnostics/config.ts 的 LEGACY_FEEDBACK_URL） */
  feedbackUrl: string
  /** 已下线主机重写表（apiConfig.ts 的 LEGACY_HOSTS） */
  legacyHosts: string[]
  /** 允许的主机白名单（门禁 check:endpoints 用，运行时不读） */
  allowedHosts: string[]
  /** 允许的端口白名单（门禁 check:endpoints 用，运行时不读） */
  allowedPorts: number[]
  /** 分发下载首选机 / 回退机（updateManifest.ts 的 RELEASE_BASES） */
  download: {
    primaryBase: string
    fallbackBase: string
  }
  /** 额度消费服务（运行时用 baseUrl，其余是协议常量） */
  consume: {
    baseUrl: string
    apiV1Prefix: string
    gatewayPrefix: string
    timeoutMs: {
      read: number
      write: number
      redeem: number
    }
  }
  /** 支付服务 */
  pay: {
    baseUrl: string
    /** Exact HTTPS checkout destination hosts; distinct from the billing API host. */
    checkoutAllowedHosts: string[]
    /** 固定卡密购买页直跳 URL（`/api/v1/pay-link` 未联通时使用，必须位于 `checkoutAllowedHosts` 内） */
    cardShopUrl: string
    /**
     * 「与 consume 共用同一上游」的显式声明（§6.3 第 3 条）。
     *
     * 消费与支付**允许同主机**（同一 nginx 反代到同一上游是正确拓扑），但同主机时必须同时满足：
     * 两端都是 https，且这里显式为 `true`。缺省/`false` = 未声明 ⇒ `check:endpoints` 按「职责混用」判红，
     * 防止有人把两者写成同一地址而无人确认。
     */
    sharedUpstream: boolean
    timeoutMs: {
      read: number
      write: number
    }
  }
  /**
   * 上下文压缩端点域（V2 预留，当前 V1 为 window-only、不发请求）。
   *
   * 它是 `config/endpoints.json` 里真实存在的字段，所以**必须在形状里声明**——否则
   * `check:config`（`scripts/check-config-parity.mjs` ①）会按「真源多出未声明字段」判红。
   * 运行时不读它，`InjectedEndpoints.contextCompaction?` 只是可选透传（见该接口注释）。
   */
  contextCompaction: {
    baseUrl: string
    apiV1Prefix: string
    endpoint: string
    targetMaxTokens: number
    timeoutMs: {
      background: number
      sync: number
    }
    retry: {
      maxAttempts: number
      baseDelayMs: number
      maxDelayMs: number
      breakerThreshold: number
      breakerCooldownMs: number
    }
    watermarks: {
      backgroundRatio: number
      syncRatio: number
    }
  }
  /** 旧域名数据迁移（默认关闭） */
  migration: {
    enabled: boolean
    baseUrl: string
    endpoint: string
    timeoutMs: number
  }
  /** 更新清单来源（私有清单默认关闭） */
  update: {
    privateManifest: {
      enabled: boolean
      url: string
      tokenEnv: string
    }
  }
}

/** `config/appIdentity.json` —— Android 包身份（构建期进 Gradle / 验签，运行时不读） */
export interface AppIdentityFile {
  /** applicationId / 验签比对用 */
  applicationId: string
  /** Android namespace */
  namespace: string
  /** 桌面显示名 */
  label: {
    zh: string
    en: string
  }
  /** 发行签名证书 SHA-256（更新包验签） */
  expectedCertSha256: string
  /** 是否允许明文 HTTP 分发（现状：primaryBase 还是裸 HTTP，等它上 HTTPS 后删） */
  allowInsecureUpdateTransport: boolean
}

/** 仓库根 `package.json` 里的身份字段（版本号唯一来源） */
export interface RootIdentity {
  /** App versionName，注入为构建期全局 `__APP_VERSION__` */
  version: string
  /** App versionCode，注入为构建期全局 `__APP_VERSION_CODE__` */
  androidVersionCode: number
}

/** 注入进运行时的额度消费服务配置（对应 `config/endpoints.json` 的 `consume`） */
export interface InjectedConsumeConfig {
  readonly baseUrl: string
  readonly apiV1Prefix: string
  readonly gatewayPrefix: string
  readonly timeoutMs: {
    readonly read: number
    readonly write: number
    readonly redeem: number
  }
}

/** 注入进运行时的支付服务配置（对应 `config/endpoints.json` 的 `pay`） */
export interface InjectedPayConfig {
  readonly baseUrl: string
  readonly timeoutMs: {
    readonly read: number
    readonly write: number
  }
}

/**
 * 构建期真正注入进产物的端点子集 —— 就是 `__ENDPOINTS__` 的形状。
 *
 * 比 `EndpointsFile` 少，是因为业务代码只需要这几个；多出来的（白名单、迁移、私有清单）
 * 属于门禁与脚本，注入进前端只会扩大需要保密与需要同步的面积。
 */
export interface InjectedEndpoints {
  chatBaseUrl: string
  inviteBaseUrl: string
  feedbackUrl: string
  legacyHosts: readonly string[]
  dlPrimaryBase: string
  dlFallbackBase: string
  /**
   * 上下文压缩端点域（V2 预留，`config/endpoints.json` 的 `contextCompaction`）。可选：缺省 = 本构建不接压缩，
   * 不算「注入缺失」。形状由 `@jingluo/contracts/context` 规整，这里只原样透传。
   */
  contextCompaction?: unknown
  consume: InjectedConsumeConfig
  pay: InjectedPayConfig
}

/** 构建变体开关 */
export interface BuildVariant {
  /** 公开 API 的地址（旧壳是 `__API_ORIGIN__`，仅作为新建配置的预填值） */
  apiOrigin: string
  /** 是否内测构建（`__INTERNAL_BUILD__`） */
  internalBuild: boolean
}

/** 版本信息 */
export interface AppVersionInfo {
  version: string
  versionCode: number
}

/**
 * `getAppConfig()` 的返回值 —— **业务代码能看到的全部配置**。
 *
 * 没有 `identity` 块：包名 / 证书指纹是构建脚本与 Gradle 的输入，不进运行时（运行时也拿不到注入值）。
 * 需要身份的场景走 `config/appIdentity.json` 本身，不要在前端复制一份字面量。
 */
export interface AppConfig {
  endpoints: InjectedEndpoints
  version: AppVersionInfo
  build: BuildVariant
}
