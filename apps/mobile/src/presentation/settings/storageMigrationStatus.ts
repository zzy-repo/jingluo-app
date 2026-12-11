/**
 * 存储与迁移状态的展示层（子项 C）：数据库版本 / 上次迁移结果 / 存储被阻止 / 版本过新 / 只读横幅。
 *
 * 这一层存在的理由：这三类事实（F15 四分类、W13-06 的 `readOnlyMode`、`FilePort` 落盘失败）
 * 分别由不同模块给出，而**用户看到的必须是同一句话口径**。散在屏幕里就会出现
 * 「一处说『空间不足』另一处说『存储被占用』」这种自相矛盾的提示。
 *
 * 三条口径（每条都有对应用例）：
 *   C1 迁移结果只有三种说法：成功 / 失败（带原因代码）/ 未执行。读不到事实就说「读不到」，
 *      不许把「没读到」演成「成功」或「失败」。
 *   C2 `StorageBlockedError` 与「版本过新」必须给**可操作**的动作（关别的标签页 / 重启；
 *      升级 App），并且都要明说「数据没有丢失」—— 这两种情况下用户最常做的错事是卸载重装。
 *   C3 只读模式（强制更新）生效时，顶部横幅必须是「需更新后才能继续发送」，而不是「出错了」。
 *
 * 纯数据 + 纯函数：时间由调用方给（本文件不读 Date），因此可在 node:test 里逐条断言。
 */

/** 上次迁移的结局。`running` = 开始了但没有写下结局（启动时被关掉），`none` = 从未执行。 */
export type MigrationOutcome = 'succeeded' | 'failed' | 'running' | 'none'

export interface MigrationFact {
  readonly outcome: MigrationOutcome
  /** 失败原因代码（`FAILURE_CODES` 之一）；非失败态为 null */
  readonly code: string | null
  /** 结局写入时刻（毫秒）；读不到为 null */
  readonly atMs: number | null
}

/** 存储写入被拒绝的两种情形。`none` = 没有被拒。 */
export type StorageBlockKind = 'none' | 'blocked' | 'version-too-new'

export interface StorageFacts {
  /** 当前数据库版本；读不到（还没打开过库 / 迁移失败）为 null */
  readonly dbVersion: number | null
  /** 目标版本（构建常量 `TARGET_SCHEMA_VERSION`） */
  readonly targetVersion: number
  /** 上次迁移；读不到 journal 为 null */
  readonly lastMigration: MigrationFact | null
  readonly block: StorageBlockKind
}

/** 只读模式的输入，形状直接取自 `src/features/updates/readOnlyMode.ts` 的窄投影。 */
export interface ReadOnlyFacts {
  readonly readOnly: boolean
  readonly reason: 'forced-update' | null
  readonly requiredVersionCode: number | null
}

export type StorageTone = 'ok' | 'warning' | 'danger'

export interface StorageRowView {
  readonly id: 'dbVersion' | 'targetVersion' | 'lastMigration'
  readonly labelKey: string
  /** i18n key（`dbVersion` 读不到时是 settings.storage.version.unknown） */
  readonly valueKey: string
  /** 直接可渲染的数字（读不到为 null，屏幕据此显示 valueKey 的文案） */
  readonly valueText: string | null
  /** 迁移失败的原因代码（只作为**附带信息**展示，不当成一句话） */
  readonly detailText: string | null
  readonly tone: StorageTone
}

export interface StorageBlockHint {
  readonly kind: 'blocked' | 'version-too-new'
  readonly titleKey: string
  readonly bodyKey: string
  /** 永远为 true：这两个分支都只是拒绝写入 */
  readonly dataNotLostKey: string
}

export interface ReadOnlyBanner {
  readonly visible: boolean
  readonly bannerKey: string
  readonly requiredVersionKey: string | null
  readonly requiredVersionCode: number | null
}

export interface StorageStatusView {
  readonly rows: readonly StorageRowView[]
  readonly block: StorageBlockHint | null
  readonly readOnly: ReadOnlyBanner
  /** 存储被阻止 / 版本过新时为 true：屏幕要把它排在所有区块之前 */
  readonly needsAttention: boolean
}

const outcomeKey = (outcome: MigrationOutcome): string => {
  switch (outcome) {
    case 'succeeded':
      return 'settings.storage.migration.succeeded'
    case 'failed':
      return 'settings.storage.migration.failed'
    case 'running':
      return 'settings.storage.migration.running'
    case 'none':
    default:
      return 'settings.storage.migration.none'
  }
}

const migrationRow = (fact: MigrationFact | null): StorageRowView => {
  if (fact === null) {
    // C1：读不到就是读不到。既不算成功也不算失败（`none` 的文案是「未执行」，那是另一件事）。
    return {
      id: 'lastMigration',
      labelKey: 'settings.storage.row.lastMigration',
      valueKey: 'settings.storage.version.unknown',
      valueText: null,
      detailText: null,
      tone: 'warning',
    }
  }
  const failed = fact.outcome === 'failed'
  const interrupted = fact.outcome === 'running'
  return {
    id: 'lastMigration',
    labelKey: 'settings.storage.row.lastMigration',
    valueKey: outcomeKey(fact.outcome),
    valueText: null,
    detailText: failed && fact.code !== null ? fact.code : null,
    tone: failed ? 'danger' : interrupted ? 'warning' : 'ok',
  }
}

export const buildStorageStatus = (facts: StorageFacts, readOnly: ReadOnlyFacts): StorageStatusView => {
  const dbVersionKnown = typeof facts.dbVersion === 'number' && Number.isFinite(facts.dbVersion)
  const rows: StorageRowView[] = [
    {
      id: 'dbVersion',
      labelKey: 'settings.storage.row.dbVersion',
      valueKey: dbVersionKnown ? 'settings.storage.row.dbVersion' : 'settings.storage.version.unknown',
      valueText: dbVersionKnown ? String(facts.dbVersion) : null,
      detailText: null,
      tone: dbVersionKnown ? 'ok' : 'warning',
    },
    {
      id: 'targetVersion',
      labelKey: 'settings.storage.row.targetVersion',
      valueKey: 'settings.storage.row.targetVersion',
      valueText: String(facts.targetVersion),
      detailText: null,
      tone: 'ok',
    },
    migrationRow(facts.lastMigration),
  ]

  const block: StorageBlockHint | null =
    facts.block === 'blocked'
      ? {
          kind: 'blocked',
          titleKey: 'settings.storage.blocked.title',
          bodyKey: 'settings.storage.blocked.body',
          dataNotLostKey: 'settings.storage.dataNotLost',
        }
      : facts.block === 'version-too-new'
        ? {
            kind: 'version-too-new',
            titleKey: 'settings.storage.versionTooNew.title',
            bodyKey: 'settings.storage.versionTooNew.body',
            dataNotLostKey: 'settings.storage.dataNotLost',
          }
        : null

  const readOnlyVisible = readOnly.readOnly === true
  return {
    rows,
    block,
    readOnly: {
      visible: readOnlyVisible,
      bannerKey: 'settings.storage.readOnly.banner',
      requiredVersionKey: readOnlyVisible ? 'settings.storage.readOnly.requiredVersion' : null,
      requiredVersionCode: readOnlyVisible ? readOnly.requiredVersionCode : null,
    },
    needsAttention: block !== null,
  }
}

/** 便捷入口：未提供事实时用「如实未知」的缺省值（不是零值、不是成功）。 */
export const unknownStorageFacts = (targetVersion: number): StorageFacts => ({
  dbVersion: null,
  targetVersion,
  lastMigration: null,
  block: 'none',
})

export const noReadOnly = (): ReadOnlyFacts => ({ readOnly: false, reason: null, requiredVersionCode: null })
