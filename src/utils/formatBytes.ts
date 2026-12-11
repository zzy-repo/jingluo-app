/**
 * 字节数 → 给人看的短串：全仓唯一的一份分档规则。
 *
 * 为什么收成一份：之前导入限额、写盘空间预判、保护页、附件卡片各写了一套，
 * 规则互不相同，最典型的症状是 5209989120 字节显示成「4969.0 MB」（没有 GB 档）。
 * 单位换算放在最底层的 utils：纯函数、不依赖框架，也不依赖 services / features / presentation，
 * 所以 Web 树和移动端都可以直接引用，不会产生反向依赖。
 *
 * 分档（以 1024 为进率）：
 *   < 1 KB   整数 + B
 *   < 1 MB   KB：不足 10 KB 保留 1 位小数（弱网下「已下载 16KB」这类小数值要看得见），否则取整
 *   < 1 GB   MB：保留 1 位小数
 *   ≥ 1 GB   GB：保留 1 位小数
 *   ≥ 1 TB   TB：保留 1 位小数（保护页原先就有这一档，保留以免回退）
 *
 * 选这套而不是别的副本的规则，是因为它与已有单测钉死的输出一致：
 * 导入超限文案的「205.0MB」「200.0MB」、写盘预判的「10.0 MB」、保护页状态卡的「512.0 MB」
 * 全部是「MB 固定 1 位小数」，KB 档则沿用导入限额那套「不足 10 KB 才带小数」。
 *
 * 进位按「显示出来的值」判断，而不是按原始值：1048575 字节若按原始值落在 KB 档，
 * 取整后会显示成「1024 KB」；这里取整后达到 1024 就进到下一档，显示为「1.0 MB」。
 */

const STEP = 1024

const UNITS = ['KB', 'MB', 'GB', 'TB'] as const

export type ByteSizeOptions = {
  /** 数字与单位之间的分隔，默认一个空格；导入限额的历史文案不带空格（`205.0MB`）。 */
  readonly separator?: string
  /**
   * KB 档的单位写法，默认 `KB`。写盘空间预判的文案一直写 `KiB`（按 1024 换算更准确），
   * 单测也钉着 `1.5 KiB`，所以由调用方选择，而不是在这里统一改掉。
   */
  readonly kiloLabel?: 'KB' | 'KiB'
}

/**
 * 脏值（NaN / 负数 / Infinity）不抛错、也不编造数字：原样回显，让上层的文案去决定怎么说。
 * 需要「读不到就显示破折号」的调用方应在调用前自行判断。
 */
export const formatByteSize = (bytes: number, options: ByteSizeOptions = {}): string => {
  const separator = options.separator ?? ' '
  if (!Number.isFinite(bytes) || bytes < 0) {
    return `${String(bytes)}${separator}B`
  }
  if (bytes < STEP) {
    return `${bytes}${separator}B`
  }
  let value = bytes / STEP
  let tier = 0
  for (;;) {
    // KB 档只有不足 10 才保留小数；其余档位固定 1 位小数。
    const text = value.toFixed(tier === 0 && value >= 10 ? 0 : 1)
    if (Number(text) >= STEP && tier < UNITS.length - 1) {
      value /= STEP
      tier += 1
      continue
    }
    const unit = tier === 0 ? (options.kiloLabel ?? 'KB') : UNITS[tier]
    return `${text}${separator}${unit}`
  }
}
