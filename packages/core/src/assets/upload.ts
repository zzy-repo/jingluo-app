/**
 * F08 upload：把原件传到服务端并记住 file_id。
 *
 * 三条纪律：
 *   1. **同一份原件只允许一个在途请求**（进程内）。附件在输入框里是「选中即上传」，
 *      用户重复点击/重试不应打出多条请求（重复上传既浪费配额，也会让日志出现无法配对的两条）。
 *   2. 上传前**重新摘要核对**：原件被别的路径改过（导入覆盖 / 存储损坏）时传上去的是坏字节，
 *      服务端解析出的内容与界面显示的不一致 —— 这里宁可失败。
 *   3. 原件缺失时抛 `attachmentOriginalMissing`，不返回「成功但没有 serverId」的伪结果。
 *      与解析侧一致：缺原件是可见状态，由调用方展示，而不是被上传流程吞掉。
 */

import { attachmentFail } from './errors.js'
import type { AttachmentDeps, AttachmentMeta } from './types.js'

export type UploadOutcome =
  | { status: 'done'; serverId: string }
  | { status: 'cancelled' }
  | { status: 'failed'; code: 'attachmentUploadFailed'; retryable: boolean; message: string }

export type AttachmentUploaderPort = {
  /** 真正发请求的一方（F04 / 渠道适配）；返回服务端 file_id，取消时通过 signal 抛出 */
  upload: (input: { meta: AttachmentMeta; bytes: Uint8Array; signal: AbortSignal }) => Promise<string>
}

export type UploadOptions = {
  uploader: AttachmentUploaderPort
  signal?: AbortSignal
}

/** 进程内的在途表：id → 同一个 promise。为什么不用定时器清理：finally 里删，失败也会删。 */
const inFlight = new Map<string, Promise<UploadOutcome>>()

const runUpload = async (
  deps: AttachmentDeps,
  attachmentId: string,
  options: UploadOptions
): Promise<UploadOutcome> => {
  const meta = await deps.port.readMeta(attachmentId)
  if (meta === undefined) {
    attachmentFail('attachmentUnresolvable', { attachmentId })
  }
  const known = await deps.port.readServerId(attachmentId)
  if (known !== undefined && known !== '') {
    // 已经传过：同一个原件不必再传一次（重试场景下这是最常见的一步）
    return { status: 'done', serverId: known }
  }
  const bytes = await deps.port.readOriginal(attachmentId)
  if (bytes === undefined) {
    attachmentFail('attachmentOriginalMissing', { attachmentId, name: meta.name })
  }
  const actual = await deps.hash(bytes)
  if (actual !== meta.sha256) {
    attachmentFail('attachmentCorrupt', { attachmentId, expected: meta.sha256, actual })
  }
  const signal = options.signal ?? new AbortController().signal
  if (signal.aborted) {
    return { status: 'cancelled' }
  }
  let serverId: string
  try {
    serverId = await options.uploader.upload({ meta, bytes, signal })
  } catch (error) {
    if (signal.aborted) {
      return { status: 'cancelled' }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { status: 'failed', code: 'attachmentUploadFailed', retryable: true, message }
  }
  if (serverId === '') {
    // 空 id 是适配层违约：存下来会让发送链路拿着空 file_id 去请求
    return { status: 'failed', code: 'attachmentUploadFailed', retryable: false, message: 'uploader returned an empty file id' }
  }
  await deps.port.saveServerId(attachmentId, serverId)
  return { status: 'done', serverId }
}

/** 上传（或在途复用）。同一份原件的并发调用拿到同一个 promise。 */
export const uploadAttachment = async (
  deps: AttachmentDeps,
  attachmentId: string,
  options: UploadOptions
): Promise<UploadOutcome> => {
  const existing = inFlight.get(attachmentId)
  if (existing !== undefined) {
    return existing
  }
  const task = runUpload(deps, attachmentId, options)
  inFlight.set(attachmentId, task)
  try {
    return await task
  } finally {
    inFlight.delete(attachmentId)
  }
}

/** 当前是否有在途上传（释放逻辑据此避免删掉正在上传的原件）。 */
export const isUploading = (attachmentId: string): boolean => inFlight.has(attachmentId)
