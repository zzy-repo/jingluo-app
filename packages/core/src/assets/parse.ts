/**
 * F08 parse：把原件按批解析成文本 —— 分批、可取消、可恢复。
 *
 * 三个要求各有对应的实现理由：
 *   1. **分批**：大文件一次解码会占满一帧；按字节切批并逐批落进度，界面才有机会插入渲染；
 *   2. **可取消**：取消发生在**批次边界**，已完成的批次保留（`cursor`），所以取消不是白干；
 *   3. **可恢复**：进度里带未成字的 UTF-8 尾巴（`carryHex`）。不带它的话，续解析会在切点
 *      产生 U+FFFD，恢复结果与一次跑完不一致 —— 那种「恢复」是假的。
 *
 * 缺原件时返回 `missing-original` 而不是空文本：E10 要求缺原件是**可见状态**，
 * 界面要显示「文件名 + 原件缺失」，不能把附件渲染成空的一段。
 */

import { attachmentFail } from './errors.js'
import type { AttachmentDeps, AttachmentMeta, MissingOriginalReason, ParseProgress } from './types.js'
import { DEFAULT_ATTACHMENT_LIMITS, DEFAULT_PARSE_PROGRESS_VERSION } from './types.js'

export type ParseOutcome =
  | { status: 'done'; progress: ParseProgress }
  /** 取消：`progress.cursor` 是下次继续的位置，`done` 为 false */
  | { status: 'cancelled'; progress: ParseProgress }
  /** 显式降级：原件缺失 / 校验失败，不产出任何文本 */
  | {
      status: 'missing-original'
      attachmentId: string
      reason: MissingOriginalReason
      name: string
      size: number
      /** 给人看的一句话（界面应优先用自己的 i18n 键，这里保证永不为空） */
      label: string
    }

export type ParseOptions = {
  signal?: AbortSignal
  /** 覆盖批次大小（测试用小批次走完「跨批次切字符」这条路） */
  batchBytes?: number
  /** 每完成一批回调一次：调用方据此刷新进度，也可以在回调里 abort（取消的典型入口） */
  onBatch?: (progress: ParseProgress) => void | Promise<void>
  /**
   * 写进 `attachment_texts.parser_version` 的解析器版本（键 = `parse-progress@<版本>`）。
   * 缺省 `DEFAULT_PARSE_PROGRESS_VERSION`。**本文件的解码算法一变就必须显式 +1**：
   * 版本进主键，新旧各占一行，切回旧实现才有旧正文可读（回滚前置）。
   */
  parserVersion?: string
}

/** 缺原件的可见文案；永不为空串（空串正是要防的「静默当空」）。 */
export const missingOriginalLabel = (meta: Pick<AttachmentMeta, 'name' | 'size'>): string =>
  `${meta.name === '' ? '未命名附件' : meta.name}（原件缺失，仅保留 ${meta.size} 字节元数据）`

/** 原始字节摘要不符时的可见文案。 */
export const corruptOriginalLabel = (meta: Pick<AttachmentMeta, 'name'>): string =>
  `${meta.name === '' ? '未命名附件' : meta.name}（原件校验失败，已按缺失处理）`

const hexDigits = '0123456789abcdef'

const bytesToHex = (bytes: Uint8Array): string => {
  let out = ''
  for (const byte of bytes) {
    out += hexDigits[(byte >> 4) & 0xf] ?? '0'
    out += hexDigits[byte & 0xf] ?? '0'
  }
  return out
}

const hexToBytes = (hex: string): Uint8Array => {
  if (hex.length % 2 !== 0) {
    // 进度是我们自己写的，奇数长度只意味着存储被改过 —— 不能静默当成空尾巴
    attachmentFail('attachmentCorrupt', { reason: 'carry-hex-odd-length' })
  }
  const out = new Uint8Array(hex.length / 2)
  for (let index = 0; index < out.length; index += 1) {
    const value = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
    if (Number.isNaN(value)) {
      attachmentFail('attachmentCorrupt', { reason: 'carry-hex-invalid' })
    }
    out[index] = value
  }
  return out
}

/**
 * 找到「最后一个完整 UTF-8 字符」的结束位置。
 *
 * 从末尾往回看最多 3 个字节：若末尾是某个多字节序列的开头（后续字节不足），
 * 就把这段整体留作尾巴。返回 0 表示这一批全是半个字符（批次小于 4 字节时的极端情形）。
 */
export const completeUtf8Length = (bytes: Uint8Array): number => {
  const length = bytes.length
  for (let back = 1; back <= 4 && back <= length; back += 1) {
    const byte = bytes[length - back] ?? 0
    if ((byte & 0x80) === 0) {
      // 纯 ASCII：末尾是完整字符
      return length
    }
    if ((byte & 0xc0) === 0xc0) {
      // 前导字节：它需要 back 个字节（含自己）才算完整
      const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2
      return needed === back ? length : length - back
    }
    // 0x80 续字节：继续往前找前导字节
  }
  // 连续 4 个以上的续字节只可能是坏数据：整批留给 TextDecoder 生成替换字符（可见，不吞掉）
  return length
}

const concat = (head: Uint8Array, tail: Uint8Array): Uint8Array => {
  if (head.byteLength === 0) {
    return tail
  }
  const out = new Uint8Array(head.byteLength + tail.byteLength)
  out.set(head, 0)
  out.set(tail, head.byteLength)
  return out
}

/**
 * 解析一份原件。返回时 `progress` 已经落盘（`saveParseProgress`），所以进程被杀也能续。
 */
export const parseAttachment = async (
  deps: AttachmentDeps,
  attachmentId: string,
  options: ParseOptions = {}
): Promise<ParseOutcome> => {
  const limits = deps.limits ?? DEFAULT_ATTACHMENT_LIMITS
  const batchBytes =
    options.batchBytes !== undefined && options.batchBytes > 0 ? options.batchBytes : limits.parseBatchBytes
  const yieldTo = deps.yieldTo ?? (async (): Promise<void> => {})
  const parserVersion = options.parserVersion ?? DEFAULT_PARSE_PROGRESS_VERSION
  const meta = await deps.port.readMeta(attachmentId)
  if (meta === undefined) {
    // 连元数据都没有：无法降级展示，只能报错（不能凭 id 编一个文件名）
    attachmentFail('attachmentUnresolvable', { attachmentId })
  }
  const bytes = await deps.port.readOriginal(attachmentId)
  if (bytes === undefined) {
    return {
      status: 'missing-original',
      attachmentId,
      reason: 'original-missing',
      name: meta.name,
      size: meta.size,
      label: missingOriginalLabel(meta),
    }
  }
  const actual = await deps.hash(bytes)
  if (actual !== meta.sha256) {
    // 坏字节不解析：拼出来的正文会看起来像真的
    return {
      status: 'missing-original',
      attachmentId,
      reason: 'hash-mismatch',
      name: meta.name,
      size: meta.size,
      label: corruptOriginalLabel(meta),
    }
  }

  const saved = await deps.port.readParseProgress(attachmentId, parserVersion)
  const resumable =
    saved !== undefined && !saved.done && saved.cursor >= 0 && saved.cursor <= bytes.byteLength
  let cursor = resumable ? saved.cursor : 0
  let text = resumable ? saved.text : ''
  let carry = resumable ? hexToBytes(saved.carryHex) : new Uint8Array(0)

  while (cursor < bytes.byteLength) {
    if (options.signal?.aborted === true) {
      const progress: ParseProgress = {
        attachmentId,
        cursor,
        text,
        carryHex: bytesToHex(carry),
        done: false,
      }
      await deps.port.saveParseProgress(progress, parserVersion)
      return { status: 'cancelled', progress }
    }
    const end = Math.min(bytes.byteLength, cursor + batchBytes)
    const chunk = concat(carry, bytes.subarray(cursor, end))
    const completeLength = cursor + batchBytes >= bytes.byteLength ? chunk.byteLength : completeUtf8Length(chunk)
    const complete = chunk.subarray(0, completeLength)
    carry = chunk.slice(completeLength)
    // 每批新建 decoder：complete 一定以完整字符结尾，跨批不依赖 decoder 的流状态
    text += new TextDecoder('utf-8').decode(complete)
    cursor = end
    if (text.length > limits.maxParsedChars) {
      attachmentFail('attachmentParseTooLong', { attachmentId, chars: text.length, limit: limits.maxParsedChars })
    }
    const progress: ParseProgress = {
      attachmentId,
      cursor,
      text,
      carryHex: bytesToHex(carry),
      done: cursor >= bytes.byteLength,
    }
    await deps.port.saveParseProgress(progress, parserVersion)
    await options.onBatch?.(progress)
    if (progress.done) {
      return { status: 'done', progress }
    }
    await yieldTo()
  }

  // 0 字节原件或「上一轮已到末尾但 done 没写对」：收尾成 done，文本保持原样
  const progress: ParseProgress = { attachmentId, cursor, text, carryHex: bytesToHex(carry), done: true }
  await deps.port.saveParseProgress(progress, parserVersion)
  return { status: 'done', progress }
}
