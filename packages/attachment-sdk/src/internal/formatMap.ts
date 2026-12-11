/**
 * 文件名 / MIME → 原生格式。
 *
 * 只做**同步**判定（`ParserPort.accepts` 是同步的），不读内容、不看魔数：
 * 内容判别交给解析器实现自己（读错了字节，报的是 `corrupt`，不是「我不能认这个文件」）。
 *
 * 顺序：先扩展名，再 MIME 精确表，最后 `text/*` 兜底成 txt。扩展名优先是有意的 ——
 * `expo-document-picker` 在部分 Android 机型上给的 MIME 是 `application/octet-stream`，
 * 但文件名通常是对的。
 */
import { fileExtensionOf } from '@jingluo/contracts/attachments'

import type { NativeAttachmentFormat } from '../ports/nativeAttachmentHost.js'

/**
 * 协议里存在的**全部**格式，唯一真源：新增一种格式先加这里，路由表与引擎版本表都按它校验。
 * 注意这**不是**「本宿主声明了什么」—— 声明的格式来自宿主的 `formats` 字段。
 */
export const ALL_NATIVE_FORMATS: readonly NativeAttachmentFormat[] = [
  'pdf',
  'docx',
  'doc',
  'xlsx',
  'xls',
  'pptx',
  'ppt',
  'txt',
  'md',
  'html',
]

const BY_EXTENSION: Readonly<Record<string, NativeAttachmentFormat>> = {
  pdf: 'pdf',
  docx: 'docx',
  doc: 'doc',
  xlsx: 'xlsx',
  xls: 'xls',
  pptx: 'pptx',
  ppt: 'ppt',
  txt: 'txt',
  log: 'txt',
  md: 'md',
  markdown: 'md',
  htm: 'html',
  html: 'html',
}

const BY_MIME: Readonly<Record<string, NativeAttachmentFormat>> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-powerpoint': 'ppt',
  'text/markdown': 'md',
  'text/html': 'html',
  'text/plain': 'txt',
}

/** 认不出来时返回 null（= 本宿主不接收），**不要**兜底成 txt —— 那会把二进制当文本抽成垃圾。 */
export const formatOf = (file: {
  readonly name: string
  readonly mimeType: string
}): NativeAttachmentFormat | null => {
  const byExtension = BY_EXTENSION[fileExtensionOf(file.name)]
  if (byExtension !== undefined) return byExtension
  const mime = file.mimeType.toLowerCase()
  const byMime = BY_MIME[mime]
  if (byMime !== undefined) return byMime
  if (mime.startsWith('text/')) return 'txt'
  return null
}
