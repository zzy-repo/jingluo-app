/**
 * S02：备份密钥记录的 **SecureStore** 端口适配（设备内密钥由系统安全存储管）。
 *
 * 为什么需要这一层：`packages/infrastructure/src/backup/key-store.ts` 只认三个函数
 * （`read` / `write` / `now`），它**不碰平台**。把「到底存哪」抽成这个适配器之后：
 *   · 生产 = `expo-secure-store`（经 `@jingluo/infrastructure/security/native` 的 `createNativeSecureStore()`
 *     或直接注入 expo 的 `SecureStore` 对象 —— 本文件不 import 它，遵守 MONO-PLATFORM-ISOLATION）；
 *   · 单测 = 内存 Map，不需要真机、不需要权限。
 *
 * 三条口径：
 *   1. **键名固定、带版本**：{@link BACKUP_KEY_STORE_KEY} 里带记录格式的代号，换存储介质时不会
 *      把旧键当成新键读出来（读不到 = missing，那是「本机没备份过」，不是「可以覆盖」）。
 *   2. **写入即可见性不可假定**：`write` 之后不缓存内存副本 —— 每次 `read` 都回存储读，
 *      这样 SecureStore 故障（读失败）不会被我们自己的缓存掩盖成「有记录」。
 *   3. **删除只给显式接口**：`key-store` 的语义是「绝不重建」，所以本适配器**不**对外暴露
 *      「清空」给业务路径；{@link createSecureStoreKeyPorts} 只提供 `read` / `write` / `now`，
 *      额外导出的 `removeStoredKey` 仅供用户主动「退出并清除本机密钥」这种显式动作使用。
 */

import type { BackupKeyStorePorts } from '../../backup/key-store.js'

/**
 * expo-secure-store 的最小形状（只用到这三个方法）。
 *
 * 形状对齐 expo 的 `SecureStore`：`getItemAsync` / `setItemAsync` / `deleteItemAsync`。
 */
export type SecureStoreLike = {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

/** 备份密钥记录的存储键（当前代 = v2；同名键在 SecureStore 里唯一）。 */
export const BACKUP_KEY_STORE_KEY = 'jingluo.backup.keyRef.v2'

/**
 * 上一代（v1）的键名。
 *
 * 为什么单独留一个常量而且**永不删除**：真实装机上已经有按 v1 键写下的密钥记录，直接换键读取
 * 等于「旧密钥读不到 ⇒ 旧备份永久打不开」。迁移只做「复制 + 校验」，v1 一直留着：
 *   · 迁移失败 / 迁移后回滚，旧记录仍然在，旧备份照旧解得开；
 *   · 「v2 是当前口径」与「v1 仍可读」同时成立，两者不冲突。
 */
export const BACKUP_KEY_STORE_KEY_V1 = 'jingluo.backup.keyRef.v1'

export type SecureStoreKeyPortsOptions = {
  readonly store: SecureStoreLike
  /** 存储键（缺省 {@link BACKUP_KEY_STORE_KEY}；单测可换成独立键互不干扰）。 */
  readonly key?: string
  /** 时钟（`createdAt`），缺省 `Date.now`。 */
  readonly now?: () => number
}

/**
 * 把 SecureStore 包成 `key-store.ts` 要的端口。
 *
 * 注意 `read` **不吞异常**：读失败要如实抛给 `createBackupKeyStore`，由它翻成
 * `read-failed`（「暂时读不到」绝不能变成「没有记录 ⇒ 重建一把」）。
 */
export const createSecureStoreKeyPorts = (options: SecureStoreKeyPortsOptions): BackupKeyStorePorts => {
  const key = options.key ?? BACKUP_KEY_STORE_KEY
  const now = options.now ?? (() => Date.now())
  return {
    read: async () => {
      const value = await options.store.getItemAsync(key)
      return value === undefined ? null : value
    },
    write: async (value: string) => {
      if (typeof value !== 'string' || value === '') {
        // 空值是「没有记录」的表示，不该由写入路径制造出来（会把已有记录伪装成空）。
        throw new Error('拒绝写入空密钥记录：空值等于「本机没有密钥」，会掩盖已有记录')
      }
      await options.store.setItemAsync(key, value)
    },
    now,
  }
}

/** 用户主动「退出并清除本机密钥」时才调用（不是业务路径的默认动作）。 */
export const removeStoredKey = async (
  options: Pick<SecureStoreKeyPortsOptions, 'store' | 'key'>,
): Promise<void> => {
  await options.store.deleteItemAsync(options.key ?? BACKUP_KEY_STORE_KEY)
}

// ───────────────────────── v1 → v2 键迁移（S02-3） ─────────────────────────

/**
 * 一条密钥记录从旧键搬到新键的结论。
 *
 * 五态刻意分开：`source-invalid`（v1 坏了 ⇒ 一个字节都不许往 v2 写，否则把损失掩盖成「迁好了」）
 * 与 `failed`（写了但回读不上）是完全不同的两件事，混成一个 `false` 就没法在日志里分辨。
 */
export type BackupKeyStoreMigrationStatus =
  /** 从 v1 复制到 v2，回读校验通过。 */
  | 'migrated'
  /** v2 已经有记录：幂等命中，**一个字节都不写**。 */
  | 'already-migrated'
  /** 两个键都空：这台机器没有密钥记录（不是失败，交给调用方决定是否首次生成）。 */
  | 'absent'
  /** v1 有记录但校验不过：**不写 v2**，v1 原样保留（不许用「迁到新键」掩盖旧记录已坏）。 */
  | 'source-invalid'
  /** 写入或回读校验失败：v1 原样保留（旧记录仍然可用），尽力清掉刚写坏的 v2。 */
  | 'failed'

export type BackupKeyStoreMigrationResult = {
  readonly status: BackupKeyStoreMigrationStatus
  /** 一句话原因（进日志 / 诊断；不含口令、不含盐）。 */
  readonly detail: string
}

/** 记录校验：与**读侧同一套口径**（调用方注入，通常是 `createBackupKeyStore(...).load()`）。 */
export type BackupKeyRecordValidator = (
  record: string,
) => Promise<{ readonly ok: boolean; readonly detail: string }> | { readonly ok: boolean; readonly detail: string }

export type BackupKeyStoreMigrationOptions = {
  readonly store: SecureStoreLike
  /** 源键，缺省 {@link BACKUP_KEY_STORE_KEY_V1}。 */
  readonly legacyKey?: string
  /** 目标键，缺省 {@link BACKUP_KEY_STORE_KEY}。 */
  readonly key?: string
  /** 校验（必填）：校验不过就不许把记录复制到新键去。 */
  readonly validate: BackupKeyRecordValidator
}

const nonEmpty = (value: string | null | undefined): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null

/**
 * 把密钥记录从 v1 键搬到 v2 键。**四条硬口径**：
 *
 *   1. **幂等**：v2 已有非空记录 ⇒ `already-migrated`，一个字节都不写（重复启动不会反复搬）；
 *   2. **先校验、后写**：v1 的记录必须先过读侧同一套校验。坏了 ⇒ `source-invalid`，
 *      **绝不写 v2** —— 把一条坏记录复制到新键，等于把「旧记录坏了」这件事洗成「已经迁好了」；
 *   3. **写后回读校验**：回读与写进去的**逐字相等**才算迁完（SecureStore 写失败被吞掉是很现实的坑）；
 *   4. **v1 不删**：迁移成功后 v1 原样保留（回滚能力）；失败时更不可能删（旧记录就是唯一可用副本）。
 */
export const migrateBackupKeyRecord = async (
  options: BackupKeyStoreMigrationOptions,
): Promise<BackupKeyStoreMigrationResult> => {
  const key = options.key ?? BACKUP_KEY_STORE_KEY
  const legacyKey = options.legacyKey ?? BACKUP_KEY_STORE_KEY_V1
  if (key === legacyKey) {
    return { status: 'failed', detail: `源键与目标键相同（${key}）：这不是迁移，拒绝执行` }
  }

  const existing = nonEmpty(await options.store.getItemAsync(key))
  if (existing !== null) {
    // 幂等命中：不重写、不「顺手再校验一遍旧记录」—— 已经迁过就不再碰两个键。
    return { status: 'already-migrated', detail: `新键 ${key} 已有密钥记录：不重复迁移（旧键 ${legacyKey} 原样保留）` }
  }

  let legacy: string | null
  try {
    legacy = nonEmpty(await options.store.getItemAsync(legacyKey))
  } catch (error) {
    return {
      status: 'failed',
      detail: `读旧键 ${legacyKey} 失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (legacy === null) {
    return { status: 'absent', detail: `旧键 ${legacyKey} 与新键 ${key} 都是空的：本机没有备份密钥记录` }
  }

  // ① 先校验（读侧同一套口径）：坏记录不许搬。
  let checked: { readonly ok: boolean; readonly detail: string }
  try {
    checked = await options.validate(legacy)
  } catch (error) {
    checked = { ok: false, detail: `校验器抛错：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!checked.ok) {
    return {
      status: 'source-invalid',
      detail:
        `旧键 ${legacyKey} 的记录没通过校验（${checked.detail}）：不写新键 ` +
        '（复制一条坏记录到新键，会把「旧记录坏了」洗成「已经迁好了」），旧记录原样保留',
    }
  }

  // ② 写新键 → 回读校验（逐字相等）。
  try {
    await options.store.setItemAsync(key, legacy)
  } catch (error) {
    return {
      status: 'failed',
      detail: `写新键 ${key} 失败：${error instanceof Error ? error.message : String(error)}；旧键 ${legacyKey} 原样保留`,
    }
  }
  let readBack: string | null = null
  try {
    readBack = nonEmpty(await options.store.getItemAsync(key))
  } catch (error) {
    readBack = null
    // 回读抛错同样按「没写成功」处理：不可观察的写入不能算数。
    void error
  }
  if (readBack !== legacy) {
    // 尽力清掉刚写的东西：留着一条读不回来的 v2 会让下一次启动误判「已迁过」。
    try {
      await options.store.deleteItemAsync(key)
    } catch {
      // 清不掉也如实报 failed（下一次启动会看到 v2 存在 ⇒ already-migrated，仍然读得到旧记录）
    }
    return {
      status: 'failed',
      detail: `新键 ${key} 回读与写入不一致（写入即可见性未达成）：旧键 ${legacyKey} 原样保留`,
    }
  }

  return {
    status: 'migrated',
    detail: `密钥记录已从 ${legacyKey} 复制到 ${key}（回读逐字一致；旧键保留以便回滚）`,
  }
}

export type SecureStoreKeyMigrationPorts = BackupKeyStorePorts & {
  /**
   * 执行 v1 → v2 迁移（幂等）。返回迁移结论，**不抛**：调用方据 status 决定是否告警，
   * 读取路径本身不依赖它（v2 缺失时 read 会回退 v1）。
   */
  migrate(): Promise<BackupKeyStoreMigrationResult>
}

export type SecureStoreKeyMigrationPortsOptions = SecureStoreKeyPortsOptions &
  Pick<BackupKeyStoreMigrationOptions, 'legacyKey' | 'validate'>

/**
 * 迁移版密钥存储端口：**读 v2，v2 缺失时回退 v1；写一律写 v2**。
 *
 * 为什么读要回退：装配在「v2 还没写成功」（首次升级、迁移失败、用户清过一部分数据）时仍要能读到
 * 旧密钥 —— 读不到就等于「本机没备份过」，旧备份再也打不开。回退是**只读**行为，不会把坏记录洗白。
 */
export const createMigratingSecureStoreKeyPorts = (
  options: SecureStoreKeyMigrationPortsOptions,
): SecureStoreKeyMigrationPorts => {
  const key = options.key ?? BACKUP_KEY_STORE_KEY
  const legacyKey = options.legacyKey ?? BACKUP_KEY_STORE_KEY_V1
  const now = options.now ?? (() => Date.now())
  return {
    read: async () => {
      const current = nonEmpty(await options.store.getItemAsync(key))
      if (current !== null) {
        return current
      }
      // v2 缺失（还没迁 / 迁移失败 / 旧装机）：回退 v1 —— 旧密钥仍然可用，旧备份照旧解得开。
      return nonEmpty(await options.store.getItemAsync(legacyKey))
    },
    write: async (value: string) => {
      if (typeof value !== 'string' || value === '') {
        throw new Error('拒绝写入空密钥记录：空值等于「本机没有密钥」，会掩盖已有记录')
      }
      await options.store.setItemAsync(key, value)
    },
    now,
    migrate: () =>
      migrateBackupKeyRecord({
        store: options.store,
        legacyKey,
        key,
        validate: options.validate,
      }),
  }
}
