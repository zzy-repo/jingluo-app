/**
 * F14 更新：**强制更新版本门槛的比较**（纯函数，无框架、无网络、无存储）。
 *
 * 只回答一个问题：「服务端要求的最低版本号（`requiredVersionCode`）是不是高于本机 `versionCode`？」
 *
 * 为什么单拎一个文件：启动闸门（`startupGate.ts`）决定「这一条清单记录是不是 forced」，
 * 但 Shell 最终要不要锁人，还需要一次**独立的数字比较**作为第二道确认。比较若散落在
 * 壳层的 effect 里，就没法被单测钉住，而「误锁死用户」恰恰是这条门禁最贵的事故。
 *
 * 唯一的口径：**宁可放行，也不误锁**。以下任何一种情形都返回 `blocked: false`：
 *   · 本机版本号不是正整数（构建期没注入 / 被改坏）——本机版本读不出来不是「你必须升级」的证据；
 *   · 服务端字段缺失 / null / 非数字 / 非正整数 / NaN / Infinity / 小数 —— 脏数据不许锁人；
 *   · 服务端要求的版本号 ≤ 本机（相等也放行：已经是要求的那一版）。
 * 只有「两边都是合法正整数，且服务端 > 本机」才拦。
 */

/** 比较结论的原因码（界面不展示，给日志与单测断言走的是哪一条）。 */
export type RequiredVersionReason =
  | 'update-required'
  | 'up-to-date'
  | 'required-missing'
  | 'installed-invalid'

export type RequiredVersionVerdict = {
  /** 是否拦截（只有 `update-required` 为 true） */
  readonly blocked: boolean
  readonly reason: RequiredVersionReason
  /** 读得出来的服务端要求版本号；读不出来为 `null` */
  readonly requiredVersionCode: number | null
}

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/**
 * 把服务端下发的原始值收窄成「合法的要求版本号」，认不出来一律 `null`。
 *
 * 接受正整数与「纯十进制数字字符串」（JSON 配置里常见 `"48"`）；
 * 带空格以外的杂质（`"48abc"`、`"4.8"`、`"0x30"`、`""`）一律不认：宁可当缺失放行。
 */
export const parseRequiredVersionCode = (raw: unknown): number | null => {
  if (isPositiveInteger(raw)) {
    return raw
  }
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (/^[0-9]{1,15}$/.test(text)) {
      const parsed = Number(text)
      return isPositiveInteger(parsed) ? parsed : null
    }
  }
  return null
}

/** 版本门槛比较。入参是 `unknown` 是故意的：调用方传的就是未经清洗的原始值。 */
export const evaluateRequiredVersion = (input: {
  readonly installedVersionCode: unknown
  readonly requiredVersionCode: unknown
}): RequiredVersionVerdict => {
  const required = parseRequiredVersionCode(input.requiredVersionCode)
  if (!isPositiveInteger(input.installedVersionCode)) {
    return { blocked: false, reason: 'installed-invalid', requiredVersionCode: required }
  }
  if (required === null) {
    return { blocked: false, reason: 'required-missing', requiredVersionCode: null }
  }
  if (required > input.installedVersionCode) {
    return { blocked: true, reason: 'update-required', requiredVersionCode: required }
  }
  return { blocked: false, reason: 'up-to-date', requiredVersionCode: required }
}

/** 启动闸门给 Shell 的只读投影（与 `ShellReadOnlySnapshot` 同形，这里不 import 以免互相绑类型）。 */
export type GateReadOnlyFacts = {
  readonly readOnly: boolean
  readonly requiredVersionCode: number | null
}

/**
 * 第二道确认：闸门说「forced」之后，再用数字比较核一次。
 *
 * 为什么要核：闸门的判定来自清单里的档位字段，档位与版本号是两个独立字段，
 * 服务端写错其中一个（档位 forced 但版本号 ≤ 本机、或版本号缺失）时，
 * 数字比较不成立就不锁——两处必须同时成立才拦人。
 */
export const confirmForcedUpdate = (input: {
  readonly gate: GateReadOnlyFacts
  readonly installedVersionCode: unknown
}): RequiredVersionVerdict => {
  const verdict = evaluateRequiredVersion({
    installedVersionCode: input.installedVersionCode,
    requiredVersionCode: input.gate.requiredVersionCode,
  })
  if (!input.gate.readOnly) {
    // 闸门本身没判 forced：不管数字怎么比都不拦（档位是「是否强制」的唯一开关）。
    return { ...verdict, blocked: false }
  }
  return verdict
}
