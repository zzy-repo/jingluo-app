/**
 * 会话占用体积探测（S08 口径）—— Issue #199 从 `presentation/data-protection/protectionRuntime.ts`
 * 原样搬到这里。
 *
 * 为什么要搬：它原来长在「聊天记录与备份」页的 runtime 里，但那个页面已整页删除；
 * 而**仍有非页面消费者**：`storageSummaryDeps.ts` 的「存储空间」数据口用它算「聊天记录占用」。
 * 搬进 shell-adapters（装配侧）而不是留在 presentation，是因为 presentation 那一层只剩页面在用，
 * 装配侧不该为了一个纯测量函数去 import 一整个页面 runtime（那会把已删页面的依赖链拖回来）。
 *
 * 语义一字未改（含三条「不许编数字」的规矩）：
 *   1. 没接线（拿不到会话仓储）→ `not-wired`；
 *   2. 列表或某一条会话读不出来 → `unreadable`（**不**把读不出的部分当 0 字节）；
 *   3. 某条附件的 size 不是有限非负数 → `invalid-measurement`。
 *
 * 数据来源只有两处，都是已落盘的真值：
 *   · 主库：`features.sessions.open(id)` 读回整条会话（含所有分支消息），按 UTF-8 字节计长；
 *   · 附件与素材：消息里 `files[]` 的 `size`（原件实际字节数），按**附件 id 去重**后求和
 *     —— 附件 id 是内容寻址（`att:<sha256>`），同一份原件在多条消息里只算一次。
 *
 * 本文件零 React / React Native / 宿主依赖，可在 `node:test` 直接断言。
 */

export type DataVolumeReading =
  | {
      readonly ok: true
      readonly mainStoreBytes: number
      readonly assetBytes: number
      readonly totalBytes: number
      readonly sessions: number
      readonly attachments: number
      readonly source: 'sessions+attachment-metadata'
    }
  | {
      readonly ok: false
      readonly reason: 'not-wired' | 'unreadable' | 'invalid-measurement'
      readonly detail: string
    }

export interface DataVolumeProbe {
  /** 列出当前库里全部会话 id（生产 = `features.sessions.list()`）。 */
  readonly listSessionIds?: () => Promise<readonly string[]>
  /** 打开一条会话拿正文（生产 = `features.sessions.open(id)`）。 */
  readonly openSession?: (id: string) => Promise<unknown>
}

/** UTF-8 字节数：不依赖 Buffer（RN 与 Node 都有 TextEncoder）。 */
const utf8Length = (text: string): number => new TextEncoder().encode(text).length

const readAttachmentSizes = (session: unknown): { readonly ids: readonly string[]; readonly sizes: readonly number[] } => {
  if (typeof session !== 'object' || session === null) {
    return { ids: [], sizes: [] }
  }
  const messages = (session as { messages?: unknown }).messages
  if (!Array.isArray(messages)) {
    return { ids: [], sizes: [] }
  }
  const ids: string[] = []
  const sizes: number[] = []
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) {
      continue
    }
    const files = (message as { files?: unknown }).files
    if (!Array.isArray(files)) {
      continue
    }
    for (const file of files) {
      if (typeof file !== 'object' || file === null) {
        continue
      }
      const id = (file as { id?: unknown }).id
      const size = (file as { size?: unknown }).size
      if (typeof id !== 'string' || id === '') {
        continue
      }
      // size 不是有限非负数 = 这条测量不可信：整次测量作废，不拿 0 顶。
      if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
        return { ids: [id], sizes: [Number.NaN] }
      }
      ids.push(id)
      sizes.push(size)
    }
  }
  return { ids, sizes }
}

/** 真实体积探测（纯异步、无宿主依赖，可被 node:test 直接驱动）。 */
export const probeDataVolume = async (probe: DataVolumeProbe): Promise<DataVolumeReading> => {
  const list = probe?.listSessionIds
  const open = probe?.openSession
  if (typeof list !== 'function' || typeof open !== 'function') {
    return {
      ok: false,
      reason: 'not-wired',
      detail: '会话仓储没有接上：读不到主库与附件的实际字节，不能把「不知道」当成 0 字节',
    }
  }

  let ids: readonly string[]
  try {
    ids = await list()
  } catch (error) {
    return {
      ok: false,
      reason: 'unreadable',
      detail: `会话列表读不出来：${error instanceof Error ? error.message : String(error)}`,
    }
  }

  let mainStoreBytes = 0
  const assetSizes = new Map<string, number>()
  for (const id of ids) {
    let session: unknown
    try {
      session = await open(id)
    } catch (error) {
      return {
        ok: false,
        reason: 'unreadable',
        detail: `会话 ${id} 读不出来：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (session === undefined || session === null) {
      return {
        ok: false,
        reason: 'unreadable',
        detail: `会话 ${id} 读回来是空的（存储返回 undefined）：主库体积无法确认`,
      }
    }
    mainStoreBytes += utf8Length(JSON.stringify(session))
    const { ids: fileIds, sizes } = readAttachmentSizes(session)
    for (const [index, fileId] of fileIds.entries()) {
      const size = sizes[index]
      if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
        return {
          ok: false,
          reason: 'invalid-measurement',
          detail: `附件 ${fileId} 的字节数不可用（${String(size)}）：体积测量作废，不按 0 处理`,
        }
      }
      // 内容寻址：同一份原件只算一次（多会话重复引用不重复占盘）。
      if (!assetSizes.has(fileId)) {
        assetSizes.set(fileId, size)
      }
    }
  }

  let assetBytes = 0
  for (const size of assetSizes.values()) {
    assetBytes += size
  }

  return {
    ok: true,
    mainStoreBytes,
    assetBytes,
    totalBytes: mainStoreBytes + assetBytes,
    sessions: ids.length,
    attachments: assetSizes.size,
    source: 'sessions+attachment-metadata',
  }
}
