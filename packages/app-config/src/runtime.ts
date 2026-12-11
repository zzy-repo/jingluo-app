/**
 * 构建期常量的**唯一**读取点（Issue #5）。
 *
 * ## 为什么这个文件存在
 *
 * 共享业务层（`src/features/**`、`src/services/**`、`src/infrastructure/**`）原本在模块顶层
 * 直接引用五个构建期全局：`__ENDPOINTS__` / `__API_ORIGIN__` / `__INTERNAL_BUILD__` /
 * `__APP_VERSION__` / `__APP_VERSION_CODE__`。那等于让业务代码依赖某一种构建工具的具体注入手法：
 *
 *   - 旧壳（rspack）：`DefinePlugin` 做**编译期字符串直替**；
 *   - 新壳（Expo/Metro）：`apps/mobile/babel.config.js` 在文件顶部写 `globalThis.__X = ...`。
 *
 * 两种手法都能让裸标识符读得到值，但业务代码一旦直接写这些标识符，「谁注入、怎么注入」就成了
 * 业务层的隐含依赖 —— 换构建工具、加第三个壳（node 单测）都得回头改业务代码。
 *
 * 现在反过来：**只有本文件**允许出现这五个标识符，业务层一律 `getAppConfig()`。
 * 两个构建工具的注入实现照旧，它们不再是「业务代码的前提」，只是本文件的取值来源。
 *
 * ## 缺值时的口径
 *
 * 每个字段都有**显式默认值**，且默认值的方向是「没有」，不是「编一个能用的」：
 * 地址给空串（空串在下游是「没配」，不会被误当成可用上游）、版本给空串 / 0、开关给 false。
 * 缺字段时在非生产环境 `console.warn` **一次**（生产静默）—— 开发时能立刻看见「注入没接上」，
 * 又不会在用户设备上刷日志。
 *
 * ## 为什么不缓存
 *
 * `getAppConfig()` 每次调用都重新读一遍全局。原因有两个：单测会在用例之间改写
 * `globalThis.__API_ORIGIN__` 之类的值（缓存会把第一个用例的值粘住），而读取本身只是一次属性访问。
 * 业务层引用它的地方几乎都是模块顶层常量，等价于「每个模块导入时读一次」—— 与改造前逐字一致。
 */
import type {
  AppConfig,
  AppVersionInfo,
  BuildVariant,
  InjectedConsumeConfig,
  InjectedEndpoints,
  InjectedPayConfig,
} from './schema.js'

/**
 * 公开 API 地址在未注入时的默认值。
 * 与旧壳 `rspack.config.ts` 的 `createConfig({ apiOrigin = ... })`、新壳 `babel.config.js` 的
 * `BUILD_GLOBALS.__API_ORIGIN__` 同一个值，三处任一处改这里都要跟着改（`check-config-parity` 会盯住）。
 */
const DEFAULT_API_ORIGIN = 'https://api.deepseek.com'

const EMPTY_CONSUME: InjectedConsumeConfig = {
  baseUrl: '',
  apiV1Prefix: '',
  gatewayPrefix: '',
  timeoutMs: { read: 0, write: 0, redeem: 0 },
}

const EMPTY_PAY: InjectedPayConfig = {
  baseUrl: '',
  timeoutMs: { read: 0, write: 0 },
}

const EMPTY_ENDPOINTS: InjectedEndpoints = {
  chatBaseUrl: '',
  inviteBaseUrl: '',
  feedbackUrl: '',
  legacyHosts: [],
  dlPrimaryBase: '',
  dlFallbackBase: '',
  consume: EMPTY_CONSUME,
  pay: EMPTY_PAY,
}

const EMPTY_VERSION: AppVersionInfo = { version: '', versionCode: 0 }
const EMPTY_BUILD: BuildVariant = { apiOrigin: DEFAULT_API_ORIGIN, internalBuild: false }

/** 缺失字段的记录表（同一字段被多次读取时只记一次警告，见 {@link warnOnce}） */
type Missing = string[]

let warnedOnce = false

const warnOnce = (missing: Missing): void => {
  if (warnedOnce || missing.length === 0) {
    return
  }
  warnedOnce = true
  if (process.env.NODE_ENV === 'production') {
    return
  }
  const fields = Array.from(new Set(missing)).join('、')
  console.warn(
    `[@jingluo/app-config] 构建期注入缺失，已按显式默认值兜底：${fields}。` +
      ' 开发环境出现这条通常意味着「注入没接上」（旧壳 rspack DefinePlugin / 新壳 babel.config.js），' +
      '生产环境请核对构建产物里的端点与版本号。',
  )
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

const readString = (obj: Record<string, unknown> | undefined, key: string, pathLabel: string, missing: Missing): string => {
  const value = obj?.[key]
  if (typeof value === 'string' && value) {
    return value
  }
  missing.push(pathLabel)
  return ''
}

const readFiniteNumber = (obj: Record<string, unknown> | undefined, key: string, pathLabel: string, missing: Missing): number => {
  const value = obj?.[key]
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  missing.push(pathLabel)
  return 0
}

const readConsume = (injected: Record<string, unknown> | undefined, missing: Missing): InjectedConsumeConfig => {
  const raw = asRecord(injected?.consume)
  if (!raw) {
    missing.push('__ENDPOINTS__.consume')
    return EMPTY_CONSUME
  }
  const rawTimeout = asRecord(raw.timeoutMs)
  if (!rawTimeout) {
    missing.push('__ENDPOINTS__.consume.timeoutMs')
  }
  return {
    baseUrl: readString(raw, 'baseUrl', '__ENDPOINTS__.consume.baseUrl', missing),
    apiV1Prefix: readString(raw, 'apiV1Prefix', '__ENDPOINTS__.consume.apiV1Prefix', missing),
    gatewayPrefix: readString(raw, 'gatewayPrefix', '__ENDPOINTS__.consume.gatewayPrefix', missing),
    timeoutMs: rawTimeout
      ? {
          read: readFiniteNumber(rawTimeout, 'read', '__ENDPOINTS__.consume.timeoutMs.read', missing),
          write: readFiniteNumber(rawTimeout, 'write', '__ENDPOINTS__.consume.timeoutMs.write', missing),
          redeem: readFiniteNumber(rawTimeout, 'redeem', '__ENDPOINTS__.consume.timeoutMs.redeem', missing),
        }
      : EMPTY_CONSUME.timeoutMs,
  }
}

const readPay = (injected: Record<string, unknown> | undefined, missing: Missing): InjectedPayConfig => {
  const raw = asRecord(injected?.pay)
  if (!raw) {
    missing.push('__ENDPOINTS__.pay')
    return EMPTY_PAY
  }
  const rawTimeout = asRecord(raw.timeoutMs)
  if (!rawTimeout) {
    missing.push('__ENDPOINTS__.pay.timeoutMs')
  }
  return {
    baseUrl: readString(raw, 'baseUrl', '__ENDPOINTS__.pay.baseUrl', missing),
    timeoutMs: rawTimeout
      ? {
          read: readFiniteNumber(rawTimeout, 'read', '__ENDPOINTS__.pay.timeoutMs.read', missing),
          write: readFiniteNumber(rawTimeout, 'write', '__ENDPOINTS__.pay.timeoutMs.write', missing),
        }
      : EMPTY_PAY.timeoutMs,
  }
}

const readEndpoints = (missing: Missing): InjectedEndpoints => {
  // DefinePlugin 会把 `__ENDPOINTS__` 替成对象字面量；Metro 侧是 babel 写好的 globalThis 属性，
  // 裸标识符在模块作用域里同样解析到它。两侧都不需要额外的取值分支。
  const injected =
    typeof __ENDPOINTS__ === 'undefined' || !__ENDPOINTS__
      ? undefined
      : asRecord(__ENDPOINTS__)

  const text = (key: Exclude<keyof InjectedEndpoints, 'legacyHosts' | 'consume' | 'pay' | 'contextCompaction'>): string =>
    readString(injected, key, `__ENDPOINTS__.${key}`, missing)

  const rawHosts = injected?.legacyHosts
  let legacyHosts: readonly string[] = EMPTY_ENDPOINTS.legacyHosts
  if (Array.isArray(rawHosts)) {
    legacyHosts = rawHosts.filter((item): item is string => typeof item === 'string')
  } else {
    missing.push('__ENDPOINTS__.legacyHosts')
  }

  const endpoints: InjectedEndpoints = {
    chatBaseUrl: text('chatBaseUrl'),
    inviteBaseUrl: text('inviteBaseUrl'),
    feedbackUrl: text('feedbackUrl'),
    legacyHosts,
    dlPrimaryBase: text('dlPrimaryBase'),
    dlFallbackBase: text('dlFallbackBase'),
    consume: readConsume(injected, missing),
    pay: readPay(injected, missing),
  }
  // 可选域：有才带，不进 `missing`（缺省 = 本构建不接压缩）
  if (injected?.contextCompaction !== undefined) {
    endpoints.contextCompaction = injected.contextCompaction
  }
  return endpoints
}

const readVersion = (missing: Missing): AppVersionInfo => {
  const rawVersion = typeof __APP_VERSION__ === 'undefined' ? undefined : __APP_VERSION__
  const rawVersionCode = typeof __APP_VERSION_CODE__ === 'undefined' ? undefined : __APP_VERSION_CODE__

  let version: string = EMPTY_VERSION.version
  if (typeof rawVersion === 'string' && rawVersion) {
    version = rawVersion
  } else {
    missing.push('__APP_VERSION__')
  }

  let versionCode: number = EMPTY_VERSION.versionCode
  if (typeof rawVersionCode === 'number' && Number.isFinite(rawVersionCode)) {
    versionCode = rawVersionCode
  } else {
    missing.push('__APP_VERSION_CODE__')
  }

  return { version, versionCode }
}

const readBuild = (missing: Missing): BuildVariant => {
  const rawApiOrigin = typeof __API_ORIGIN__ === 'undefined' ? undefined : __API_ORIGIN__
  const rawInternal = typeof __INTERNAL_BUILD__ === 'undefined' ? undefined : __INTERNAL_BUILD__

  let apiOrigin: string = EMPTY_BUILD.apiOrigin
  if (typeof rawApiOrigin === 'string' && rawApiOrigin) {
    apiOrigin = rawApiOrigin
  } else {
    missing.push('__API_ORIGIN__')
  }

  return {
    apiOrigin,
    // 与改造前逐字一致：`typeof __INTERNAL_BUILD__ !== 'undefined' && __INTERNAL_BUILD__` 的真值判定
    internalBuild: typeof rawInternal === 'undefined' ? EMPTY_BUILD.internalBuild : Boolean(rawInternal),
  }
}

/**
 * 读取当前构建的配置。
 *
 * **共享层只许通过这里拿配置**（其余四个全局标识符的使用点全部集中在本文件）。
 */
export const getAppConfig = (): AppConfig => {
  const missing: Missing = []
  const config: AppConfig = {
    endpoints: readEndpoints(missing),
    version: readVersion(missing),
    build: readBuild(missing),
  }
  warnOnce(missing)
  return config
}
