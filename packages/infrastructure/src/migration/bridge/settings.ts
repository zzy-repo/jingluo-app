/**
 * W8-12：旧设置键的语义折算。
 *
 * 为什么需要「语义」而不只比原始字符串：`src/services/settings.ts` 的每个读法都是
 * 「显式值合法就用，否则回落缺省」。所以下面两种旧状态**生效语义相同**：
 *   · 键不存在；
 *   · 键存在但值是脏值（例如 `chat-demo:theme-preference = purple`）。
 * 对账如果只比原始值，前者迁移时被写成显式缺省会误报；只比语义，则「显式值被悄悄改成缺省」
 * 这种真丢失会漏报。所以对账**两样都比**：原始条目 (exporter 的 entries) 与语义 (这里的 semantics)。
 *
 * 本函数只做折算，不改写、不回填任何取值。
 */
import { LEGACY_SETTING_VALUES } from './types.js'

/** 语义标记：显式且合法 = `explicit:<值>`；缺省或脏值 = `default`；未登记键 = `raw:<值>`。 */
export const settingsSemantics = (
  entries: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {}
  for (const key of Object.keys(LEGACY_SETTING_VALUES).sort()) {
    const allowed = LEGACY_SETTING_VALUES[key] ?? []
    const raw = Object.hasOwn(entries, key) ? entries[key] : undefined
    out[key] = raw !== undefined && allowed.includes(raw) ? `explicit:${raw}` : 'default'
  }
  // 未登记的键（更新版本的旧壳加的）：不猜语义，原样比较——未知字段按 08 §5.2 第 2 步保留。
  for (const key of Object.keys(entries).sort()) {
    if (Object.hasOwn(LEGACY_SETTING_VALUES, key)) {
      continue
    }
    out[key] = `raw:${entries[key] ?? ''}`
  }
  return out
}

/** 只保留旧设置前缀的键（别的 localStorage 键不归桥接迁移管）。 */
export const settingsEntriesWithPrefix = (
  all: Readonly<Record<string, string>>,
  prefix: string,
): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {}
  for (const key of Object.keys(all).sort()) {
    if (!key.startsWith(prefix)) {
      continue
    }
    out[key] = all[key] ?? ''
  }
  return out
}
