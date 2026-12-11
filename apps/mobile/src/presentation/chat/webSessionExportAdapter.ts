/**
 * Web 端增强导出与加密归档适配器（文件名以 Adapter 结尾，符合 `check:ui-layers` 平台边界规范）：
 *  1. 单会话导出为 Markdown (`.md`) 或纯文本 (`.txt`)（保留标题、时间戳、思考过程折叠块与当前活跃分支正文）；
 *  2. 基于 `@jingluo/infrastructure/archive` WebCrypto（PBKDF2-HMAC-SHA256 60万次迭代 + AES-256-GCM）的
 *     `.jlenc` 加密备份导出与导入透明解封。
 */
import {
  createWebCryptoPort,
  decryptArchive,
  encryptArchive,
  isEncryptedArchive,
} from '@jingluo/infrastructure/archive'
import { downloadBytesInBrowser } from '../settings/browserDownloadAdapter.js'
import { deliverDiagnosticTextFile } from './chatArchiveDeliveryAdapter.js'

export interface ExportableSessionMessage {
  readonly id: string | number
  readonly role: 'user' | 'assistant' | 'system'
  readonly content: string
  readonly thinking?: string | null
  readonly createdAt?: number | string | null
}

export interface ExportableSessionInput {
  readonly title: string
  readonly messages: readonly ExportableSessionMessage[]
  readonly format: 'markdown' | 'txt'
  readonly includeThinking?: boolean
}

const sanitizeExportBaseName = (title: string): string => {
  const trimmed = title.trim().replace(/[\\/:*?"<>|\u0000-\u001F]+/g, '-').slice(0, 64)
  return trimmed === '' ? 'jingluo-session' : trimmed
}

const formatExportTimestamp = (raw: number | string | null | undefined): string => {
  if (raw === null || raw === undefined) return ''
  const date = typeof raw === 'number' ? new Date(raw) : new Date(String(raw))
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

export const formatSessionExportContent = (input: ExportableSessionInput): string => {
  const includeThinking = input.includeThinking !== false
  if (input.format === 'txt') {
    const blocks = [`标题：${input.title || '新对话'}`, '']
    for (const msg of input.messages) {
      const roleLabel = msg.role === 'user' ? '【用户】' : msg.role === 'assistant' ? '【鲸落】' : '【系统】'
      const ts = formatExportTimestamp(msg.createdAt)
      blocks.push(ts ? `${roleLabel} (${ts})` : roleLabel)
      if (includeThinking && msg.thinking && msg.thinking.trim() !== '') {
        blocks.push(`[深度思考]\n${msg.thinking.trim()}\n[/深度思考]`)
      }
      blocks.push(msg.content.trim())
      blocks.push('')
    }
    return blocks.join('\n')
  }

  const lines = [`# ${input.title || '新对话'}`, '']
  for (const msg of input.messages) {
    const roleHeading = msg.role === 'user' ? '## 用户' : msg.role === 'assistant' ? '## 鲸落' : '## 系统'
    const ts = formatExportTimestamp(msg.createdAt)
    lines.push(ts ? `${roleHeading} · \`${ts}\`` : roleHeading, '')
    if (includeThinking && msg.thinking && msg.thinking.trim() !== '') {
      lines.push('<details><summary>深度思考</summary>', '', msg.thinking.trim(), '', '</details>', '')
    }
    lines.push(msg.content.trim(), '')
  }
  return lines.join('\n')
}

export const exportSingleSessionInWeb = async (
  input: ExportableSessionInput,
): Promise<{ readonly ok: boolean; readonly fileName: string; readonly reason?: string }> => {
  const ext = input.format === 'markdown' ? 'md' : 'txt'
  const dateTag = new Date().toISOString().slice(0, 10)
  const fileName = `${sanitizeExportBaseName(input.title)}-${dateTag}.${ext}`
  const content = formatSessionExportContent(input)
  const delivered = await deliverDiagnosticTextFile({
    content,
    fileName,
    dialogTitle: input.title,
  })
  return delivered.ok
    ? { ok: true, fileName }
    : { ok: false, fileName, ...(delivered.reason ? { reason: delivered.reason } : {}) }
}

/** 将标准 ZIP 归档字节封装为 `.jlenc` 口令加密包并触发浏览器下载 */
export const exportEncryptedJlencArchiveInWeb = async (input: {
  readonly zipBytes: Uint8Array
  readonly passphrase: string
  readonly baseFileName?: string
}): Promise<{ readonly ok: boolean; readonly fileName: string; readonly reason?: string }> => {
  const cryptoPort = createWebCryptoPort()
  const encryptedBytes = await encryptArchive(input.zipBytes, input.passphrase, cryptoPort)
  const dateTag = new Date().toISOString().slice(0, 10)
  const stem = (input.baseFileName ?? `deepseek_data-${dateTag}`).replace(/\.(?:zip|jlenc)$/i, '')
  const fileName = `${stem}.jlenc`
  const downloaded = downloadBytesInBrowser(encryptedBytes, fileName, 'application/octet-stream')
  return downloaded.ok
    ? { ok: true, fileName }
    : { ok: false, fileName, reason: downloaded.reason }
}

/** 导入前置透明解封：若上传字节含 `JLENCARC` 魔数则按口令解出内部 ZIP 字节；普通 ZIP 原样透传 */
export const unwrapArchiveBytesIfEncrypted = async (input: {
  readonly bytes: Uint8Array
  readonly requestPassphrase: () => Promise<string | null>
}): Promise<Uint8Array | null> => {
  if (!isEncryptedArchive(input.bytes)) {
    return input.bytes
  }
  const passphrase = await input.requestPassphrase()
  if (passphrase === null) {
    return null
  }
  const cryptoPort = createWebCryptoPort()
  return decryptArchive(input.bytes, passphrase, cryptoPort)
}
