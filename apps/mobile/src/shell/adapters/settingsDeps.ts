/**
 * F13 settings 的真实存储接线（W15-02 子项 A）。
 *
 * 支持两种底层介质：
 *   1. `SqliteDriverPort`（主路径）：读写 W13 schema 的 `settings` 表
 *      （`key` / `value` / `is_default` / `updated_at` / `schema_version`），
 *      `erase(key)` 直接 `DELETE FROM settings WHERE key = ?`（回到缺省，不写回默认值）；
 *   2. `StorageLike`（可选同步键值介质）：供轻量/独立配置场景复用。
 */
import type { SettingKey, SettingsDeps, SettingsStorePort } from '../../../../../src/features/settings/index.js'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import { createSqlExecutor } from './sql.js'
import type { StorageLike } from './storage.js'

const SETTINGS_SCHEMA_VERSION = 1

export const createSqlSettingsStore = (
  driver: SqliteDriverPort,
  now: () => number = Date.now,
): SettingsStorePort => {
  const executor = createSqlExecutor(driver)
  return {
    read: async (key: SettingKey): Promise<string | null> => {
      const rows = await executor.query<{ value: string }>(
        'SELECT value FROM settings WHERE key = ?',
        [key],
      )
      const value = rows[0]?.value
      return typeof value === 'string' ? value : null
    },
    write: async (key: SettingKey, raw: string): Promise<void> => {
      await executor.exec(
        'INSERT OR REPLACE INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
        [key, raw, 0, now(), SETTINGS_SCHEMA_VERSION],
      )
    },
    erase: async (key: SettingKey): Promise<void> => {
      await executor.exec('DELETE FROM settings WHERE key = ?', [key])
    },
  }
}

export const createStorageSettingsStore = (storage: StorageLike): SettingsStorePort => ({
  read: async (key) => storage.getItem(key),
  write: async (key, raw) => {
    storage.setItem(key, raw)
  },
  erase: async (key) => {
    storage.removeItem(key)
  },
})

export type MobileSettingsDepsInput =
  | { readonly driver: SqliteDriverPort; readonly now?: () => number }
  | { readonly storage: StorageLike }

export const createMobileSettingsDeps = (input: MobileSettingsDepsInput): SettingsDeps => {
  if ('driver' in input) {
    return { store: createSqlSettingsStore(input.driver, input.now ?? Date.now) }
  }
  return { store: createStorageSettingsStore(input.storage) }
}
