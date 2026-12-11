/** DataProtectionPort contract: single-use preview confirmation tokens & fail-closed restore/archive errors. */
import type { Capability } from '@jingluo/contracts/capability'

export const DATA_PROTECTION_PORT = 'dataProtectionPort'

export type SnapshotSummary = {
  readonly snapshotId: string; readonly generation: number; readonly createdAt: number
  readonly operation: string; readonly protected: boolean
  readonly sessions: number; readonly files: number; readonly objects: number
  readonly missing: number; readonly bytes: number
  readonly valid: boolean; readonly invalidReasons: readonly string[]
}

export type DiffCount = { readonly added: number; readonly removed: number; readonly changed: number; readonly same: number }

export type RestorePreviewSummary = {
  readonly snapshotId: string; readonly sessions: number; readonly files: number; readonly missing: number
  readonly diff: { readonly sessions: DiffCount; readonly files: DiffCount } | null
}

export type RestoreConfirmation = RestorePreviewSummary & { readonly confirmToken: string }
export type RestoreResult = { readonly restored: true; readonly sessions: number; readonly files: number; readonly rollbackPointIds: readonly string[] }
export type DataProtectionCapability = { readonly snapshot: Capability; readonly restore: Capability; readonly archive: Capability }

export type DataProtectionErrorKind = 'blocked' | 'confirm-required' | 'restore-failed' | 'overwrite-not-acknowledged' | 'archive-failed'

export class DataProtectionError extends Error {
  readonly kind: DataProtectionErrorKind
  readonly phase?: string
  readonly code?: string
  readonly rollbackPointIds: readonly string[]

  constructor(
    kind: DataProtectionErrorKind,
    message: string,
    details: { phase?: string; code?: string; rollbackPointIds?: readonly string[]; cause?: unknown } = {}
  ) {
    super(message)
    if (details.cause !== undefined) (this as { cause?: unknown }).cause = details.cause
    this.name = 'DataProtectionError'
    this.kind = kind
    this.phase = details.phase
    this.code = details.code
    this.rollbackPointIds = details.rollbackPointIds ?? []
  }
}

export type SnapshotBackend = {
  list(): Promise<readonly SnapshotSummary[]>
  preview(snapshotId: string): Promise<RestorePreviewSummary>
  setProtected(snapshotId: string, value: boolean): Promise<void>
  restore(snapshotId: string): Promise<
    | { ok: true; rollbackPointIds: readonly string[]; restored: { sessions: number; files: number; missingFiles: number } }
    | { ok: false; phase: string; code: string; detail: string; rollbackPointIds: readonly string[] }
  >
}

export type ArchiveImportMode = 'merge' | 'overwrite'
export type ArchiveImportOptions = { readonly mode: ArchiveImportMode; readonly deduplicateBySessionId?: boolean }
export type ArchiveImportResult = { readonly sessions: number; readonly mergedSessions?: number; readonly skippedDuplicates?: number }

export type ArchiveBackend = {
  exportArchive(): Promise<{ fileName: string; bytes: number }>
  importArchive(file: { name: string; size: number }, options?: ArchiveImportOptions): Promise<ArchiveImportResult>
}

export interface DataProtectionPort {
  capability(): DataProtectionCapability
  listSnapshots(): Promise<readonly SnapshotSummary[]>
  previewRestore(snapshotId: string): Promise<RestoreConfirmation>
  restore(input: { snapshotId: string; confirmToken: string }): Promise<RestoreResult>
  setProtected(snapshotId: string, value: boolean): Promise<void>
  exportArchive(): Promise<{ fileName: string; bytes: number }>
  importArchive(
    input:
      | { file: { name: string; size: number }; mode?: 'overwrite'; acknowledgeOverwrite: true }
      | { file: { name: string; size: number }; mode: 'merge'; acknowledgeOverwrite?: boolean }
  ): Promise<ArchiveImportResult>
}

export const createConfirmToken = (snapshotId: string, issueSeq: number): string => `confirm:${issueSeq}:${snapshotId}`

export const DATA_PROTECTION_PORT_METHODS: readonly string[] = [
  'capability', 'listSnapshots', 'previewRestore', 'restore', 'setProtected', 'exportArchive', 'importArchive',
]
