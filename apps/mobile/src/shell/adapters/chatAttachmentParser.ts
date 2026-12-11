/**
 * 聊天输入区的文档解析器装配：把解析能力接到「选中的文件」上。
 *
 * 字节怎么读：Web 按页切分 picker 提供的 Blob；原生按页读取 picker 的 `file://` 缓存副本。
 * 不通过 fetch 读取 URI，也不整份预分配。超限报 `too-large`，解析失败抛 `AttachmentParseError`
 * （由 `@jingluo/attachment-sdk` / 注册表 / 解析器抛出，托盘据此分类展示），本文件不吞、不改写。
 *
 * 本文件是**唯一**的解析能力装配点。开关的当前值在**构造时**读一次（见下面那个 `mode`），
 * 所以「换一条路」= 重新调用本工厂；开关变化由 `attachmentSdkToggle.ts` 的订阅广播出去，
 * 由调用方（`useChatAttachments.ts` 里 `useMemo` 的依赖）负责重建。
 *   · SDK 关（`setAttachmentSdkEnabled(false)`；**默认是开**）→ `mode:'fallback'` → 内部仍是
 *     `createParserRegistry({ parsers: DEFAULT_PARSERS })`
 *     共用的 docx / doc / pdf / txt 注册表；
 *   · SDK 开 + 有原生宿主 → `mode:'auto'` → 原生端口在前、降级端口兜底；
 *   · SDK 开 + 无宿主 → `auto` 自行降级，并发一条 `native-unavailable` 诊断（不静默）。
 * 三种情况的对外签名完全相同：调用方只换「什么时候重建」，不换调用形状。
 */
import {
  createAttachmentParser,
  readBoundedPickedBytes,
  type AttachmentParser,
  type PickedByteReader,
} from '@jingluo/attachment-sdk'
import { parserFail } from '@jingluo/contracts/attachments'
import { DEFAULT_PARSER_LIMITS } from '@jingluo/contracts/limits'
import { openNativePickedByteReader } from '@jingluo/infrastructure/filesystem/native'

import { getNativeAttachmentHost, isAttachmentSdkEnabled } from './attachmentSdkToggle.js'
import { fallbackSha256Hex } from './productionAssembly.js'

export type PickedFileInput = {
  readonly uri: string
  readonly name: string
  readonly mimeType: string
  readonly file?: Blob
  /** 选择器报的大小；只用于「早拒」，不用于分配、也不决定 EOF。 */
  readonly size?: number
}

export type ParsedPickedFile = {
  readonly text: string
  readonly sha256: string
  /**
   * 产出这段正文的解析器版本（降级路径是 `txt@1` / `docx@1` / `pdf@0`，原生路径形如
   * `xberg-pdf@xberg-1.5.5`）。它进 `attachment_texts.parser_version`（键 = `parse-progress@<版本>`）：
   * 不同版本各占一行，换解析器 / 回切旧实现时旧正文不会被原地覆盖。
   * 取不到就**不填**（`undefined`），调用方落默认槽 —— 老记录照旧能读，历史展示不受影响。
   *
   * 这是相对接入 SDK 之前**唯一**新增的键：`text` / `sha256` 的口径一个字节都没变。
   * 判定：它必须留在公开结果里 —— 版本是「这一次解析」的事实，和 text/sha256 产生于同一次 await；
   * 挪到别处（另一个影子工厂 / 事后快照）只会让调用方多一条能拿错版本的路径。
   */
  readonly parserVersion?: string
}

/**
 * 把 SDK 的解析结果翻成装配层对外的这份结果。
 *
 * 单独导出是为了让「报版本 / 不报版本」两个方向都能被直接钉住 —— 否则要造第二种情况
 * 就得把整个 SDK 桩掉。工厂本身也走它，所以测的就是生产路径那一份逻辑。
 */
export const parsedFileOf = (document: {
  readonly text: string
  readonly sha256: string
  readonly parserVersion?: string
}): ParsedPickedFile => ({
  text: document.text,
  sha256: document.sha256,
  ...(typeof document.parserVersion === 'string' && document.parserVersion !== ''
    ? { parserVersion: document.parserVersion }
    : {}),
})

/**
 * 本次构造出来的解析器实际走哪条路。验收要读它 —— 只凭「开关是 true」不能断定用了原生，
 * 必须看回落之后的事实。
 */
export type AttachmentParserSnapshot = {
  readonly mode: 'native' | 'fallback'
  readonly engineVersion: string
  readonly parserIds: readonly string[]
  readonly parserVersions: readonly string[]
}

let lastSnapshot: AttachmentParserSnapshot | null = null

/** 验收读数：`'native'` / `'fallback'` / `null`（还没构造过）。 */
export const lastAttachmentParserMode = (): 'native' | 'fallback' | null =>
  lastSnapshot === null ? null : lastSnapshot.mode

/** 验收读数明细（含参与选路的 parserId / parserVersion）。 */
export const lastAttachmentParserSnapshot = (): AttachmentParserSnapshot | null => lastSnapshot

/** Browser picker files and native cache handles are local; never fetch a picker URI. */
const openPickedReader = (picked: PickedFileInput, openNative: OpenNativeReader): PickedByteReader => {
  const file = picked.file
  if (file === undefined) {
    if (!picked.uri.startsWith('file://')) return parserFail('no-capability', { name: picked.name })
    return openNative(picked.uri)
  }
  let offset = 0
  return {
    async readInto(target) {
      if (offset >= file.size) return 0
      const bytes = new Uint8Array(await file.slice(offset, offset + target.byteLength).arrayBuffer())
      target.set(bytes)
      offset += bytes.byteLength
      return bytes.byteLength
    },
    close() {},
  }
}

type OpenNativeReader = (uri: string) => PickedByteReader

export const createPickedFileParser = (
  openNative: OpenNativeReader = openNativePickedByteReader,
): ((picked: PickedFileInput) => Promise<ParsedPickedFile>) => {
  // 同一个解析器实例：缓存键 = sha256 + parserVersion，同一份原件在本进程内只解析一次
  const parser: AttachmentParser = createAttachmentParser({
    // 关掉 SDK 时请求的是 fallback，而不是「auto 但不给宿主」：前者是明确要旧路径，
    // 后者只是恰好降级 —— 两者在诊断与审计上必须能区分。
    mode: isAttachmentSdkEnabled() ? 'auto' : 'fallback',
    host: getNativeAttachmentHost(),
    hash: (bytes) => fallbackSha256Hex(bytes),
  })
  lastSnapshot = {
    mode: parser.mode,
    engineVersion: parser.engineVersion,
    parserIds: parser.parsers.map((entry) => entry.parserId),
    parserVersions: parser.parsers.map((entry) => entry.parserVersion),
  }
  return async (picked) => {
    // 预算用**解析器实际生效的那一份**（缺省预算），不在选择器里另立一套阈值：
    // 能上传的文件必须能解析，上限只有一个来源。超出即 `too-large`，先于解析、先于整份分配。
    const bytes = await readBoundedPickedBytes({
      name: picked.name,
      maxBytes: DEFAULT_PARSER_LIMITS.maxBytes,
      sizeHint: Math.max(picked.file?.size ?? 0, Number.isSafeInteger(picked.size) ? picked.size ?? 0 : 0),
      open: () => openPickedReader(picked, openNative),
    })
    const { document } = await parser.parse({ bytes, name: picked.name, mimeType: picked.mimeType })
    // 解析器自报的版本随结果一起交出去；没报版本时**不猜**（不拿 engineVersion 冒充：
    // 缓存键里的版本是各端口自己的 `parserVersion`，engineVersion 是另一回事），让调用方走默认槽。
    return parsedFileOf(document)
  }
}
