import { bridge } from '@jingluo/infrastructure/migration'
import {
  DEFAULT_BOUNDED_READ_CHUNK_BYTES,
  openUriRandomAccessReader,
  readAvailableDiskSpaceBytes,
  readUriBytes,
  readUriBytesChunked,
  removeCacheUri,
  removePrivateImportFile,
  stagePrivateImportFile,
  sweepPrivateImportFiles,
} from '@jingluo/infrastructure/filesystem/native'
import {
  createLegacyBackupImport,
  LEGACY_IMPORT_CANCELLED,
  LEGACY_MANUAL_MAX_BYTES,
  LEGACY_MANUAL_MAX_MANIFEST_BYTES,
  type PickedLegacyBackupFile,
} from './legacyBackupImport.js'

/**
 * 原生侧的「选档 + 读字节」：`legacyBackupImport.ts` 把整条导入拆成 `pick` / `prepare` 两段，
 * 本文件实现 `pick`。对外只暴露 {@link createNativeLegacyBackupImport}，签名与返回类型不变。
 *
 * ## 为什么读个文件要分这么多步
 *
 * 旧实现是「picker 给几个文件，就整份读几个」：`readUriBytes(uri, { maxBytes })` 一次要一份
 * `size` 的整份字节，原生侧再整份搬一次 ⇒ 200MiB 的归档峰值约 400MiB，而超限 / 集合选错 / 盘不够
 * 这些结论全都要**读完**才知道。现在的顺序是「先便宜后昂贵」，每步失败都尽早退：
 *
 *  1. 件数（2–3）：原有 `legacy-import-file-count`，一个字节都不读；
 *  2. 集合预检：只看**文件名** —— 同一份备份？正好一个清单？名字不重复？（见 {@link precheckSelection}）
 *  3. 只读清单：它是「大小 / 空间」预检的唯一来源，本身有 {@link LEGACY_MANUAL_MAX_MANIFEST_BYTES} 上限；
 *  4. 大小预检：清单声明的大小与文件名对得上时先按它拒超限（原有 `legacy-import-too-large`），
 *     读之前就知道装不装得下，不靠读崩来发现；
 *  5. 空间预检：**只有需要复制**的文件（picker 给的不是本地副本）才吃盘（见 {@link stagingAffordable}）；
 *  6. 读：清单一次有界读完；两个 zip 走 `readUriBytesChunked` 分块（见下面的「内存账」）。
 *
 * ## 内存账（这就是「同时在内存里的总字节数」）
 *
 *  · **顺序读**：任一时刻只有一次读在飞（单循环 `await`），所以滚动块只有一个；
 *  · **累加预算**：每个文件的上限是 `Math.min(剩余预算, 该文件上限)`，读回来的字节立刻从预算里扣掉
 *    ⇒ 已持有的字节 ≤ {@link LEGACY_MANUAL_MAX_BYTES}（200MiB），与文件个数无关；
 *  · **峰值** = 已持有 + 本次目标缓冲 + 一个滚动块 ≤ 200MiB + 4MiB
 *    （{@link DEFAULT_BOUNDED_READ_CHUNK_BYTES}）。旧路径的峰值是 2×size；
 *  · 分块只改「一次从原生搬多少」，**不改** `maxBytes` 的含义（它仍是整份上限），也不改读回来的字节。
 *
 * ## 清理（三条路径同一份代码）
 *
 *  · picker 的缓存副本：与旧实现一样，`finally` 里逐个 `removeCacheUri`（不在缓存目录下的静默跳过）；
 *  · 自己的私有暂存副本：读完**立刻**删，`finally` 再删一遍（`removeCacheUri` 对不存在的文件算成功，
 *    所以这条是幂等的兜底）。副本全部落在 `<cache>/legacy-import/`（应用私有，用户选不中）；
 *  · 上次崩溃留下的暂存副本：进入读阶段前扫一遍，只删「一小时没动过」的（本次的副本都在这之后才创建）。
 *
 * 所以失败 / 取消 / 正常结束都只走一条清理路径：`finally`。中途取消（`signal` 已经 abort）也走它。
 */

/** picker 回来的文件：只用这三样（`size` 宿主可能不给，见 `DocumentPickerAsset`） */
type PickedAsset = Readonly<{ name: string; uri: string; size?: number }>

const MANIFEST_SUFFIX = '.manifest.json'
const ATTACHMENTS_SUFFIX = '.attachments.zip'
const ARCHIVE_SUFFIX = '.zip'

/**
 * 一个滚动块的字节数（**在内存里滚动**的那一块，不是文件大小）。
 * 直接取原生层的缺省，不另立一个数：两处要改时只有一个地方要改。
 */
const ROLLING_CHUNK_BYTES = DEFAULT_BOUNDED_READ_CHUNK_BYTES

/** 被杀的进程留下的暂存副本多久之后可以清扫；本次运行的副本都在这之后才创建 */
const STALE_STAGE_MS = 60 * 60 * 1000

/**
 * 文件名 → 备份集 id（`b-YYYYMMDDTHHMMSSmmmZ`）。三个后缀互不相同、`.attachments.zip` 也以
 * `.zip` 结尾，所以判断顺序必须是「先长后短」。认不出后缀返回 `null`。
 *
 * 这里**不校验**时间戳形态：那是下游 `legacyBackupImport.ts` 的 `filePattern` 的事，
 * 本函数只用来判「这几份文件是不是同一个前缀」。认错了也不会放宽下游的校验。
 */
const setIdOf = (name: string): string | null => {
  if (name.endsWith(MANIFEST_SUFFIX)) return name.slice(0, -MANIFEST_SUFFIX.length)
  if (name.endsWith(ATTACHMENTS_SUFFIX)) return name.slice(0, -ATTACHMENTS_SUFFIX.length)
  if (name.endsWith(ARCHIVE_SUFFIX)) return name.slice(0, -ARCHIVE_SUFFIX.length)
  return null
}

/**
 * 集合预检（**只读文件名，不读一个字节**）：选中的文件必须同属一份备份、正好一个清单、名字不重复。
 *
 * 三条都是下游已经隐含要求的：不同集合 / 名字重复 ⇒ `verifyPickedLegacyBackup` 的 `invalid()`；
 * 没有清单 ⇒ `readLegacyBackupSet` 的 `no-backup-set`。这里只是把同一个结论提前到「读 190MB 之前」，
 * **不会**拒掉下游能接受的组合（前缀相等 + 名字不重复 + 一个清单，是下游放行的前提）。
 * 错误标识是本轮新增的 `legacy-import-set-mismatch`（**不改**原有两条，见文件头）：
 * 界面把它和 `invalid()` 一起显示成「这份备份不对」，但日志里能分清是「选错文件」还是「文件损坏」。
 */
const precheckSelection = (
  assets: readonly PickedAsset[],
): { readonly setId: string; readonly manifest: PickedAsset } => {
  const manifest = assets.find(({ name }) => name.endsWith(MANIFEST_SUFFIX))
  const manifestCount = assets.filter(({ name }) => name.endsWith(MANIFEST_SUFFIX)).length
  const names = assets.map(({ name }) => name)
  if (
    manifest === undefined ||
    manifestCount !== 1 ||
    new Set(names).size !== names.length
  ) {
    throw new Error('legacy-import-set-mismatch')
  }
  const setId = setIdOf(manifest.name)
  if (setId === null || setId.length === 0 || !assets.every(({ name }) => setIdOf(name) === setId)) {
    throw new Error('legacy-import-set-mismatch')
  }
  return { setId, manifest }
}

/** 清单里声明的一个文件（`parseManifest` 只采信这三样里我们真正用得上的两样） */
type DeclaredFileRef = Readonly<{ name: string; sizeBytes: number }>
type DeclaredManifest = Readonly<{
  id: string
  archive: DeclaredFileRef
  attachments: DeclaredFileRef | null
}>

const declaredRefOf = (value: unknown): DeclaredFileRef | undefined => {
  if (typeof value !== 'object' || value === null) return undefined
  const name = (value as Record<string, unknown>).name
  const sizeBytes = (value as Record<string, unknown>).size_bytes
  if (typeof name !== 'string' || name.length === 0) return undefined
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return undefined
  return { name, sizeBytes }
}

/**
 * 从清单字节里**只**取「id + 主归档 / 附件包的名字与大小」。读不懂（不是 JSON、形状不对）
 * 一律返回 `undefined` = 「不采信」，**不报错**：清单的严格解析与错误文案属于
 * `legacyBackupArchive.ts` 的 `parseManifest`（读整包时才做），这里提前报错会把两处的口径
 * 拆成两份真源。拿不到声明就退回「只信 picker 的 `size`」，最坏等于旧行为。
 */
const parseDeclaredManifest = (bytes: Uint8Array): DeclaredManifest | undefined => {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const id = record.id
  const archive = declaredRefOf(record.archive)
  if (typeof id !== 'string' || id.length === 0 || archive === undefined) return undefined
  const raw = record.attachments
  if (raw === null || raw === undefined) {
    return { id, archive, attachments: null }
  }
  const attachments = declaredRefOf(raw)
  return attachments === undefined ? undefined : { id, archive, attachments }
}

/**
 * 「清单声明的大小」**只在清单与选中的文件确实对得上时**才采信：清单 `id` 等于文件名推出的集合 id，
 * 且它声明的每个名字都在选中的文件里。任何一项对不上 ⇒ 空表，退回「只信 picker」。
 * 这条保守规则保证预检**不可能**因为清单写错而拒掉一份本来能导入的备份。
 */
const trustedDeclaredSizes = (
  declared: DeclaredManifest | undefined,
  setId: string,
  assets: readonly PickedAsset[],
): ReadonlyMap<string, number> => {
  const sizes = new Map<string, number>()
  if (declared === undefined || declared.id !== setId) return sizes
  const names = new Set(assets.map(({ name }) => name))
  if (!names.has(declared.archive.name)) return sizes
  if (declared.attachments !== null && !names.has(declared.attachments.name)) return sizes
  sizes.set(declared.archive.name, declared.archive.sizeBytes)
  if (declared.attachments !== null) {
    sizes.set(declared.attachments.name, declared.attachments.sizeBytes)
  }
  return sizes
}

/** 原有口径，一个字符没变：声明的字节超过「本文件上限」就**先拒**，不去读。 */
const assertWithinBound = (sizeBytes: number | undefined, maxBytes: number): void => {
  if (typeof sizeBytes === 'number' && sizeBytes > maxBytes) throw new Error('legacy-import-too-large')
}

/**
 * 把原生层的超限判据翻译回**本适配器的**错误标识。
 *
 * 原生 `readUriBytesChunked` / `stagePrivateImportFile` 在「声明长度超过 `maxBytes`」时抛的是
 * `RangeError('picked-file-too-large')`（那是**读文件**这条公共路径的标识，presentation 的数据
 * 管理屏按它判「文件过大」）。但那个 RangeError **不会原样出来**：`native.ts` 的 `runUri`
 * 把一切底层异常归到端口的四档 kind 上，于是调用方拿到的是
 * `FilePortError('unavailable', …, { cause: RangeError })` —— 所以这里必须**顺着 cause 链看**，
 * 只看最外层会永远翻不到。
 *
 * 手动导入对外一直是 `legacy-import-too-large`。这条翻译保证「picker 没给 `size`、清单也没声明」
 * 这种只剩原生判据的情况下，上层拿到的仍然是从前那个标识 —— 不把公共路径的标识、
 * 也不把笼统的 `unavailable` 漏进这条流程。
 */
const asImportFault = (error: unknown): unknown => {
  let at: unknown = error
  for (let depth = 0; depth < 4 && at !== null && typeof at === 'object'; depth += 1) {
    if (at instanceof RangeError && at.message === 'picked-file-too-large') {
      return new Error('legacy-import-too-large')
    }
    at = (at as { cause?: unknown }).cause
  }
  return error
}

/** 本地副本 = 立刻可重读；`content://`（SAF）之类的读取授权只活在「刚选完」那一段 */
const isLocalCopy = (uri: string): boolean => uri.startsWith('file://')

/** 暂存副本的文件名：只用 `[0-9a-z.-]`（原生层只收 `CACHE_FILE_NAME` 那种安全字符） */
let stageSeq = 0
const stagedNameOf = (serial: number, name: string): string => {
  stageSeq += 1
  const kind = name.endsWith(ATTACHMENTS_SUFFIX) ? 'attachments' : 'archive'
  // 进程内序号 + 时间戳（与原生层 `tempUriOf` 同一条口径）：两次并发选择不会撞同一个暂存文件
  return `${String(serial)}-${kind}-${Date.now().toString(36)}-${String(stageSeq)}.zip`
}

/**
 * 取消检查（逻辑取消：`legacyBackupImport.ts` 的契约允许「能取消的实现提前收手」，
 * 原生读文件没有打断口，所以在**步与步之间**看这一眼，读到一半不会被打断）。
 *
 * 为什么写成函数而不是在四处内联 `if (signal?.aborted === true)`：TS 会对
 * `options.signal?.aborted` 这条可选链做**流程收窄** —— 第一次比较 `=== true` 之后剩下的
 * 分支里它就是 `false`，后面再比 `=== true` 会被判成「两个类型没有交集」（TS2367）。
 * 收进函数后每次都是全新入参，没有可收窄的上下文；语义一字不差。
 */
const throwIfCancelled = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted === true) throw new Error(LEGACY_IMPORT_CANCELLED)
}

/**
 * 空间预检的结论：**能不能把文件复制进私有暂存区**（不是「能不能导入」）。
 *
 * 只有需要复制的文件才吃盘（`file://` 副本原地读，一个字节都不写）。判断一律保守：
 * 任何一项大小不知道、或余量读不出来（`readAvailableDiskSpaceBytes` 给 `null`）⇒ 不复制、
 * 当场原地读那份短期授权地址。宁可按慢的那条路走完，也不把设备缓存写满。
 *
 * 为什么不在这里「盘不够就报错」：真正需要多少盘由桥层的 `ensureStagingSpace` 用
 * `estimateStagingBytes(快照)` 精确算（还带保留量），错误标识是 `insufficient-space`。
 * 这里只有「导入包的字节数」这一个下界，提前拒会把桥层的权威结论抢成一份估不准的判断。
 */
const stagingAffordable = (
  assets: readonly PickedAsset[],
  declaredSizes: ReadonlyMap<string, number>,
): boolean => {
  const copies = assets.filter(({ uri }) => !isLocalCopy(uri))
  if (copies.length === 0) return true
  let needed = 0
  for (const { name, size } of copies) {
    const sizeBytes = declaredSizes.get(name) ?? size
    if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) return false
    needed += sizeBytes
  }
  const free = readAvailableDiskSpaceBytes()
  return free !== null && free >= needed
}

const pickBackupSet = async (
  options: { readonly signal?: AbortSignal } = {},
): Promise<readonly PickedLegacyBackupFile[] | null> => {
  const { getDocumentAsync } = await import('expo-document-picker')
  const picked = await getDocumentAsync({ type: '*/*', multiple: true, copyToCacheDirectory: true })
  if (picked.canceled) return null
  const assets: readonly PickedAsset[] = picked.assets
  /** 本次运行搬进私有暂存区的副本（只由我们删；picker 的缓存清理口不认这个子目录） */
  const stageUris: string[] = []
  const dropStages = async (): Promise<void> => {
    for (const uri of stageUris.splice(0)) {
      // 清理失败不许盖住真正的失败原因（这条在 `finally` 里也跑，所以列表先清空再删）
      await removePrivateImportFile(uri).catch(() => undefined)
    }
  }
  try {
    if (assets.length < 2 || assets.length > 3) throw new Error('legacy-import-file-count')
    // 上次崩溃 / 被杀进程留下的暂存副本：扫一遍（只删「一小时没动过」的）。
    // 清扫失败不能挡掉导入本身：它清的是别人的残骸，不是这次要读的文件。
    await sweepPrivateImportFiles({ olderThanMs: STALE_STAGE_MS }).catch(() => 0)
    throwIfCancelled(options.signal)

    // ② 集合预检：先确认「这是一份备份」，再谈读字节
    const { setId, manifest } = precheckSelection(assets)

    // ③ 只读清单：4MiB 上限（原有语义），有界分块读
    const manifestBound = Math.min(LEGACY_MANUAL_MAX_BYTES, LEGACY_MANUAL_MAX_MANIFEST_BYTES)
    assertWithinBound(manifest.size, manifestBound)
    const manifestBytes = await readUriBytes(manifest.uri, {
      maxBytes: manifestBound,
      chunkBytes: ROLLING_CHUNK_BYTES,
    })
    throwIfCancelled(options.signal)

    // ④ 大小 / 空间预检
    const declaredSizes = trustedDeclaredSizes(parseDeclaredManifest(manifestBytes), setId, assets)
    const mayStage = stagingAffordable(assets, declaredSizes)

    const STREAM_IMPORT_THRESHOLD_BYTES = 32 * 1024 * 1024
    const retainedCacheUris = new Set<string>()
    let remaining = LEGACY_MANUAL_MAX_BYTES - manifestBytes.byteLength
    const files: PickedLegacyBackupFile[] = [{ name: manifest.name, bytes: manifestBytes }]
    const openedCloseHooks: (() => Promise<void>)[] = []
    let handedOff = false
    let serial = 0
    try {
      for (const asset of assets) {
        if (asset.name === manifest.name) continue
        throwIfCancelled(options.signal)
        const maxBytes = Math.min(remaining, LEGACY_MANUAL_MAX_BYTES)
        const expectedSize = declaredSizes.get(asset.name) ?? asset.size
        assertWithinBound(expectedSize, maxBytes)
        serial += 1
        let uri = asset.uri
        let ownedStagedUri: string | undefined
        if (!isLocalCopy(uri) && mayStage) {
          const staged = await stagePrivateImportFile(uri, {
            fileName: stagedNameOf(serial, asset.name),
            maxBytes,
            chunkBytes: ROLLING_CHUNK_BYTES,
          })
          ownedStagedUri = staged.uri
          stageUris.push(staged.uri)
          uri = staged.uri
        }
        // 超 32 MiB 的大备份且已有本地 file:// 句柄：走随机偏移流式读取，不把数百 MB ZIP 整份读进 JS 堆
        if (isLocalCopy(uri) && typeof expectedSize === 'number' && expectedSize > STREAM_IMPORT_THRESHOLD_BYTES) {
          const reader = openUriRandomAccessReader(uri, { maxBytes })
          if (ownedStagedUri !== undefined) {
            const idx = stageUris.indexOf(ownedStagedUri)
            if (idx >= 0) stageUris.splice(idx, 1)
          } else {
            retainedCacheUris.add(asset.uri)
          }
          let closed = false
          const closeReader = async () => {
            if (closed) return
            closed = true
            await reader.close().catch(() => undefined)
            if (ownedStagedUri !== undefined) {
              await removePrivateImportFile(ownedStagedUri).catch(() => undefined)
            } else {
              await removeCacheUri(asset.uri).catch(() => undefined)
            }
          }
          openedCloseHooks.push(closeReader)
          remaining -= reader.size
          files.push({
            name: asset.name,
            sizeBytes: reader.size,
            readRange: (offset, length) => reader.readSlice(offset, length),
            close: closeReader,
          })
          continue
        }
        let bytes: Uint8Array
        try {
          bytes = await readUriBytesChunked(uri, { maxBytes, chunkBytes: ROLLING_CHUNK_BYTES })
        } finally {
          await dropStages()
        }
        remaining -= bytes.byteLength
        files.push({ name: asset.name, bytes })
      }
      throwIfCancelled(options.signal)
      handedOff = true
      return files
    } finally {
      if (!handedOff) {
        await Promise.all(openedCloseHooks.map((fn) => fn().catch(() => undefined)))
        retainedCacheUris.clear()
      }
      await Promise.all(
        assets
          .filter(({ uri }) => !retainedCacheUris.has(uri))
          .map(({ uri }) => removeCacheUri(uri).catch(() => undefined)),
      )
    }
  } catch (error) {
    throw asImportFault(error)
  } finally {
    await dropStages()
  }
}

type ManualMergeInput = Parameters<typeof bridge.prepareManualBackupMerge>[0]
export const createNativeLegacyBackupImport = (input: Omit<ManualMergeInput, 'source' | 'scopeId' | 'assertScope' | 'freeBytes'> & {
  readScopeId: () => string
}) => {
  let selectedScope: string | undefined
  return createLegacyBackupImport({
    pick: async ({ signal }) => {
      selectedScope = input.readScopeId()
      return pickBackupSet({ signal })
    },
    prepare: async ({ source }) => {
      const scopeId = selectedScope
      if (scopeId === undefined || scopeId.length === 0) throw new Error('legacy-import-scope-unavailable')
      const assertScope = () => {
        if (input.readScopeId() !== scopeId) throw new Error('legacy-import-scope-changed')
      }
      assertScope()
      const merge = await bridge.prepareManualBackupMerge({
        ...input, source, scopeId, assertScope,
        freeBytes: async () => readAvailableDiskSpaceBytes() ?? Number.NaN,
      })
      return async () => {
        const { sessions } = await merge()
        return { added: sessions.inserted, merged: sessions.copied, skipped: sessions.reused + sessions.skippedTombstoned }
      }
    },
  })
}