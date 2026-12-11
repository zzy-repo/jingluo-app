/**
 * 读一条设置：返回「值 + 它是显式存的还是取缺省」。
 *
 * 单独一个用例而不是 `store.read(key) ?? defaultValue`，是因为后者会把两种来源压平，
 * 上层就再也回答不了「用户到底有没有动过这一项」。
 */
import type { SettingSpec, SettingState } from '../domain/settingRecord.js'
import type { SettingsDeps } from '../ports/index.js'

export const get = async <T>(deps: SettingsDeps, spec: SettingSpec<T>): Promise<SettingState<T>> => {
  const raw = await deps.store.read(spec.key)
  if (raw === null) {
    return { status: 'default', value: spec.defaultValue }
  }
  const decoded = spec.codec.decode(raw)
  return decoded.ok ? { status: 'explicit', value: decoded.value } : { status: 'corrupt', raw }
}
