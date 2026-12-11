/**
 * F10 settings —— 模块唯一公开入口（D01）。
 *
 * 公开能力：`get` / `update` / `restoreDefault` / `resolvePrompt`。
 * 数据归属见 README.md：设置值归本模块；模型设置归 F04、账户归 F05，本模块只拒绝写入，不代存。
 */
export {
  SettingsError,
  jsonCodec,
  type SettingCodec,
  type SettingKey,
  type SettingOwner,
  type SettingSpec,
  type SettingState,
  type SettingsErrorCode,
} from './domain/settingRecord.js'
export type { SettingsDeps, SettingsStorePort } from './ports/index.js'
export { createSettingsFake, type SettingsFake } from './ports/fake.js'
export { get } from './application/get.js'
export { restoreDefault, update } from './application/update.js'
export {
  resolvePrompt,
  type PromptResolution,
  type PromptResolveInput,
} from './application/resolvePrompt.js'
