/**
 * F08 resolve：把「附件 id」变成界面/上下文能用的东西。
 *
 * 唯一的硬要求：**缺原件必须是可见状态，不能变成空文本**（E10 / 06 卷 4.3.2）。
 * 所以返回值是判别联合：`missing` 分支根本没有 `bytes` 字段，调用方在类型层面就拿不到
 * 「一段空字符串」；它必须去读 `label` 并把它显示出来。
 *
 * 摘要核对也放在这里：存储里的字节和登记的 sha256 不一致时按 `hash-mismatch` 降级，
 * 而不是把可疑字节交给正文/上下文（那会让用户以为自己打开的是原件）。
 */

import { attachmentFail } from './errors.js'
import { corruptOriginalLabel, missingOriginalLabel } from './parse.js'
import type { AttachmentDeps, ResolvedAttachment } from './types.js'

export const resolveAttachment = async (deps: AttachmentDeps, attachmentId: string): Promise<ResolvedAttachment> => {
  const meta = await deps.port.readMeta(attachmentId)
  if (meta === undefined) {
    // 连元数据都没有：既没有名称也没有字节，无法降级展示
    attachmentFail('attachmentUnresolvable', { attachmentId })
  }
  const bytes = await deps.port.readOriginal(attachmentId)
  if (bytes === undefined) {
    return { state: 'missing', meta, reason: 'original-missing', label: missingOriginalLabel(meta) }
  }
  const actual = await deps.hash(bytes)
  if (actual !== meta.sha256) {
    return { state: 'missing', meta, reason: 'hash-mismatch', label: corruptOriginalLabel(meta) }
  }
  return { state: 'present', meta, bytes }
}

/**
 * 解析结果的「可展示文本」：完成 → 正文；缺原件 → 可见提示。
 * 存在的意义是让调用方**没有**「拿不到就返回空串」这条捷径可用。
 */
export const displayTextOf = (resolved: ResolvedAttachment): string =>
  resolved.state === 'present' ? new TextDecoder('utf-8').decode(resolved.bytes) : resolved.label
