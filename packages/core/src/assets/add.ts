/**
 * F08 add：把一份原件收进附件库，并登记「哪条消息用了它」。
 *
 * 次序不能反：先校验 → 再摘要 → 再落原件 → 最后登记引用。任何一步失败都不留下半个附件；
 * 登记引用放在最后，是因为「有引用但没有原件」比「有原件但没人引用」危险得多
 * （前者会让界面显示一个永远打不开的附件）。
 */

import { attachmentFail } from './errors.js'
import type { AddAttachmentInput, AddAttachmentResult, AttachmentDeps } from './types.js'
import { DEFAULT_ATTACHMENT_LIMITS } from './types.js'

/**
 * 收录一份原件。
 *
 * - 同一份原件（同一 sha256）重复收录是**幂等**的：不会再写一遍字节，只补登引用；
 *   名称以第一次收录为准（同名不同名的两份相同内容在附件库里是同一个对象）。
 * - 0 字节直接拒绝：空文件在界面上与「缺原件」不可区分，收进来就是伪成功。
 * - 超限整份拒绝，不截断。
 */
export const addAttachment = async (
  deps: AttachmentDeps,
  input: AddAttachmentInput
): Promise<AddAttachmentResult> => {
  const limits = deps.limits ?? DEFAULT_ATTACHMENT_LIMITS
  const name = input.name.trim()
  if (name === '') {
    attachmentFail('attachmentNameMissing')
  }
  if (input.sessionId === '' || input.messageId === '') {
    attachmentFail('attachmentReferenceInvalid', { sessionId: input.sessionId, messageId: input.messageId })
  }
  if (input.bytes.byteLength === 0) {
    attachmentFail('attachmentEmpty', { name })
  }
  if (input.bytes.byteLength > limits.maxOriginalBytes) {
    attachmentFail('attachmentTooLarge', {
      name,
      size: input.bytes.byteLength,
      limit: limits.maxOriginalBytes,
    })
  }

  const sha256 = await deps.hash(input.bytes)
  const id = `att:${sha256}`
  const meta = { id, name, mimeType: input.mimeType, size: input.bytes.byteLength, sha256 }
  const existing = await deps.port.readMeta(id)
  if (existing !== undefined && existing.size !== meta.size) {
    // 同一摘要却不同长度：不是重复，是摘要/存储坏了。宁可报错，也不覆盖已登记的元数据
    attachmentFail('attachmentHashCollision', { id, registered: existing.size, incoming: meta.size })
  }
  if (existing === undefined) {
    await deps.port.writeMeta(meta)
    await deps.port.writeOriginal(id, input.bytes)
  }

  const reference = { attachmentId: id, sessionId: input.sessionId, messageId: input.messageId }
  await deps.refs.add(reference)
  return { meta, reference, status: existing === undefined ? 'added' : 'deduplicated' }
}
