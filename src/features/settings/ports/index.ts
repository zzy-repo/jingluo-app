/**
 * F10 的存储端口：**只做键值读写，不管语义**。
 *
 * 生产实现是 localStorage 那一条线（`src/services/settings.ts` 的 zustand store 之后会接线），
 * 端口这一侧不 import 它 —— features 不能反向依赖 services（§2.2）。
 * 端口只有 read / write / erase 三个动作，没有「清空全部」：settings 不该有能力清掉别人的键。
 */
import type { SettingKey } from '../domain/settingRecord.js'

export type SettingsStorePort = {
  read(key: SettingKey): Promise<string | null>
  write(key: SettingKey, raw: string): Promise<void>
  /** 删掉显式值 = 回到缺省。这是「恢复默认」的唯一实现，不需要把缺省值写回存储 */
  erase(key: SettingKey): Promise<void>
}

export type SettingsDeps = {
  readonly store: SettingsStorePort
}
