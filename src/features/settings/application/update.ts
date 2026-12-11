/**
 * 写 / 恢复默认一条设置。
 *
 * 两条拒绝：
 * - `owner !== 'settings'` 的键一律拒绝（模型设置归 F04、账户归 F05）。允许写下去，
 *   就会有两份真值，而「两份真值」最终总是变成「界面上两个不同的当前值」。
 * - 恢复默认是**删键**而不是写回缺省值：写回缺省会让「没动过」与「显式等于缺省」再次混在一起。
 */
import { SettingsError, type SettingSpec, type SettingState } from '../domain/settingRecord.js'
import type { SettingsDeps } from '../ports/index.js'

const assertOwned = (spec: Pick<SettingSpec<unknown>, 'key' | 'owner'>): void => {
  if (spec.owner !== 'settings') {
    throw new SettingsError(
      'not-owned',
      `设置 ${spec.key} 归 ${spec.owner} 所有，settings 不得重复保存`
    )
  }
}

export const update = async <T>(
  deps: SettingsDeps,
  spec: SettingSpec<T>,
  value: T
): Promise<SettingState<T>> => {
  assertOwned(spec)
  await deps.store.write(spec.key, spec.codec.encode(value))
  return { status: 'explicit', value }
}

export const restoreDefault = async <T>(
  deps: SettingsDeps,
  spec: SettingSpec<T>
): Promise<SettingState<T>> => {
  assertOwned(spec)
  await deps.store.erase(spec.key)
  return { status: 'default', value: spec.defaultValue }
}
