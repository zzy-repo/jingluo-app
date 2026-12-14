/**
 * 设置页的「维护类副作用」控制器（Issue #21 第 5 条）。
 *
 * ## 为什么要从 `app/(main)/settings.tsx` 搬出来
 *
 */
import { useEffect, useMemo, useState } from 'react'

import { boot } from '@jingluo/infrastructure/migration'
import { MODEL_CREDENTIAL_KEY_PREFIX } from '../../shell/adapters/modelsDeps.js'
import type { DangerousActionHandlers } from './settingsRuntime.js'
import { attachSettingsPersistence, themePersistenceForPlatform, type SettingsPreferencePort } from './settingsStore.js'
import type { StorageFacts } from './storageMigrationStatus.js'
import { unknownStorageFacts } from './storageMigrationStatus.js'

const { readJournal, TARGET_SCHEMA_VERSION } = boot

/** 迁移 journal 的文本存储。 */
type JournalStoreLike = Parameters<typeof readJournal>[0]

type SecureStoreLike = {
  keys(): Promise<readonly string[]>
  remove(key: string): Promise<void>
}

/** 容器里本文件用到的那些端口 / 用例（鸭子类型：presentation 不 import 壳的具体类型） */
type ContainerLike = {
  readonly platform?: unknown
  readonly ports?: {
    readonly journalStore?: JournalStoreLike
    readonly readDatabaseVersion?: () => Promise<number | null>
    readonly secureStore?: SecureStoreLike
    readonly features?: {
      readonly settings?: { readonly store?: SettingsPreferencePort } | null
      readonly models?: {
        readonly catalog?: { list(): Promise<readonly { readonly sourceId: string }[]> }
        readonly credentials?: { erase(sourceId: string): Promise<void> }
      } | null
    } | null
  } | null
  readonly features?: {
    readonly accounts?: { readonly service?: { setModelKey(key: string | null): Promise<unknown> } } | null
  } | null
}

const asContainer = (value: unknown): ContainerLike | null =>
  typeof value === 'object' && value !== null ? (value as ContainerLike) : null

/**
 * 从迁移 journal + `PRAGMA user_version` 读出「数据库版本 / 上次迁移」两项事实。
 *
 * 为什么读 journal 而不是 SQL：容器暴露的是 `ports.journalStore`（迁移 journal 的文本存储），
 * 没有 SQLite driver 句柄；而 `schema_tables.schema_version` 是**每表**版本（当前全为 1），
 * 本来也不能当库级版本用（见 `infrastructure/storage/sqlite/expoSqliteDriver.ts` 的注释）。
 * journal 每次尝试都记 `fromVersion → toVersion`，所以：
 *   · dbVersion     = 最近一次**成功**尝试的 `toVersion`（没有成功记录就如实 null）
 *   · lastMigration = 最后一条尝试的 outcome / 失败码 / 结束时刻
 * journal 读不懂（corrupt）或读失败一律返回 null：调用方继续显示「读不到」，绝不编数字。
 */
export const readStorageFacts = async (container: unknown): Promise<StorageFacts | null> => {
  const ports = asContainer(container)?.ports
  const store = ports?.journalStore
  if (store === undefined) {
    return null
  }
  /**
   * 库里真值优先：`PRAGMA user_version` 才是「现在这个库是第几版」。
   * journal 只记本机跑过哪些迁移，新建库根本没 journal —— 旧实现拿它当唯一来源，
   * 于是新装/新建库永远显示「读不到（升级 App 后重试）」，把正常状态说成了故障。
   */
  const readDatabaseVersion = ports?.readDatabaseVersion
  const versionRead = readDatabaseVersion === undefined ? null : await readDatabaseVersion()
  const read = await readJournal(store)
  if (read.kind === 'corrupt') {
    return null
  }
  if (read.kind === 'absent') {
    // journal 不存在 = 从未执行过迁移（「未执行」是事实，和「读不到」不是一回事）
    return {
      dbVersion: versionRead,
      targetVersion: TARGET_SCHEMA_VERSION,
      lastMigration: { outcome: 'none', code: null, atMs: null },
      block: 'none',
    }
  }
  const entries = read.journal.entries
  let dbVersion: number | null = versionRead
  for (const entry of entries) {
    if (entry.outcome === 'succeeded') {
      dbVersion = versionRead ?? entry.toVersion
    }
  }
  const last = entries.length === 0 ? undefined : entries[entries.length - 1]
  return {
    dbVersion,
    targetVersion: TARGET_SCHEMA_VERSION,
    lastMigration:
      last === undefined
        ? null
        : {
            outcome: last.outcome,
            code: last.failure === undefined ? null : last.failure.code,
            atMs: last.endedAt === undefined ? null : last.endedAt,
          },
    block: 'none',
  }
}

/**
 * 存储事实的 React 绑定：先给「如实未知」的占位，读到真值再替换。
 * 读不到（无 journal / corrupt / 抛错）**保留占位**，不写「0 版」这种假结论。
 */
export const useSettingsStorageFacts = (container: unknown, enabled = true): StorageFacts => {
  const [facts, setFacts] = useState<StorageFacts>(() => unknownStorageFacts(TARGET_SCHEMA_VERSION))

  useEffect(() => {
    if (!enabled) return undefined
    let cancelled = false
    const load = async (): Promise<void> => {
      const next = await readStorageFacts(container)
      if (!cancelled && next !== null) {
        setFacts(next)
      }
    }
    void load().catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [container, enabled])

  return facts
}

const FALLBACK_DEFAULT_MODEL_SOURCES = [
  'deepseek',
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'siliconflow',
  'jingluo',
] as const

export const createSettingsDangerousHandlers = (input: {
  readonly container: unknown
  readonly resetPreferences: () => void | Promise<void>
}): DangerousActionHandlers => {
  const container = asContainer(input.container)

  return {
    resetPreferences: input.resetPreferences,
    /**
     * 重置模型 Key —— 真正在用的凭据有两处，两处都要清，否则「点了重置，Key 还在」：
     *   ① models 的 `CredentialsPort`：安全存储键 `jingluo.models.credential.<sourceId>`；
     *   ② 账号服务的模型 Key 槽：`features.accounts.service.setModelKey(null)`。
     */
    resetKey: async () => {
      const secureStore = container?.ports?.secureStore
      if (secureStore === undefined) {
        // 失败关闭：读不到安全存储就说失败，不假装清掉了
        throw new Error('安全存储未装配，无法清除模型 Key')
      }
      let keys: readonly string[] | null = null
      try {
        keys = await secureStore.keys()
      } catch {
        keys = null
      }
      if (keys !== null) {
        for (const key of keys) {
          if (key.startsWith(MODEL_CREDENTIAL_KEY_PREFIX)) {
            await secureStore.remove(key)
          }
        }
      } else {
        for (const sourceId of FALLBACK_DEFAULT_MODEL_SOURCES) {
          await secureStore.remove(`${MODEL_CREDENTIAL_KEY_PREFIX}${sourceId}`).catch(() => undefined)
        }
      }
      const models = container?.ports?.features?.models
      if (models !== undefined && models !== null) {
        const sources = (await models.catalog?.list()) ?? []
        for (const source of sources) {
          await models.credentials?.erase(source.sourceId)
        }
      }
      try {
        await container?.features?.accounts?.service?.setModelKey(null)
      } catch {
        // 没有登录态 → 没有账号槽可清
      }
    },
  }
}

/** 便捷 hook：把上面两件事一次装好（路由文件里只写一行） */
export const useSettingsMaintenance = (input: {
  readonly container: unknown
  readonly resetPreferences: () => void | Promise<void>
}): {
  readonly storageFacts: StorageFacts
  readonly handlers: DangerousActionHandlers
} => {
  const storageFacts = useSettingsStorageFacts(input.container)
  const handlers = useMemo(
    () => createSettingsDangerousHandlers({ container: input.container, resetPreferences: input.resetPreferences }),
    [input.container, input.resetPreferences],
  )
  return { storageFacts, handlers }
}

/**
 * 偏好落盘的接线（原先在 `app/(main)/settings.tsx` 里直接取
 * `runtime.container?.ports.features.settings.store`，那是 UI-ROUTE-NO-STORE 的最后一条命中）。
 *
 * `attachSettingsPersistence` 幂等：每个子页挂载都会调一次，但只订阅一次、只读回一次；
 * 端口未装配时它直接返回，偏好仍是进程内单例（跨路由共享成立，跨冷启动不落盘）。
 */
export const useSettingsPersistence = (container: unknown): void => {
  const host = asContainer(container)
  const port = host?.ports?.features?.settings?.store
  const mode = themePersistenceForPlatform(host?.platform)
  useEffect(() => {
    void attachSettingsPersistence(port, mode).catch(() => undefined)
  }, [port, mode])
}
