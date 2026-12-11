import {
  ARCHIVE_FORMAT_VERSION,
  DEFAULT_ARCHIVE_LIMITS,
  INDEX_PATH,
  MANIFEST_PATH,
  USER_PATH,
  assertPathSafe,
  encodeArchive,
  historyFail,
  parseSessionPath,
  sessionFilesDir,
  type ArchiveEntry,
  type ArchiveSession,
} from '@jingluo/core/history'

import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'

import { checkManifest, readSessionFile, readSessionIndex } from '../../../../../src/services/chat/history/schema.js'
import { toLocalSessionResult } from '../../../../../src/services/chat/history/toLocal.js'
import { sessionToArchiveSession } from '../../shell/adapters/historyDeps.js'

const readJson = (entry: ArchiveEntry): unknown =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes)) as unknown

/** Recognize the official-compatible standalone v3 format by content, not by name or MIME. */
export const deepSeekHistoryManifest = (bytes: Uint8Array): object | null => {
  if (bytes.byteLength > DEFAULT_ARCHIVE_LIMITS.maxEntryBytes) {
    return null
  }
  let manifest: unknown
  try {
    manifest = readJson({ path: MANIFEST_PATH, bytes })
  } catch {
    return null
  }
  return manifest !== null && typeof manifest === 'object' && Object.hasOwn(manifest, 'export_format_version') &&
    !Object.hasOwn(manifest, 'formatVersion') ? manifest : null
}

export const normalizeDeepSeekHistory = (entries: readonly ArchiveEntry[]): readonly ArchiveEntry[] => {
  const manifestEntry = entries.find(({ path }) => path === MANIFEST_PATH)
  const manifest = manifestEntry === undefined ? null : deepSeekHistoryManifest(manifestEntry.bytes)
  if (manifest === null) {
    // Let the native F09 inspector report a missing or malformed manifest as before.
    return entries
  }

  // Validate all source entries, including metadata that will not appear in the F09 output.
  const limits = DEFAULT_ARCHIVE_LIMITS
  if (entries.length > limits.maxEntries) {
    historyFail('archiveTooManyEntries')
  }
  const byPath = new Map<string, Uint8Array>()
  let total = 0
  for (const { path, bytes } of entries) {
    if (path.includes('\\')) {
      historyFail('archivePathUnsafe')
    }
    assertPathSafe(path, limits.maxPathBytes)
    if (byPath.has(path)) {
      historyFail('archiveEntryDuplicated')
    }
    if (bytes.byteLength > limits.maxEntryBytes) {
      historyFail('archiveEntryTooLarge')
    }
    total += bytes.byteLength
    if (total > limits.maxTotalBytes) {
      historyFail('archiveTooLarge')
    }
    byPath.set(path, bytes)
  }
  checkManifest(manifest)

  const sessions: ArchiveSession[] = []
  const originals = new Map<string, Uint8Array>()
  const messageCounts = new Map<string, number>()
  const referencedPaths = new Map<string, string>()
  const attachmentMetadata = new Map<string, { file_size: number; is_image: boolean }>()
  const indexBytes = byPath.get(INDEX_PATH)
  if (indexBytes === undefined) {
    return historyFail('archiveUnreadable', { reason: 'v3-index-mismatch' })
  }
  const index = readSessionIndex(readJson({ path: INDEX_PATH, bytes: indexBytes }))
  for (const entry of entries) {
    const id = parseSessionPath(entry.path)
    if (id !== null) {
      const source = readSessionFile(readJson(entry))
      const result = toLocalSessionResult(source)
      if (!result.ok || result.skipped.length > 0 || result.session.session.id !== id) {
        return historyFail('archiveSessionInvalid')
      }
      messageCounts.set(id, source.messages.length)
      const local = result.session.session
      const session = sessionToArchiveSession({
        ...local,
        messages: local.messages.map((message) => message.role === 'assistant' ? message : {
          ...message,
          // F09 reconstructs image identity from MIME; v3 only has is_image.
          files: message.files.map((file) => file.isImage && file.mimeType === ''
            ? { ...file, mimeType: 'image/*' }
            : file),
        }),
      })
      if (sessions.length >= limits.maxSessions || session.messages.length > limits.maxMessagesPerSession) {
        historyFail('archiveSessionInvalid')
      }
      sessions.push(session)
      for (const message of source.messages) {
        for (const fragment of message.fragments) {
          if (fragment.type !== 'FILE') continue
          for (const file of fragment.files) {
            const previous = attachmentMetadata.get(file.id)
            if (previous !== undefined &&
              (previous.file_size !== file.file_size || previous.is_image !== file.is_image)) {
              historyFail('archiveAttachmentReferenceInvalid')
            }
            attachmentMetadata.set(file.id, file)
            const path = file.export_path?.normalize('NFC')
            if (path === undefined) continue // Metadata-only attachment.
            assertPathSafe(path, limits.maxPathBytes)
            if (message.role !== 'USER' || !path.startsWith(sessionFilesDir(id)) ||
              (referencedPaths.get(path) ?? file.id) !== file.id) {
              historyFail('archiveAttachmentReferenceInvalid')
            }
            referencedPaths.set(path, file.id)
            const bytes = byPath.get(path)
            if (bytes === undefined) continue // Legacy v3 permits a missing original; keep metadata.
            if (bytes.byteLength !== file.file_size) {
              historyFail('archiveAttachmentReferenceInvalid')
            }
            const existing = originals.get(file.id)
            if (existing !== undefined && (existing.length !== bytes.length || existing.some((byte, i) => byte !== bytes[i]))) {
              historyFail('archiveAttachmentReferenceInvalid')
            }
            originals.set(file.id, bytes)
          }
        }
      }
    }
  }
  // Match by name and reference rather than a particular writer's ZIP entry order.
  // Account metadata is the only intentionally excluded document; never parse or persist it.
  for (const path of byPath.keys()) {
    if (path !== MANIFEST_PATH && path !== INDEX_PATH && path !== USER_PATH &&
      parseSessionPath(path) === null && !referencedPaths.has(path)) {
      historyFail('archiveUnreadable', { reason: 'unexpected-v3-entry' })
    }
  }
  if (new Set(index.map(({ id }) => id)).size !== index.length || index.length !== messageCounts.size ||
    index.some(({ id, message_count }) => messageCounts.get(id) !== message_count)) {
    historyFail('archiveUnreadable', { reason: 'v3-index-mismatch' })
  }

  // V3 has no embedded hashes. Fingerprint the ZIP-validated bytes for F09's
  // collision check, protected staging, and attachment store; absent bytes stay unhashed.
  const hashes = new Map([...originals].map(([id, bytes]) => [id, sha256Hex(bytes)]))
  const document = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    requiredFeatures: [],
    sessions: sessions.map((session) => ({
      ...session,
      messages: session.messages.map((message) => ({
        ...message,
        attachments: message.attachments.map((attachment) => ({
          ...attachment,
          sha256: hashes.get(attachment.id) ?? null,
        })),
      })),
    })),
  }
  return encodeArchive(document, originals)
}
