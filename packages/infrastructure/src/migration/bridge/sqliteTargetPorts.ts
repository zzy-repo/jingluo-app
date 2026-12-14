/**
 * D 线：`TargetMergeProbePort` / `TargetReadBackPort` 的**真库实现**（落在 `SqliteDriverPort` 上）。
 *
 * ## 为什么必须有这一份
 *
 * `nativePorts.ts` 只给了两个端口的**合同**，`mergedApply.ts` / `readBack.ts` 只认合同；
 * 在本次改动之前，合同只有用例里的手写替身（`tests/helpers/native-migration-env.mjs` 里那 30 行），
 * 于是「合并判定」和「读回校验」在真机上**没有任何可注入的实现** —— 接入方只能自己再写一遍，
 * 而自己写的那一遍会与 `merge.ts` / `readBack.ts` 的口径悄悄分叉（症状：每次启动复制一份旧数据）。
 *
 * ## 三条硬口径（与 `nativePorts.ts` 的注释逐条对应）
 *
 *  1. **一律走仓储读路径**：会话用 `repository.loadSession`（hydrate 后的整份对象，`blocks` / `files`
 *     已按 ordinal 拼回原位），原件用 `repository.loadFile`（`file_objects` 的字节 / 内容寻址仓）。
 *     实现**不写任何 `SELECT * FROM sessions`** —— 直读表会把「payload 是否原样往返」「块有没有拼回去」
 *     这些迁移最该被证伪的事跳过。
 *  2. **查不出来必须抛**：`loadSession` / `loadFile` 抛错就往外抛，**绝不**「读失败 → 当成目标库没有这条」。
 *     后者会让冲突判定退化成「全部当新数据插入」，同一个 id 的两份不同内容互相覆盖。
 *  3. **墓碑按 scope 读**：`deletion_tombstones` 的主键是 `(scope_id, kind, object_id)`，
 *     复用 `storage/tombstone` 的 `readForScope`（它同时给 `scopeErased` 与 `sessionIds`，
 *     并且逐条重校验行形状）。没有 scope 的墓碑不是「全局删除」，所以 `scopeId` 是必填参数。
 *
 * ## 为什么是「按批问」而不是「逐条问」
 *
 * 两个端口都是「给我一批 id，回答这批里哪些已经存在」。逐条实现的 SQL 往返次数随条目数**线性**增长
 * （会话：每个 id 一次 `SELECT … FROM sessions WHERE id = ?`，命中的还要再 hydrate；
 * 附件：每个 id 一次 `SELECT storage_path…`，字节口径再来一次，落空时还要补一次存在性查询），
 * 导入几千条小会话 / 小附件时这就是主要开销。现在的口径：
 *
 *  · **去重 → 分批 → 一次问一批**（批大小 {@link SQLITE_ID_BATCH_LIMIT}，理由写在那里）；
 *    一批一条 SQL，只碰主键索引，不搬 `payload` / `bytes`；
 *  · 会话**只批量问存在性**，命中的那些才走 `repository.loadSession` 做全量 hydrate
 *    —— 读路径仍然是仓储那一条，`merge` 拿到的仍然是内容而不是摘要；
 *  · 附件先批量拿「存在性 + `storage_path` + 登记 sha256 / 长度」（这些正好是判口径所需的全部列），
 *    `bytes` 口径下兼容窗口的行再**一次性**取字节，不再「先查行、再查字节、失败再查行」；
 *    那一次取字节会**顺带再读一遍** `storage_path` / `sha256` / `byte_length`：两次查询之间内容仓迁移
 *    真把原件搬走了，端口就按旧实现（`readFileObjectBytes`）的结论收场，而不是拿 0 字节占位算出一个假摘要；
 *  · **失败面不变**：批量查询抛 = 整批抛（不会被吞成「目标库没有」）；空 id / 非法 id 仍然先拒绝。
 *
 * 与旧实现唯一的**能力面**差异：本端口假定注入的 `repository` 与 `driver` 读的是**同一个库**
 * （装配层 `sqliteHost.ts` 一直是这么给的）。存在性由 `driver` 判、内容由 `repository` 给，
 * 两条读的是同一个主库时，命中集合与「逐个 `loadSession !== undefined`」逐条相等
 * （对拍用例：`tests/unit/target-batching-parity.test.mjs`）。
 *
 * ## 原件摘要为什么默认按**字节**现算
 *
 * `existingFileDigests` 的合同是「原件**字节**摘要」。`file_objects.sha256` 是登记值：写入时校过一次，
 * 但读路径真正能证明「这份字节还是那份字节」的只有重新算一遍。一次迁移只问账目里的那几十/几百个 id，
 * 多算一遍换「不会把被换过的原件判成一致」，值得。需要省 IO 的宿主可以显式改成 `'column'`
 * （口径差异写在 {@link SqliteFileDigestSource} 上，不是静默切换）。
 */
import { prepareCached } from '../../storage/sqlite/batchStatements.js'
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import {
  createSqliteSessionRepository,
  readFileObjectBytes,
  StorageIntegrityError,
  type ContentStoreBinding,
} from '../../storage/sqlite/repository.js'
import { createSqliteTombstoneRepository } from '../../storage/tombstone/sqliteTombstoneRepository.js'
import { webCryptoSha256 } from '../canonical.js'
import type { MergeChecksum } from './merge.js'
import type { TargetMergeProbePort, TargetReadBackPort } from './nativePorts.js'
import { createRepositoryReadBackPort } from './readBack.js'
import {
  selectExistingSessionIds,
  selectFileObjectBytes,
  selectFileObjectEntries,
  uniqueIdsOrThrow,
  type FileObjectProbeEntry,
} from './sqliteBatching.js'

/**
 * 读路径仓储的最小形状。
 *
 * 真实现是 `createSqliteSessionRepository(driver, options)`；用例可以换成任意同形对象
 * （例如「第 3 条会话读不出来」的负控），本模块只依赖这三个方法，不依赖具体实现类型。
 */
export type SqliteReadRepository = {
  readonly loadSession: (id: string) => Promise<unknown | undefined>
  readonly loadSessionsBatch?: (ids: readonly string[]) => Promise<ReadonlyMap<string, unknown>>
  readonly loadSessionSummaries?: () => Promise<readonly unknown[]>
  readonly loadFile: (id: string) => Promise<unknown | undefined>
}

/** 两个端口共用的构造参数（同一份仓储 = 同一份读路径口径）。 */
export type SqliteTargetPortsOptions = {
  /** 写 `created_at` 之类用不到，但仓储的 `now` 要一致，透传即可。 */
  readonly now?: () => number
  /** 仓储算摘要用（`file_objects.sha256` 就是它算的）。 */
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  /**
   * 内容寻址原件仓的绑定（P0-02）。不注入 = 兼容窗口老路径（原件字节在 `file_objects.bytes` 列）。
   * 生产装配**必须**传与 `features.attachments` / 会话仓储同一份绑定，否则「已迁到仓」的原件
   * 读回来会走 `bytes` 占位（0 字节），摘要核对当场失败 —— 那是显式失败，不是静默降级。
   */
  readonly objects?: ContentStoreBinding
  /** 复用调用方已经建好的仓储；不给就按 `driver` + 上面三项自己建一个。 */
  readonly repository?: SqliteReadRepository
}

/** 原件摘要的两种口径（**不是**同一个东西，所以必须显式选）。 */
export type SqliteFileDigestSource =
  /** 默认：走 `loadFile` 读出字节，现算 sha256（合同原文口径；多一次 IO，换来「字节真没被换过」）。 */
  | 'bytes'
  /** 只读 `file_objects.sha256` 登记值（省 IO；但它不证明字节还是那份）。 */
  | 'column'

/** 建/复用读路径仓储。 */
export const sqliteReadRepositoryOf = (
  driver: SqliteDriverPort,
  options: SqliteTargetPortsOptions = {},
): SqliteReadRepository => {
  if (options.repository !== undefined) {
    return options.repository
  }
  const repository = createSqliteSessionRepository(driver, {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.hasher === undefined ? {} : { hasher: options.hasher }),
    ...(options.objects === undefined ? {} : { objects: options.objects }),
  })
  const loadSession = repository.loadSession
  const loadSessionsBatch: SqliteReadRepository['loadSessionsBatch'] = (ids) => repository.loadSessionsBatch(ids)
  Object.defineProperty(loadSessionsBatch, '__ownerLoadSession', { value: loadSession, enumerable: false, configurable: true })
  return {
    loadSession,
    loadSessionsBatch,
    loadSessionSummaries: repository.loadSessionSummaries,
    // 与 repository.loadFile 同一仓储读路径（包含内容仓完整性检查），但对账只需字节；
    // RN 的 Blob 不支持用 Uint8Array 构造后再调 arrayBuffer()。
    loadFile: async (id) => (await readFileObjectBytes(driver, options.objects, id))?.bytes,
  }
}

/**
 * 报错里描述「那一列到底是什么」。
 *
 * `repository.ts` 的同名函数没有导出，而这里的文案只影响可读性（判定只看「是不是 Uint8Array」）。
 * 故意照抄它的四种措辞，让「同一处损坏」在读回校验与合并判定里长得一模一样。
 */
const describeSqlValueOf = (value: unknown): string => {
  if (value === undefined) return 'undefined（列不存在）'
  if (value === null) return 'NULL'
  if (typeof value === 'number') return `number(${value})`
  if (typeof value === 'string') return `text(${value.length} 字)`
  return typeof value === 'object' && value instanceof Uint8Array ? `blob(${value.byteLength}B)` : typeof value
}

/**
 * 单个附件的内容仓口径摘要（读回校验用一条 `WHERE attachment_id = ?` 查）。
 *
 * `createSqliteTargetProbePort` 里有一份**按批**的等价物（`contentStoreDigestOf`：判据与短路顺序相同，
 * 只是元数据来自批量查询）——只改一处判定要同时改两处，否则「合并判定说一致、读回校验说不一致」。
 */
const loadDiskFileDigest = (driver: SqliteDriverPort, options: SqliteTargetPortsOptions) => async (id: string) => {
  const row = await (await prepareCached(driver, 'SELECT storage_path, sha256, byte_length FROM file_objects WHERE attachment_id = ?')).get([id])
  if (typeof row?.storage_path !== 'string' || row.storage_path === '') return undefined
  const binding = options.objects
  if (!binding || typeof row.sha256 !== 'string' || typeof row.byte_length !== 'number' ||
      await binding.store.verifyObject(binding.scopeId, row.sha256, row.byte_length) !== 'ok') {
    throw new Error('Stored attachment failed content-store readback')
  }
  return { sha256: row.sha256, byteLength: row.byte_length }
}

/**
 * 主库读路径 → `TargetReadBackPort`。
 *
 * 只做一件事：把 `readBack.ts` 的 `createRepositoryReadBackPort` 接到真仓储上。
 * 之后 7 项读回校验（会话存在 / 信封 / 正文与顺序 / 分支 / 附件引用 / 原件 sha256 / 摘要路径）
 * 全部走仓储读路径，而不是读表。
 */
export const createSqliteTargetReadBackPort = (
  driver: SqliteDriverPort,
  options: SqliteTargetPortsOptions = {},
): TargetReadBackPort => ({ ...createRepositoryReadBackPort(sqliteReadRepositoryOf(driver, options)),
  ...(options.objects ? { loadFileDigest: loadDiskFileDigest(driver, options) } : {}),
})

export type SqliteTargetProbeOptions = SqliteTargetPortsOptions & {
  /**
   * 是否提供墓碑读端。默认 `true`（装配层会 `applyTombstoneSchema` 建表）。
   *
   * 置 `false` = 明确「这个宿主没有墓碑后端」：`merge` 报告会带 `tombstonesChecked: false`
   * （删除事实**未**参与判定，用户能看见这个缺口），而不是拿「读不到」冒充「没删过」。
   */
  readonly tombstones?: boolean
  /** 原件摘要口径，默认 `'bytes'`。 */
  readonly fileDigest?: SqliteFileDigestSource
  /** `fileDigest: 'bytes'` 时现算摘要用的校验器；默认与 `nativeRuntime` 同一个（`webCryptoSha256`）。 */
  readonly checksum?: MergeChecksum
}

/**
 * 主库现状 → `TargetMergeProbePort`（合并判定用）。
 *
 * 返回值里**没有**某个 id = 目标库确实没有这条（读失败会抛，不会变成「没有」）。
 */
export const createSqliteTargetProbePort = (
  driver: SqliteDriverPort,
  options: SqliteTargetProbeOptions = {},
): TargetMergeProbePort => {
  const repository = sqliteReadRepositoryOf(driver, options)
  const digestOf = (options.checksum ?? { sha256: webCryptoSha256 }).sha256
  const fileDigest: SqliteFileDigestSource = options.fileDigest ?? 'bytes'
  const tombstones = options.tombstones === false ? undefined : createSqliteTombstoneRepository({ driver })

  /**
   * 「这一行是内容仓口径」时的摘要判定（**没有 SQL**：字节在仓里，判据是仓回读）。
   *
   * 与 `loadDiskFileDigest` 的判据与**短路顺序**逐条一致：先「有没有绑定内容仓」，再
   * 「登记值形状对不对」，最后 `verifyObject === 'ok'`（它才是「字节还是那份字节」的证明）。
   * 不一致时抛同一个错（文案与那一份逐字相同），读回校验与合并判定不会各说一套。
   */
  const contentStoreDigestOf = async (entry: FileObjectProbeEntry): Promise<string> => {
    const binding = options.objects
    const sha256 = entry.sha256
    const byteLength = entry.byteLength
    if (
      binding === undefined ||
      sha256 === undefined ||
      byteLength === undefined ||
      (await binding.store.verifyObject(binding.scopeId, sha256, byteLength)) !== 'ok'
    ) {
      throw new Error('Stored attachment failed content-store readback')
    }
    return sha256
  }

  return {
    existingSessions: async (ids) => {
      // 1) 先校验 + 去重（空 id / 非字符串一律拒绝：不拿一个坏问题换一个「没有」的答案）。
      const unique = uniqueIdsOrThrow(ids, (id) => new Error(`existingSessions 收到空会话 id（${String(id)}）：拒绝用「没有这条」回答一个坏问题`))
      // 2) 一批一条 SQL 问存在性（整批读失败 → 抛出，绝不退化成「这批都没有」）。
      const existing = await selectExistingSessionIds(driver, unique)

      const found: Record<string, unknown> = {}
      if (existing.size === 0) {
        return found
      }
      const repoBatchFn = repository.loadSessionsBatch
      const repoBatchOwner = (repoBatchFn as { readonly __ownerLoadSession?: unknown } | undefined)?.__ownerLoadSession
      if (
        existing.size > 1 &&
        typeof repoBatchFn === 'function' &&
        (repoBatchOwner === undefined || repoBatchOwner === repository.loadSession)
      ) {
        const hitIds = unique.filter((id) => existing.has(id))
        const batchLoaded = await repoBatchFn(hitIds)
        for (const id of hitIds) {
          const session = batchLoaded.get(id)
          if (session !== undefined && session !== null) {
            found[id] = session
          }
        }
        return found
      }
      for (const id of unique) {
        if (!existing.has(id)) {
          continue
        }
        const session = await repository.loadSession(id)
        if (session !== undefined && session !== null) {
          found[id] = session
        }
      }
      return found
    },

    existingFileDigests: async (ids) => {
      const unique = uniqueIdsOrThrow(ids, (id) => new Error(`existingFileDigests 收到空附件 id（${String(id)}）：拒绝用「没有字节」回答一个坏问题`))
      // 一批一条 SQL：存在性 + `storage_path` + 登记 sha256 / 长度。这三种信息
      // 正好是「判两种摘要口径走哪条」所需的全部列，`bytes` 列刻意不在这里读。
      const entries = await selectFileObjectEntries(driver, unique)

      const found: Record<string, string> = {}
      if (fileDigest === 'column') {
        for (const id of unique) {
          const sha256 = entries.get(id)?.sha256
          if (typeof sha256 === 'string' && sha256.length > 0) {
            found[id] = sha256
          }
        }
        return found
      }

      // `bytes` 口径：先把「需要真字节」的那些挑出来（= 行在、`storage_path` 空 = 兼容窗口），
      // 一次性取回，避免逐条 `SELECT bytes …`；内容仓口径的行不需要字节（仓回读就是证明）。
      const legacyIds: string[] = []
      for (const id of unique) {
        const entry = entries.get(id)
        if (entry !== undefined && entry.storagePath === undefined) {
          legacyIds.push(id)
        }
      }
      const blobs = await selectFileObjectBytes(driver, legacyIds)

      // 第二趟按**入参顺序**逐条判定：多处独立损坏时，抛出的第一个错与旧实现（逐条）一致。
      for (const id of unique) {
        const entry = entries.get(id)
        // 目标库没有这一行 = 没有字节（旧实现要 2~3 次查询才得出同一结论）。
        if (entry === undefined) {
          continue
        }
        if (entry.storagePath !== undefined) {
          if (options.objects === undefined) {
            // 旧口径下这条走的是 `readFileObjectBytes`：有 `storage_path` 却没绑定内容仓必须抛，
            // 不许降级去读 `bytes` 占位（那一列是 0 字节占位，读它等于把原件丢了伪装成空文件）。
            throw new StorageIntegrityError(
              `附件 ${id} 的原件已迁到内容寻址仓（storage_path=${entry.storagePath}），但仓储没有绑定 ContentAddressedStorePort：拒绝降级去读 bytes 占位`,
            )
          }
          found[id] = await contentStoreDigestOf(entry)
          continue
        }
        // 元数据那一趟说「`storage_path` 空」，字节这一趟已经非空 = 读到一半被内容仓迁移搬走了。
        // 旧实现此刻走的正是 `readFileObjectBytes`：没绑定内容仓就抛，绑定了就改读仓 —— 逐字保持一致。
        const blob = blobs.get(id)
        if (blob === undefined) {
          // 两次查询之间这一行被删掉了（并发写）→ 没有这一行，按「没有」处理。
          continue
        }
        if (blob.storagePath !== undefined) {
          if (options.objects === undefined) {
            throw new StorageIntegrityError(
              `附件 ${id} 的原件已迁到内容寻址仓（storage_path=${blob.storagePath}），但仓储没有绑定 ContentAddressedStorePort：拒绝降级去读 bytes 占位`,
            )
          }
          found[id] = await contentStoreDigestOf(blob)
          continue
        }
        if (blob.bytes === undefined) {
          // 行在、字节读不出来 —— 合同里「不在返回映射里」的语义是「目标库没有字节」，
          // 但这里已经不是「没有」，而是「说有却读不出来」：必须抛，不能当成没有。
          throw new StorageIntegrityError(
            `附件 ${id} 既没有 storage_path，原件也不是 BLOB（${describeSqlValueOf(blob.bytes)}）`,
          )
        }
        found[id] = await digestOf(blob.bytes)
      }
      return found
    },

    ...(tombstones === undefined
      ? {}
      : {
          // 同一个 `readForScope` 同时回答两件事：对象墓碑（哪些会话被删）与 scope 墓碑（整号擦除）。
          // 读失败（表不存在 / 行形状不认识）由它自己抛 —— 见 `nativePorts.ts` 的 B12 说明。
          tombstonedSessions: async (scopeId: string): Promise<readonly string[]> =>
            (await tombstones.readForScope(scopeId)).sessionIds,
          scopeErased: async (scopeId: string): Promise<boolean> =>
            (await tombstones.readForScope(scopeId)).scopeErased,
        }),
  }
}
