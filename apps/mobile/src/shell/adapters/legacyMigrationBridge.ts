/**
 * S01-3：**迁移完成标记**（Expo 壳侧适配器）。
 *
 * ## 这个文件现在只剩「这台机器已经迁过」这一件事
 *
 * 这里曾经还有一整套「用 WebView 去旧壳 origin 读旧 IndexedDB」的探测实现：注入脚本
 * （`buildLegacyProbeScript`）、注入前的结构负控（`assertProbeScriptContract`）、宿主能力端口
 * （`WebViewLegacyIdbHost` / `createWebViewLegacyIdbProbeChannel`）、把通道挂到全局注册点的
 * 安装函数，以及只服务它们的那几组常量（旧 origin 与备选、页面消息种类、
 * 旧库名、六类读取范围）。**它们已整套删除**：新包内 WebView 的数据目录与旧 Capacitor 壳未必是同
 * 一份，覆盖安装后照样读不到旧库 —— 那时探出来的 `not-found` 是假结论（把「看不到」说成
 * 「用户没有旧数据」），比「如实说本机没有探测能力」更有害。
 *
 * 删除之后，探测侧只剩端口与它的状态机（`legacyIdbProbe.ts`）：没有通道就
 * `capability()` = blocked、`probe()` = `capability-blocked`，预检据此**拒绝打开新库**——
 * 不建空库、不把「不知道」说成「全新安装」。
 *
 * ## 标记的四条口径（每条都对应一次真实的「旧数据凭空消失」）
 *
 *   1. **只由真实提交过的迁移写出**：{@link createLegacyMigrationMarkerStore} 把「已迁移」写成一条
 *      带版本、带目标 schema 版本、带尝试 id 的提交记录；字段全部来自迁移回执，不是「大概迁过」。
 *   2. **标记独立于探测**：已迁完的用户开机时读这条标记就够
 *      （`bootPorts.openDatabaseAfterLegacyProbe` 据此跳过探测）；标记「不认」时才退回真实探测，
 *      而真实探测现在如实报能力缺失。
 *   3. **读不懂就不认，也不覆盖**：坏标记既不当已迁移，也不许被新记录盖掉 —— 覆盖坏证据等于把
 *      「上次到底迁没迁完」这件事抹掉。
 *   4. **标记与迁移引擎对齐**：`sourceVersion` 必须 ≥ 12、`targetSchemaVersion` 必须 ≥ 本仓库当前目标、
 *      `state` 必须是 `committed`、`verified` 必须是 `true`；任一条不满足 ⇒ invalid（不猜、不补齐）。
 *
 * 本文件零平台依赖（存储口由构造参数注入），Node 单测可直接驱动。
 */

// ───────────────────────── 迁移完成标记 ─────────────────────────

/** 标记记录的 schema 标识（写进 JSON，防「把别的东西当标记用」）。 */
export const LEGACY_MIGRATION_MARKER_SCHEMA = 'jingluo.legacy-migration.marker' as const
/** 当前标记格式版本。**只增不改**：字段语义变了就 bump，旧版本按登记表继续读。 */
export const LEGACY_MIGRATION_MARKER_VERSION = 1
export const LEGACY_MIGRATION_MARKER_VERSIONS: readonly number[] = Object.freeze([1])
/**
 * 本仓库当前的迁移目标 schema 版本（`packages/infrastructure/src/migration/boot/types.ts` 的
 * `TARGET_SCHEMA_VERSION`）。
 *
 * 为什么不 import 它：apps/mobile 的类型 program 只登记了真正用到的
 * `@jingluo/infrastructure/*` 子路径（见 `apps/mobile/tsconfig.json` 的 paths），
 * `migration` 那条没有登记；加一条映射要改别人的文件。所以此处逐字复制，
 * `tests/unit/s01-*.test.mjs` 现场 import 那份常量与本常量**逐字比对**，改一处漏另一处会当场变红。
 */
export const LEGACY_MIGRATION_TARGET_SCHEMA_VERSION = 15
/** 迁移引擎版本（与 `MIGRATION_ENGINE_VERSION` 同口径：引擎语义变了 +1，旧标记随之作废）。 */
export const LEGACY_MIGRATION_ENGINE_VERSION = 1
/** 存储键（SecureStore / 文件 / 键值存储都按它取）。 */
export const LEGACY_MIGRATION_MARKER_KEY = 'jingluo.legacy-migration.marker.v1'

/** 一条「已迁移」标记。字段全部来自真实迁移的回执，不是「大概迁过」。 */
export type LegacyMigrationMarker = {
  readonly schema: typeof LEGACY_MIGRATION_MARKER_SCHEMA
  readonly markerVersion: number
  readonly engineVersion: number
  /** 源 schema 版本（v12–v15）。 */
  readonly sourceVersion: number
  /** 迁移落地的目标 schema 版本（必须 ≥ 本仓库当前目标）。 */
  readonly targetSchemaVersion: number
  /** 提交时刻（ms since epoch，注入时钟）。 */
  readonly completedAt: number
  /** 迁移尝试 id（与 journal 的 attemptId 对得上 ⇒ 可以被复核）。 */
  readonly attemptId: string
  /** 只有真正提交过才允许写这条标记；写死成字面量，让「半迁移即标完成」写不出来。 */
  readonly state: 'committed'
  /** 校验已通过（DS02：没有验证通过的操作前快照不得标完成）。 */
  readonly verified: true
}

export type LegacyMigrationMarkerStatus = 'migrated' | 'absent' | 'invalid' | 'read-failed'

export type LegacyMigrationMarkerRead = {
  readonly status: LegacyMigrationMarkerStatus
  readonly marker?: LegacyMigrationMarker
  /** 一句话原因（进日志；不含用户内容）。 */
  readonly detail: string
}

const isRecordOf = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSafeCountOf = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/**
 * 解析 + 校验一条标记。**每一步都拒，不做字段补齐**：
 *   · 缺 `markerVersion` ⇒ invalid（不是「按 1 处理」）；
 *   · 未登记版本 ⇒ invalid（不猜）；
 *   · `state` 不是 `committed` 或 `verified` 不是 `true` ⇒ invalid（半迁移不许当完成）；
 *   · `targetSchemaVersion` 低于当前目标 ⇒ invalid（迁到 v14 的库不能当作「已迁到 v15」）；
 *   · `sourceVersion` 不是正的整数 ⇒ invalid（不知道从哪个版本迁来的标记不可信）。
 */
export const parseLegacyMigrationMarker = (raw: unknown): LegacyMigrationMarkerRead => {
  if (!isRecordOf(raw)) {
    return { status: 'invalid', detail: '标记不是对象' }
  }
  if (raw['schema'] !== LEGACY_MIGRATION_MARKER_SCHEMA) {
    return { status: 'invalid', detail: `标记 schema 不是 ${LEGACY_MIGRATION_MARKER_SCHEMA}` }
  }
  const markerVersion = raw['markerVersion']
  if (!isSafeCountOf(markerVersion) || !LEGACY_MIGRATION_MARKER_VERSIONS.includes(markerVersion)) {
    return { status: 'invalid', detail: `未登记的标记版本 ${String(markerVersion)}` }
  }
  if (!isSafeCountOf(raw['engineVersion'])) {
    return { status: 'invalid', detail: `标记 engineVersion 不合法：${String(raw['engineVersion'])}` }
  }
  if (raw['state'] !== 'committed') {
    return { status: 'invalid', detail: `标记 state 不是 committed：${String(raw['state'])}` }
  }
  if (raw['verified'] !== true) {
    return { status: 'invalid', detail: '标记没有「校验通过」证据：不许当已完成' }
  }
  const sourceVersion = raw['sourceVersion']
  if (!isSafeCountOf(sourceVersion) || sourceVersion < 12) {
    return { status: 'invalid', detail: `标记 sourceVersion 不合法：${String(sourceVersion)}` }
  }
  const targetSchemaVersion = raw['targetSchemaVersion']
  if (!isSafeCountOf(targetSchemaVersion)) {
    return { status: 'invalid', detail: `标记 targetSchemaVersion 不合法：${String(targetSchemaVersion)}` }
  }
  if (targetSchemaVersion < LEGACY_MIGRATION_TARGET_SCHEMA_VERSION) {
    return {
      status: 'invalid',
      detail:
        `标记只迁到 v${targetSchemaVersion}，低于当前目标 v${LEGACY_MIGRATION_TARGET_SCHEMA_VERSION}：` +
        '不能当成「已经迁到当前结构」',
    }
  }
  if (!isSafeCountOf(raw['completedAt'])) {
    return { status: 'invalid', detail: `标记 completedAt 不合法：${String(raw['completedAt'])}` }
  }
  const attemptId = raw['attemptId']
  if (typeof attemptId !== 'string' || attemptId === '') {
    return { status: 'invalid', detail: '标记缺 attemptId：无法与 journal 复核' }
  }
  return {
    status: 'migrated',
    detail: `已迁移：v${sourceVersion} → v${targetSchemaVersion}（${attemptId}）`,
    marker: {
      schema: LEGACY_MIGRATION_MARKER_SCHEMA,
      markerVersion,
      engineVersion: raw['engineVersion'],
      sourceVersion,
      targetSchemaVersion,
      completedAt: raw['completedAt'],
      attemptId,
      state: 'committed',
      verified: true,
    },
  }
}

/** 标记存储（生产 = SecureStore 键值口 / 文件；单测 = 内存）。 */
export type LegacyMigrationMarkerPorts = {
  readonly read: () => Promise<string | null>
  readonly write: (value: string) => Promise<void>
  readonly remove?: () => Promise<void>
  readonly now: () => number
}

export type LegacyMigrationMarkerCommitInput = {
  readonly sourceVersion: number
  readonly targetSchemaVersion: number
  readonly attemptId: string
}

export type LegacyMigrationMarkerStore = {
  /** 只读加载。空 ⇒ absent；坏 ⇒ invalid；读不出来 ⇒ read-failed。**绝不写**。 */
  read(): Promise<LegacyMigrationMarkerRead>
  /**
   * 提交一条「已迁移」标记。已有可读标记 ⇒ 拒绝覆盖；已有**坏**标记 ⇒ 同样拒绝
   * （覆盖坏证据 = 把「上次到底迁没迁完」这件事抹掉）。
   */
  commit(input: LegacyMigrationMarkerCommitInput): Promise<LegacyMigrationMarkerRead>
  /** 清掉标记（只在破坏性演练 / 换账号重置时用；生产路径不该调它）。 */
  clear(): Promise<void>
}

export const createLegacyMigrationMarkerStore = (
  ports: LegacyMigrationMarkerPorts,
): LegacyMigrationMarkerStore => {
  const read = async (): Promise<LegacyMigrationMarkerRead> => {
    let raw: string | null
    try {
      raw = await ports.read()
    } catch (error) {
      return {
        status: 'read-failed',
        detail: `读迁移标记失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (raw === null || raw === undefined || raw.trim() === '') {
      return { status: 'absent', detail: '存储里没有迁移完成标记（可能从未迁移过）' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return { status: 'invalid', detail: '迁移标记的 JSON 解不开（保留原值，不覆盖）' }
    }
    return parseLegacyMigrationMarker(parsed)
  }

  const commit = async (input: LegacyMigrationMarkerCommitInput): Promise<LegacyMigrationMarkerRead> => {
    const existing = await read()
    if (existing.status === 'migrated') {
      return { status: 'invalid', detail: '存储里已有迁移完成标记：拒绝覆盖（覆盖会让「迁过」变得不可复核）' }
    }
    if (existing.status === 'invalid' || existing.status === 'read-failed') {
      return existing
    }
    const marker: LegacyMigrationMarker = {
      schema: LEGACY_MIGRATION_MARKER_SCHEMA,
      markerVersion: LEGACY_MIGRATION_MARKER_VERSION,
      engineVersion: LEGACY_MIGRATION_ENGINE_VERSION,
      sourceVersion: input.sourceVersion,
      targetSchemaVersion: input.targetSchemaVersion,
      completedAt: ports.now(),
      attemptId: input.attemptId,
      state: 'committed',
      verified: true,
    }
    const checked = parseLegacyMigrationMarker(marker)
    if (checked.status !== 'migrated') {
      return checked
    }
    await ports.write(JSON.stringify(marker))
    return checked
  }

  const clear = async (): Promise<void> => {
    if (ports.remove === undefined) {
      await ports.write('')
      return
    }
    await ports.remove()
  }

  return { read, commit, clear }
}
