import { create } from 'zustand'
import { getApiOrigin, getLegacyHosts } from '@jingluo/app-config'
import { captureStateSnapshot, recordAction } from '../diagnostics/collector.js'
import { cacheCustomerId, resetCustomerIdCache } from '../ours/customerId.js'
import {
  identityOnKeyWrite,
  identityOnSuccess,
  keyIdentityView,
  parseKeyIdentity,
  serializeKeyIdentity,
  type KeyIdentity,
  type KeyIdentityView,
} from '../invite/keyIdentity.js'
import { isKeyFormatInvalid } from './keyFailure.js'
import {
  createSecureCredential,
  type CredentialMigrationResult,
  type LegacyTextStore,
  type SecureProtection,
} from '../platform/secureCredential.js'
import { createWebLocalSecureBackend } from '../platform/secureStoreSelection.js'
import type { StorageLike } from '../platform/secureStoreWeb.js'
import {
  DEFAULT_PROVIDER_KIND,
  getSpec,
  isUserField,
  isProviderKind,
  type ProviderKind,
  type ProviderSpec,
} from './providers.js'

/**
 * 配置：当前渠道 + 三个字段，全部存 localStorage。
 * - chat-demo:provider-kind        当前渠道（deepseek / anthropic / openai / ours）；旧用户没有这个 key，
 *                                  按当前构建的默认渠道处理（内测包 ours / 标准包 deepseek）
 * - chat-demo:api-key              API Key：**所有渠道共用一把**（切换渠道不丢，界面会提示可重填）。
 *                                  W4-G 起它不再是唯一存放点：真正的读写在 SecureStorePort
 *                                  （`chat-demo:secure:api-key`），这个键降级为「迁移来源 + 兼容镜像」，
 *                                  见下面 `apiKeyCredential` 的注释。
 * - chat-demo:base-url:<渠道>      用户自填渠道（anthropic / openai）的服务地址，按渠道分开存，
 *                                  切渠道不会把 A 的地址带给 B
 * - chat-demo:model:<渠道>         同上，按渠道分开存的模型
 *
 * 内置地址/模型的渠道（deepseek / ours）在 spec.fields 里没有 baseUrl / model：
 * 设置页不渲染这两行，setter 直接拒绝写入，值只从 spec.defaults 取。
 * 老用户共享的 chat-demo:base-url / chat-demo:model 只属于 DeepSeek 官方，且**只有老中转地址仍在用时**
 * 才算数（#339）：地址已经回到官方默认，共享键里的模型就是别的渠道串过来的残留，不再参与请求，
 * 由 configMigration.ts 在升级启动时一次性清掉。
 *
 * 请求路径与鉴权头都来自 ProviderSpec（providers.ts），这里只负责「当前用哪个 spec + 取到值」。
 */
export type ApiConfig = {
  kind: ProviderKind
  apiKey: string
  baseUrl: string
  model: string
}

/** 构建期注入的默认服务地址，仅在服务类型与已存值都取不到时兜底 */
export const DEFAULT_BASE_URL: string = getApiOrigin()
export const DEFAULT_MODEL = 'deepseek-flash'

export const CONFIG_KEYS = {
  kind: 'chat-demo:provider-kind',
  apiKey: 'chat-demo:api-key',
  /** 1.2.2 之前只有这一份地址/模型（当时只有 DeepSeek 官方），保留为老用户兜底 */
  baseUrl: 'chat-demo:base-url',
  model: 'chat-demo:model',
  /**
   * Key 身份记录（Issue #451）：`{ f: 指纹, b: 绑定时间, s: 最近一次确认可用时间 }`。
   * 与 `chat-demo:api-key` 分开存：Key 会被各种路径覆写 / 清空，身份记录要能跟着指纹判断
   * 「这条记录还是不是当前这把 Key 的」（判定在 `../invite/keyIdentity.ts`，这里只管读写）。
   */
  keyIdentity: 'chat-demo:key-identity',
} as const

/** 用户自填字段按渠道分开存：chat-demo:base-url:anthropic 这类 */
export const scopedKey = (field: 'baseUrl' | 'model', kind: ProviderKind): string =>
  `chat-demo:${field === 'baseUrl' ? 'base-url' : 'model'}:${kind}`

/** 老用户那份共享地址/模型只属于 DeepSeek 官方（当年只有它一个渠道） */
const LEGACY_KIND: ProviderKind = 'deepseek'

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

// ------------------------------------------------------------------ API Key 的存放介质（W4-G）

/**
 * 凭据字段清单（W4-G 只动这一项，理由是审计给的级别）：
 *
 * | 字段 | 位置 | 级别 | 处理 |
 * |---|---|---|---|
 * | API Key | `chat-demo:api-key` | **A（可直接盗刷）** | 经 SecureStorePort 读写，见下 |
 * | Key 身份记录 | `chat-demo:key-identity` | B（只有不可逆指纹，不含 Key） | **不动**：它不是凭据，且读写点全同步 |
 *
 * 账号 token：审计结论是「本应用没有账号 token 概念，凭据就是 API Key」（Bearer / x-api-key），
 * 所以这一项没有第二个字段要迁。
 *
 * **介质诚实（验收口径）**：`createWebLocalSecureBackend()` 的介质是 `'plain-storage'` ——
 * WebView localStorage 换了个 key，**不是加密**。所以这个账号今天的安全收益是 **0**：
 * 能读 App 私有目录的路径照样读得到 Key 明文，`allowBackup="true"` 的 Auto Backup 照样能带走它。
 * 真正落地提升只有一条路（原生 Keystore / Keychain 适配器 + 把 Manifest 的 allowBackup 关掉或
 * 精确排除凭据），本机都没有条件做：见 `02-交付台账/refactor-deliverables/evidence/w4-g-report.md`。
 *
 * 介质不比明文强时，`secureCredential` 会继续写一份**明文本地镜像**（就是 `chat-demo:api-key`）：
 * 它不降低安全性（同一个文件、同一档保护），也不提供安全性 —— 它的作用是「旧读点 / 回退旧版本
 * 仍然读得到同一把 Key」。介质一旦换成 OS 托管，镜像自动停写，并由下面的启动迁移清掉历史残留。
 */
const legacyTextStore: LegacyTextStore = {
  getItem: (key) => read(key),
  setItem: (key, value) => write(key, value),
  removeItem: (key) => write(key, null),
}

/** 宿主 localStorage；取不到（无痕 / 分区存储被拒）= null，端口会报 unavailable，迁移失败关闭 */
const hostStorage = (): StorageLike | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

const apiKeyBackend = createWebLocalSecureBackend(hostStorage())

const apiKeyCredential = createSecureCredential({
  backend: apiKeyBackend,
  secureKey: 'api-key',
  legacyKey: CONFIG_KEYS.apiKey,
  legacy: legacyTextStore,
  onResult: (result) => {
    /**
     * 只在「真的动过东西」时记一条：migrated / already-migrated（清了明文）与 failed。
     * empty / hydrated / superseded 是每次启动的常态，记进去只会淹没真正的事件。
     * 另外：没有明文可迁 + 介质不可用（无痕 / 分区存储被拒）也不算事件 —— 结果里照样是
     * `failed`（调用方读得到），只是不必进诊断流水。
     */
    const nothingToMigrate = result.status === 'failed' && result.legacyRetained === false
    if (result.status === 'empty' || result.status === 'hydrated' || result.status === 'superseded' || nothingToMigrate) {
      return
    }
    // 只记结论 / 介质 / 分类，绝不记 Key 原文（连长度都不记：这条路径上没有诊断需要）
    recordAction('config_change', 'provider-api-key-store', {
      result: result.status,
      backend: apiKeyBackend.name,
      protection: apiKeyBackend.protection,
      ...(result.kind === undefined ? {} : { kind: result.kind }),
      ...(result.legacyRetained === undefined ? {} : { legacyRetained: result.legacyRetained }),
    })
  },
})

/**
 * 服务地址校验：必须是 http(s) 且能被 new URL() 解析，保存时去掉尾斜杠。
 * 返回 null 表示非法。
 */
export const normalizeBaseUrl = (value: string): string | null => {
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(trimmed)) {
    return null
  }
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null
    }
    if (!url.hostname) {
      return null
    }
    return trimmed
  } catch {
    return null
  }
}

/** 当前生效的渠道；没选过（老用户没有这个 key）就按构建默认渠道 */
export const getProviderKind = (): ProviderKind => {
  const saved = read(CONFIG_KEYS.kind)
  return isProviderKind(saved) ? saved : DEFAULT_PROVIDER_KIND
}

/** 配置保存被拒（校验失败）：UI 的保存分支失败时调用，日志里能看到「改了但没生效」 */
export const recordConfigRejection = (field: 'baseUrl' | 'model' | 'apiKey', reason: string) => {
  recordAction('config_change', `provider-${field}`, { result: 'rejected', reason })
}

/** 日志里只记 host：完整地址可能带路径与凭证，没必要写进日志 */
const readHost = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).host
  } catch {
    return 'invalid'
  }
}

/**
 * 已下线的主机（写死 IP 时代的产品地址，#181 服务端迁移）：
 * - 第一代：beta.5 之前的 Anthropic Messages 协议上游
 * - 第二代：beta.8 及之前的对话上游（现行地址见 providers.ts 的 ours.defaults）
 *
 * 用户本地存过这些地址的话，升级后它们已经不通了；读到即视为「没配过」，
 * 回落到当前 spec 的内置默认（对话上游 = config/endpoints.json 的 chatBaseUrl）。
 *
 * 名单本身来自 config/endpoints.json 的 `legacyHosts`（#274）：它是**旧域名重写表**，
 * 迁移一次加一行，删了会让老配置失联，所以只搬来源、不删不缩。
 */
export const LEGACY_HOSTS: readonly string[] = getLegacyHosts()

/** 已存地址是否指向已下线的主机 */
const isLegacyHost = (baseUrl: string): boolean => {
  try {
    return (LEGACY_HOSTS as readonly string[]).includes(new URL(baseUrl).hostname)
  } catch {
    return false
  }
}

/** 丢掉指向已下线主机的已存地址（等同「没配过」） */
const dropLegacyHost = (value: string): string => (isLegacyHost(value) ? '' : value)

/**
 * 已保存的地址：
 * - 锁定渠道（ours）恒为空串：地址只认 spec.defaults
 * - DeepSeek 官方：读老用户那份共享的 chat-demo:base-url（1.2.2 只有它一个渠道），
 *   升级后老中转地址仍然生效；界面不渲染这一行，用户改不了
 * - 自填渠道（anthropic / openai）：读各自的 chat-demo:base-url:<渠道>
 */
const storedBaseUrl = (kind: ProviderKind): string => {
  const spec = getSpec(kind)
  if (spec.locked) {
    return ''
  }
  if (kind === LEGACY_KIND) {
    return dropLegacyHost(normalizeBaseUrl(read(CONFIG_KEYS.baseUrl) ?? '') ?? '')
  }
  if (!isUserField(spec, 'baseUrl')) {
    return ''
  }
  return dropLegacyHost(normalizeBaseUrl(read(scopedKey('baseUrl', kind)) ?? '') ?? '')
}

/**
 * 老中转是否还在用：共享地址存在、且不是当前 spec 的官方默认地址。
 *
 * 老用户的中转地址（共享 `chat-demo:base-url`）与模型（共享 `chat-demo:model`）是**一套配置**，
 * 必须一起保留或一起忽略（#339）：
 * - 还在用中转 → 模型继续生效（1.2.3 升级无感的契约，`tests/integration/legacy-config.test.mjs` 锁着）；
 * - 地址已回到官方默认 → 那个模型一定是从别的渠道串过来的残留，不许再参与请求。
 */
export const isLegacyRelayInUse = (kind: ProviderKind): boolean => {
  if (kind !== LEGACY_KIND) {
    return false
  }
  const stored = storedBaseUrl(kind)
  return Boolean(stored) && stored !== getSpec(kind).defaults?.baseUrl
}

/**
 * 已保存的模型：
 * - 锁定渠道（ours）恒为空串：模型只认 spec.defaults
 * - 字段不可编辑的内置渠道（官方 deepseek）：**不读**共享键残留，只有老中转仍在用时才保留旧值（#339）
 * - 自填渠道（anthropic / openai）：读各自的 `chat-demo:model:<渠道>`
 *
 * 守卫顺序很关键：`isUserField` 必须在 legacy 分支**之前**，否则内置渠道永远走不到「不读残留」。
 */
const storedModel = (kind: ProviderKind): string => {
  const spec = getSpec(kind)
  if (spec.locked || !isUserField(spec, 'model')) {
    return kind === LEGACY_KIND && isLegacyRelayInUse(kind)
      ? (read(CONFIG_KEYS.model) ?? '').trim()
      : ''
  }
  return (read(scopedKey('model', kind)) ?? '').trim()
}

/** 迁移专用：老版共享模型键的当前值（1.2.x 遗留；这里是它唯一的读点） */
export const readLegacySharedModel = (): string => (read(CONFIG_KEYS.model) ?? '').trim()

/** 迁移专用：清掉老版共享模型键（等价于用户手工 `removeItem('chat-demo:model')`） */
export const clearLegacySharedModel = (): void => write(CONFIG_KEYS.model, null)

/**
 * 迁移专用：按原样读 / 写任意配置键。
 *
 * localStorage 的访问只发生在 apiConfig.ts（配置层的唯一宿主能力入口）：
 * 迁移模块借这两个口子读写版本号，不要自己去碰 localStorage —— 既保持「存储异常一律吞掉」
 * 的口径统一，也让宿主能力盘点（docs/capabilities/host.md）只多一个调用点而不是一个新文件。
 */
export const readConfigValue = (key: string): string | null => read(key)
export const writeConfigValue = (key: string, value: string | null): void => write(key, value)

/**
 * 迁移专用：清键之后把界面 state 里的模型同步成当前渠道真正生效的值。
 *
 * store 的初值是在模块加载时读进来的，清掉 localStorage 不会自动改它；
 * 不同步的话，「键清了但这一轮还在发旧模型」，看起来像迁移没生效。
 */
export const syncModelFromStorage = (): void => {
  useApiConfig.setState({ model: storedModel(getProviderKind()) })
}

const initialKind = getProviderKind()

/** 已保存的原始值（空串表示没配置过，使用默认值） */
export const useApiConfig = create<ApiConfig>(() => ({
  kind: initialKind,
  apiKey: apiKeyCredential.read(),
  baseUrl: storedBaseUrl(initialKind),
  model: storedModel(initialKind),
}))

/**
 * 当前渠道是不是「内置渠道」（自有渠道）。
 *
 * 判定源只有渠道本身（`chat-demo:provider-kind === 'ours'`，见 providers.ts 的 spec），
 * 不看地址、不看域名——第三方 / 自定义 baseUrl 一律不算，所以这里也不硬编码任何主机。
 * 额度 / 套餐 / 卡密 / 支付记录 / 我的购买这些入口都只在这条渠道下有意义，
 * 组件里一律走这个 hook，别各自再写一份 `kind === 'ours'`。
 * 它是 useApiConfig 的选择器：会话中切渠道时订阅者会跟着重渲染。
 */
export const useIsOursChannel = (): boolean => useApiConfig((state) => state.kind === 'ours')

/** 当前生效的 spec：路径、鉴权头、能力开关都从它取 */
export const getCurrentSpec = (): ProviderSpec => getSpec(getProviderKind())

/**
 * 服务地址：已存的值优先（升级前配过中转的用户保持原样），
 * 其次用当前 spec 的内置默认，最后回落到构建期地址。
 */
const resolveBaseUrl = (): string => {
  const spec = getCurrentSpec()
  if (spec.locked) {
    // 内置锁定渠道（ours）：地址由 spec.defaults 决定，已存值一律不参与
    return spec.defaults?.baseUrl ?? DEFAULT_BASE_URL
  }
  const stored = storedBaseUrl(spec.kind)
  if (stored) {
    return stored
  }
  return spec.defaults?.baseUrl ?? DEFAULT_BASE_URL
}

/** 模型：同上，已存值优先，其次 spec 默认，最后 deepseek-flash */
const resolveModel = (): string => {
  const spec = getCurrentSpec()
  if (spec.locked) {
    // 内置锁定渠道（ours）：模型由 spec.defaults 决定，已存值一律不参与
    return spec.defaults?.model ?? DEFAULT_MODEL
  }
  const stored = storedModel(spec.kind)
  if (stored) {
    return stored
  }
  return spec.defaults?.model ?? DEFAULT_MODEL
}

/**
 * 每次请求都重新读取，切换/修改后立即生效。
 *
 * W4-G：读的是凭据的内存镜像（介质 = SecureStorePort）。迁移没跑完 / 跑失败时镜像为空，
 * `read()` 会回落读旧明文 —— 也就是改动前的行为，所以老用户在第一条消息里就不会「Key 不见了」。
 */
export const getApiKey = (): string => apiKeyCredential.read()
export const getBaseUrl = (): string => resolveBaseUrl()
export const getModel = (): string => resolveModel()

// ------------------------------------------------------------------ Key 身份（Issue #451）

/** 存储里的原始记录（坏数据 → null，见 `parseKeyIdentity`） */
export const getKeyIdentity = (): KeyIdentity | null =>
  parseKeyIdentity(read(CONFIG_KEYS.keyIdentity))

/**
 * 当前这把 Key 的身份视图：`none` = 本机没有它的记录（从没写过 / 存储被清 / 记录是上一把 Key 的）。
 * 界面据此决定「显示两个时间」还是「说一句没有记录」，绝不把上一把 Key 的绑定时间挂到这把上。
 */
export const getCurrentKeyIdentity = (): KeyIdentityView =>
  keyIdentityView(getKeyIdentity(), getApiKey())

/**
 * 记一次「这把 Key 刚刚被确认可用」（Issue #451 第 1 点）。
 *
 * **只在真的拿到成功应答时调**：设置里校验 Key、连通性测试、内置渠道 Key 探测、
 * 重置额度、兑换卡密五处。当前没有 Key → 什么都不写（返回 false）。
 *
 * 为什么不在这里猜测聊天是否成功：那条路径在 `services/chat/*`，不在 #451 允许改动的文件面内，
 * 口径与原因写在 `../invite/keyIdentity.ts` 的文件头。
 */
export const recordKeySuccess = (apiKey?: string, at: number = Date.now()): boolean => {
  const key = (apiKey ?? getApiKey()).trim()
  const next = identityOnSuccess(getKeyIdentity(), key, at)
  if (next === null) {
    return false
  }
  write(CONFIG_KEYS.keyIdentity, serializeKeyIdentity(next))
  return true
}

/**
 * 发送前能不能放行（Issue #451 第 2 点）：`ok` 放行 / `missing` 没填 / `format` 本地就能判死的格式问题。
 *
 * 三态而不是布尔：调用方对前三者的处理不同 ——
 *  - `missing` 走 #374 之前就有的那条路（打开设置、选中「数据管理」）；
 *  - `format` 要**额外说清原因**（含空格 / 换行 / 长度不像一把 Key），因为用户手上明明「有 Key」，
 *    不给他这句话，他只会以为 Key 被删了；
 *  - 两者都**不发请求**，所以拿不到 401 也拿不到上游原文 —— 这条拦截的全部价值就在这里。
 *
 * 判据只有 `isKeyFormatInvalid`（#374 定的口径），本函数不另立一套：
 * 两处判断一旦分叉，就会出现「发送被拦、但失败文案说没问题」这种互相打架的状态。
 */
export type PreSendApiKeyStatus = 'ok' | 'missing' | 'format'

export const checkApiKeyBeforeSend = (): PreSendApiKeyStatus => {
  const apiKey = getApiKey()
  if (apiKey.trim() === '') {
    return 'missing'
  }
  return isKeyFormatInvalid(apiKey) ? 'format' : 'ok'
}

/**
 * 拼接 baseUrl 与 spec 里的路径（#303）。
 *
 * 自填渠道的用户经常把版本段也写进地址（`https://host/v1`），而 spec 的路径同样以 `/v1/...`
 * 开头，天真相加会得到 `/v1/v1/chat/completions`——网关对这条路径只回裸 404
 * （线上取证：`POST /v1/v1/chat/completions → 404 page not found`，而 `/v1/chat/completions`
 * 本身是通的）。所以「路径首段与地址尾段相同」时只保留一份。
 *
 * 只消一次、只消首段：地址里别的路径段（`/openai/v1`）与多段重复不在本函数职责内，
 * 那种地址本身就是用户填错，界面上会表现为可读的 4xx，而不是靠这里猜。
 */
export const joinUrl = (baseUrl: string, path: string): string => {
  if (!path) {
    return baseUrl
  }
  const base = baseUrl.replace(/\/+$/, '')
  if (!path.startsWith('/')) {
    return `${base}/${path}`
  }
  const [first] = path.slice(1).split('/')
  if (first && base.endsWith(`/${first}`)) {
    return `${base}${path.slice(first.length + 1)}`
  }
  return `${base}${path}`
}

/** GET 模型列表：baseUrl + paths.models（官方 /models，Anthropic 兼容 /v1/models） */
export const getModelsUrl = (): string => joinUrl(getBaseUrl(), getCurrentSpec().paths.models)
/** 发消息：baseUrl + paths.messages */
export const getMessagesUrl = (): string => joinUrl(getBaseUrl(), getCurrentSpec().paths.messages)
/** ASR / TTS 等工具接口前缀 */
export const getToolsBaseUrl = (): string => joinUrl(getBaseUrl(), getCurrentSpec().paths.tools)

/**
 * 附件上传地址：当前渠道**真的**有 Files API 时才返回，否则 null。
 *
 * 这一条是 #303 的核心：`null` 表示「这个渠道传不了文件」，调用方必须据此禁用入口/降级，
 * 不允许再拿 messages 前缀拼出 `/v1/chat/completions/files` 这种凭猜测的路径。
 */
export const getFilesUrl = (): string | null => {
  const path = getCurrentSpec().paths.files
  return path ? joinUrl(getBaseUrl(), path) : null
}

/** 当前渠道是否支持附件上传（入口显隐与提示都看它，不再只看 caps.vision） */
export const supportsFileUpload = (): boolean => Boolean(getCurrentSpec().paths.files)

/** 保存渠道并立即生效（路径、鉴权头、输入行、能力入口随之切换）；API Key 保持不动（共用一把） */
export const setProviderKind = (kind: ProviderKind) => {
  const next = isProviderKind(kind) ? kind : DEFAULT_PROVIDER_KIND
  write(CONFIG_KEYS.kind, next)
  // 地址/模型按渠道分开存，切换后要把界面上的已存值换成新渠道的
  useApiConfig.setState({ kind: next, baseUrl: storedBaseUrl(next), model: storedModel(next) })
  recordAction('config_change', 'provider-kind', { result: 'saved', kind: next })
  void captureStateSnapshot('after-config-change')
}

/** 保存 API Key；空值等于清除（回到未配置状态） */
export const setApiKey = (apiKey: string) => {
  const value = apiKey.trim()
  const previous = getApiKey()
  // W4-G：经 SecureStorePort 写（同步镜像 + 异步落地）。介质读不回来时 onResult 会记一条 failed，
  // 明文镜像按介质强弱决定写不写 —— 细节见 `apiKeyCredential` 的注释，别在这里猜。
  apiKeyCredential.write(value)
  useApiConfig.setState({ apiKey: value })
  /**
   * #451：Key 身份记录跟着这次写入走 ——
   *  - 同一把 Key 重复保存：绑定时间**不刷新**（点两次保存不等于换了两次 Key）；
   *  - 换了一把（或清空）：旧记录作废，新记录从这一刻起算、成功时间清空。
   * 放在 `write` 之后：读的 `getKeyIdentity()` 是上一次的原始记录，两者不会互相覆盖。
   */
  const identity = identityOnKeyWrite(getKeyIdentity(), value, Date.now())
  write(CONFIG_KEYS.keyIdentity, identity === null ? null : serializeKeyIdentity(identity))
  // Issue #135：换 Key 等于换账号，cid 是跟着人走的。旧 cid 留着会把新账号的订单挂到上一个
  // 客户名下（付了钱 `/api/orders` 还是查不到，App 一直「等待支付」），所以换号就丢弃，
  // 下次下单重新解析。同一把 Key 重复保存不动缓存，免得每次保存都白丢一次往返。
  if (previous !== value) {
    resetCustomerIdCache()
    cacheCustomerId(null)
  }
  // 只记「有没有 / 多长」，密钥原文绝不进日志
  recordAction('config_change', 'provider-api-key', {
    result: value ? 'saved' : 'cleared',
    present: value.length > 0,
    length: value.length,
  })
}

/** 保存服务地址；非法返回 false 且不写入。空值等于清除（回到内置默认地址） */
export const setBaseUrl = (baseUrl: string): boolean => {
  const spec = getCurrentSpec()
  if (!isUserField(spec, 'baseUrl')) {
    // 内置地址的渠道（deepseek / ours）：写不进去（设置页也不渲染这一行）
    return false
  }
  const key = scopedKey('baseUrl', spec.kind)
  if (!baseUrl.trim()) {
    write(key, null)
    useApiConfig.setState({ baseUrl: '' })
    return true
  }
  const value = normalizeBaseUrl(baseUrl)
  if (!value) {
    recordAction('config_change', 'provider-base-url', { result: 'invalid', reason: 'normalize' })
    return false
  }
  write(key, value)
  useApiConfig.setState({ baseUrl: value })
  recordAction('config_change', 'provider-base-url', { result: 'saved', host: readHost(value) })
  void captureStateSnapshot('after-config-change')
  return true
}

/** 保存模型；空值非法（返回 false），清除请传 null */
export const setModel = (model: string, reset = false): boolean => {
  const spec = getCurrentSpec()
  if (!isUserField(spec, 'model')) {
    // 内置模型的渠道（deepseek / ours）：写不进去（设置页也不渲染这一行）
    return false
  }
  const key = scopedKey('model', spec.kind)
  if (reset) {
    write(key, null)
    useApiConfig.setState({ model: '' })
    return true
  }
  const value = model.trim()
  if (!value) {
    recordAction('config_change', 'provider-model', { result: 'invalid', reason: 'empty' })
    return false
  }
  write(key, value)
  useApiConfig.setState({ model: value })
  recordAction('config_change', 'provider-model', { result: 'saved', model: value })
  void captureStateSnapshot('after-config-change')
  return true
}

// ------------------------------------------------------------------ 凭据存储接线（W4-G）

/** 迁移只跑一次：启动时的自动调用与显式调用共享同一个 Promise，不许互相覆盖 */
let apiKeyMigration: Promise<CredentialMigrationResult> | null = null

/**
 * 一次性迁移：把老用户 localStorage 里的明文 Key 搬进安全存储，成功后清掉明文残留。
 *
 * - **可重入**：重复调用返回同一个结果；迁移逻辑本身也幂等（第二遍是 `hydrated`，不再写、不再清）。
 * - **失败关闭**：任何一步失败都不动旧明文（`getApiKey()` 继续读得到，用户不会丢 Key），
 *   失败分类在结果里，并已由 `apiKeyCredential` 的 onResult 记进诊断。
 * - **对外 API 不变**：调用方照旧同步用 `getApiKey()` / `setApiKey()`，这里只换介质。
 */
export const migrateApiKeyToSecureStore = (): Promise<CredentialMigrationResult> => {
  if (apiKeyMigration === null) {
    apiKeyMigration = apiKeyCredential.migrate().then((result) => {
      /**
       * 迁完把界面 state 同步成介质里的值。store 的初值是模块加载时读的（那时镜像还空、读的是明文），
       * 「上一次启动已经迁完、明文已被清掉」这一档只有在这里能补上 —— 否则界面显示空、请求却带着 Key。
       * 值没变就不 setState：避免每次启动都白通知一轮订阅者。
       */
      const stored = apiKeyCredential.read()
      if (useApiConfig.getState().apiKey !== stored) {
        useApiConfig.setState({ apiKey: stored })
      }
      return result
    })
  }
  return apiKeyMigration
}

/** 等最后一次 Key 写入落地（测试 / 退出前用；失败已在诊断里记过，这里不抛） */
export const flushApiKeyStore = (): Promise<void> => apiKeyCredential.flush()

/** 当前 Key 的存放状态：界面 / 诊断 / 报告据此如实说明「到底强在哪」，不含 Key 原文 */
export const getApiKeyStoreStatus = (): {
  backend: string
  protection: SecureProtection
  mirrorsPlaintext: boolean
  last: CredentialMigrationResult
} => ({
  backend: apiKeyBackend.name,
  protection: apiKeyBackend.protection,
  mirrorsPlaintext: apiKeyCredential.mirrorsPlaintext(),
  last: apiKeyCredential.last(),
})

// 启动即迁移一次：老用户的明文 Key 在这一刻搬进介质、并清掉明文残留。
// 不 await（模块初始化必须同步完成）；失败不抛出，只体现在 getApiKeyStoreStatus().last 与诊断里。
void migrateApiKeyToSecureStore()

