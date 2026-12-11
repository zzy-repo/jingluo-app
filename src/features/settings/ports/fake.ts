/**
 * 用例用的内存存储端口（**不接生产**）。键值就是原始字符串，和 localStorage 同形，
 * 这样「缺省 ≠ 显式」与「损坏值」两种状态都能在用例里真的构造出来。
 */
import type { SettingKey } from '../domain/settingRecord.js'
import type { SettingsDeps } from './index.js'

export type SettingsFake = {
  readonly deps: SettingsDeps
  /** 直接看/改原始存储：用例据此断言「恢复默认真的删了键」而不是写回缺省值 */
  readonly raw: Map<SettingKey, string>
}

export const createSettingsFake = (seed: readonly (readonly [SettingKey, string])[] = []): SettingsFake => {
  const raw = new Map<SettingKey, string>(seed)
  const deps: SettingsDeps = {
    store: {
      read: async (key) => raw.get(key) ?? null,
      write: async (key, value) => {
        raw.set(key, value)
      },
      erase: async (key) => {
        raw.delete(key)
      },
    },
  }
  return { deps, raw }
}
