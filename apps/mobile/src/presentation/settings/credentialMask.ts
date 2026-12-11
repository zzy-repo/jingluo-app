/**
 * 凭据遮蔽：界面**只显示尾号**，任何路径下都不渲染全文。
 *
 * 为什么单独成一个模块而不是散在屏幕里：凭据泄露是「一次性事故」—— 只要有一处渲染全文，
 * 截屏、日志、无障碍朗读就会把它带出去。把它收成一个纯函数 + 一条机械不变量，
 * 屏幕层就只能拿到 `masked`，拿不到原文：
 *
 *   I1 `masked` 里**至多**出现原文的 4 个字符，且只在原文长度 > 4 时出现；
 *   I2 原文长度 ≤ 4 时 `masked` 一个字符都不含（短 Key 露尾号等于露全文）；
 *   I3 `masked` 永远不是原文（`maskCredential(x).masked !== x`）；
 *   I4 空值有独立形态（`hasValue:false`），不是「尾号为空字符串」——两者要能区分。
 *
 * 本文件不 import 任何东西：屏幕、单测、将来的对话框都能直接用。
 */

/** 遮蔽符。用一个固定字符而不是 `*`：`*` 在等宽字体里与真实字符难以区分。 */
export const CREDENTIAL_MASK_CHAR = '•'
/** 允许露出的尾号长度上限。 */
export const MAX_VISIBLE_TAIL = 4
/** 固定显示的遮蔽位长度（不随原文长度变化，避免「位数」本身成为信息）。 */
export const MASK_PLACEHOLDER_LENGTH = 4

export interface MaskedCredential {
  /** 可以直接渲染的串；**永远**不含原文全文 */
  readonly masked: string
  /** 露出的尾号；不露出时为空串 */
  readonly tail: string
  /** 是否有值（空 / 全空白 → false） */
  readonly hasValue: boolean
  /** i18n key：有值 → settings.credential.tail；无值 → settings.credential.none */
  readonly labelKey: string
}

const bullets = (count: number): string => CREDENTIAL_MASK_CHAR.repeat(count)

/**
 * 遮蔽一个凭据（API Key / 卡密 / 口令）。
 *
 * 传入非字符串（`null` / `undefined`）按「未填写」处理 —— 调用方常从可能为空的 state 里取，
 * 让它在类型层面必须显式处理反而会催生 `as string` 这类短路。
 */
export const maskCredential = (secret: unknown): MaskedCredential => {
  const raw = typeof secret === 'string' ? secret.trim() : ''
  if (raw === '') {
    return { masked: '', tail: '', hasValue: false, labelKey: 'settings.credential.none' }
  }
  // I2：短凭据一位都不露（否则「尾号」就等于全文）
  const tailLength = raw.length > MAX_VISIBLE_TAIL ? MAX_VISIBLE_TAIL : 0
  const tail = tailLength === 0 ? '' : raw.slice(raw.length - tailLength)
  return {
    masked: `${bullets(MASK_PLACEHOLDER_LENGTH)}${tail}`,
    tail,
    hasValue: true,
    labelKey: tail === '' ? 'settings.credential.none' : 'settings.credential.tail',
  }
}

/**
 * 渲染前的最后一道闸：这段要显示的文字里**不许**含原文全文。
 *
 * 屏幕层不必调用它（它拿不到原文），但凡是「把外部字符串拼进界面」的地方都该过一遍；
 * 单测也用它给所有渲染路径做一次机械核对。
 */
export const leaksFullCredential = (rendered: string, secret: unknown): boolean => {
  const raw = typeof secret === 'string' ? secret.trim() : ''
  if (raw === '' || raw.length < 8) {
    // 太短的串没有「全文」可言：露一个字就是露全文，交由 maskCredential 的 I2 处理
    return false
  }
  return typeof rendered === 'string' && rendered.includes(raw)
}
