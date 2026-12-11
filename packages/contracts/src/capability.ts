/**
 * 端口能力探测的统一词汇（C08 / A29：能力缺失必须**明确降级或阻断**，禁止假成功）。
 *
 * 为什么先有这一个文件：W8-16 新增的六个端口（lifecycle / clipboardAudio / checkout /
 * deviceIdentity / appUpdate / dataProtection）都会遇到「这台机器没有这个能力」。如果每个端口
 * 各写一套 `{ ok: false, reason: '...' }`，接上层时就会出现三种口径：有的返回 false、有的返回
 * 空数组、有的悄悄什么都不做。结果就是那句「假成功」——用户点了没反应，界面显示正常。
 *
 * 为什么归 contracts（解耦切片 decouple/w1-lane-a-infra）：本文件是纯词汇表 —— 三个类型、
 * 四个构造器、两个判定，零平台 API、零宿主全局。移动壳（RN）与 Web 壳都要用它判定「这台机器
 * 有没有这个能力」，而它原先住在根 `src/infrastructure/platform/capability.ts`，只能由
 * `apps/mobile` 用相对路径穿透引用。搬到这里之后移动端走 `@jingluo/contracts/capability`，
 * 契约与会把 Web 适配器拖进包体的混合桶（`platform/index.ts`）之间就没有任何路径了。
 * 旧路径保留一行 `export *` 门面，见该文件头注释。
 *
 * 三档语义（本文件是唯一定义处）：
 *   - `available`：能力在，行为按端口合同走；
 *   - `degraded`：能调，但保证变弱（例：Web 端只能提示版本、不能装）。调用方**有义务**把
 *     `detail` 展示给用户，`degraded` 不是「静默可接受」；
 *   - `blocked`：不可用。端口的每次调用都必须抛 {@link CapabilityError}，不得返回占位值。
 *
 * 消费方式固定：端口方法的第一行 `requireCapability(...)`，能力探测用 `capability()`。
 */

/** 三档能力状态 */
export type CapabilityStatus = 'available' | 'degraded' | 'blocked'

/**
 * 原因码（不是文案）。文案由 i18n 层按这个码翻译；这里只写中文 detail 便于日志与排障。
 */
export type CapabilityReason =
  /** 正常 */
  | 'supported'
  /** 宿主/用户拒绝了权限（剪贴板、音频自动播放、支付跳转） */
  | 'permission-denied'
  /** 非安全上下文（http 页面里 navigator.clipboard 为 null） */
  | 'insecure-context'
  /** 原生桥 / 注入的宿主对象没装上（组合根接线缺失） */
  | 'missing-bridge'
  /** 平台不提供（Web 端没有安装包通道、没有 AppState） */
  | 'not-implemented'
  /** 平台策略不允许（发行渠道限制的支付 / 更新途径） */
  | 'unsupported-platform'
  /** 只能提示、不能代为执行（Web 的版本提示） */
  | 'notice-only'

export type Capability = {
  readonly status: CapabilityStatus
  readonly reason: CapabilityReason
  /** 给用户看的一句原因；空串表示无需解释 */
  readonly detail: string
}

/**
 * 能力被阻断时抛这个（而不是返回 undefined / false）。
 *
 * 为什么带 `port` 与 `capability` 两段：上层把错误交给诊断时，一眼能看出「哪个端口、为什么」，
 * 不需要再去猜是哪个调用点失败的。
 */
export class CapabilityError extends Error {
  readonly port: string
  readonly capability: Capability

  constructor(port: string, capability: Capability) {
    const tail = capability.detail === '' ? '' : ` (${capability.detail})`
    super(`${port} is not usable: ${capability.status}/${capability.reason}${tail}`)
    this.name = 'CapabilityError'
    this.port = port
    this.capability = capability
  }
}

export const capabilityAvailable = (detail = ''): Capability => ({
  status: 'available',
  reason: 'supported',
  detail,
})

export const capabilityDegraded = (reason: CapabilityReason, detail: string): Capability => ({
  status: 'degraded',
  reason,
  detail,
})

export const capabilityBlocked = (reason: CapabilityReason, detail: string): Capability => ({
  status: 'blocked',
  reason,
  detail,
})

export const isBlocked = (capability: Capability): boolean => capability.status === 'blocked'

/** 降级也必须被看见：调用方拿到 true 时要把 detail 展示出来，不能当成 available */
export const isDegraded = (capability: Capability): boolean => capability.status === 'degraded'

/** 端口方法的统一第一行：blocked 直接抛，degraded 放行（由调用方负责展示原因） */
export const requireCapability = (port: string, capability: Capability): Capability => {
  if (isBlocked(capability)) {
    throw new CapabilityError(port, capability)
  }
  return capability
}

/** 诊断 / README 用的单行描述（不含用户文案，只是排障口径） */
export const describeCapability = (capability: Capability): string =>
  `${capability.status}:${capability.reason}${capability.detail === '' ? '' : ` — ${capability.detail}`}`
