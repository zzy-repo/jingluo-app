import type { SecureStorePort } from '@jingluo/contracts/security'
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import { applySqliteSchema, TABLE_SCHEMAS } from '@jingluo/infrastructure/storage/sqlite/dbSchema'
import {
  createSqliteSessionRepository,
  readFileObjectBytes,
  writeFileObjectRow,
  type ContentStoreBinding,
} from '@jingluo/infrastructure/storage/sqlite/repository'

/** Initialize only the isolated driver, rejecting unsupported metadata before any DDL. */
export const prepareRecoveryWorkspaceSchema = async (driver: Parameters<typeof applySqliteSchema>[0]): Promise<void> => {
  const catalog = await driver.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
  const tables = await catalog.all([])
  if (tables.length > 0) {
    const schema = await driver.prepare('SELECT table_name, schema_version FROM schema_tables')
    const entries = await schema.all([])
    const invalid = entries.some((row) => {
      const current = TABLE_SCHEMAS.find((known) => known.table === row.table_name)
      const version = Number(row.schema_version)
      return current === undefined || !Number.isSafeInteger(row.schema_version) || version < 1 || version > current.version
    })
    if (invalid) throw new Error('isolation-schema-unsupported')
  }
  await applySqliteSchema(driver)
}

export const RECOVERY_WORKSPACE_DB = 'jingluo-isolated-recovery-v1.db'
export const RECOVERY_WORKSPACE_DIRECTORY = 'jingluo-isolated-recovery-v1'
const ACTIVE_KEY = 'jingluo.isolated-recovery-v1.selected'
const ESTABLISHED_KEY = 'jingluo.isolated-recovery-v1.established'
export const RECOVERY_WORKSPACE_RECONCILED_KEY = 'jingluo.isolated-recovery-v1.reconciled'
export const RECOVERY_REPROBE_BACKOFF_KEY = 'jingluo.isolated-recovery-v1.reprobe-backoff'
export const RECOVERY_WORKSPACE_CREDENTIAL_PREFIX = 'jingluo.isolated.recovery.credentials'
export const RECOVERY_WORKSPACE_CONTROL_PREFIX = 'jingluo.isolated.recovery.control'

const RECOVERABLE_STATIC_CREDENTIAL_KEYS: readonly string[] = [
  'jingluo.models.credential.builtin',
  'jingluo.models.credential.thirdparty',
  'jingluo.models.credential.deepseek-official',
  'jingluo.models.credential.ours',
  'jingluo.models.credential.deepseek',
  'jingluo.models.credential.openai',
  'jingluo.models.credential.anthropic',
  'jingluo.backup.keyRef.v1',
  'jingluo.install.lastBuild',
  'jingluo.acct.v1.index',
] as const

/** Base cooldown (30 min) after falling into isolated recovery on the same build; scales 4x per retry up to 24h. */
export const RECOVERY_REPROBE_BASE_COOLDOWN_MS = 30 * 60_000
export const RECOVERY_REPROBE_MAX_COOLDOWN_MS = 24 * 60 * 60_000
/** Tightened cold-start probe budgets used only when re-probing primary for an already-isolated workspace user. */
export const RECOVERY_REPROBE_FAST_READ_TIMEOUT_MS = 5_000
export const RECOVERY_REPROBE_STAGED_OPEN_TIMEOUT_MS = 6_000

export type RecoveryReprobeBackoffState = {
  readonly failedAt: number
  readonly consecutiveFailures: number
  readonly buildId: string
  readonly failureCode?: string
}

export const computeRecoveryReprobeCooldownMs = (
  consecutiveFailures: number,
  baseCooldownMs = RECOVERY_REPROBE_BASE_COOLDOWN_MS,
  maxCooldownMs = RECOVERY_REPROBE_MAX_COOLDOWN_MS,
): number => {
  if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) return 0
  const base = Math.max(0, Math.floor(baseCooldownMs))
  const cap = Math.max(base, Math.floor(maxCooldownMs))
  if (base === 0) return 0
  const exponent = Math.min(Math.max(0, Math.floor(consecutiveFailures) - 1), 6)
  return Math.min(cap, base * 4 ** exponent)
}

export const readRecoveryReprobeBackoff = async (
  store: SecureStorePort,
): Promise<RecoveryReprobeBackoffState | null> => {
  try {
    const raw = await store.get(RECOVERY_REPROBE_BACKOFF_KEY)
    if (typeof raw !== 'string' || raw.length === 0) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const failedAt = record.failedAt
    const consecutiveFailures = record.consecutiveFailures
    const buildId = typeof record.buildId === 'string' ? record.buildId : ''
    const failureCode = typeof record.failureCode === 'string' && record.failureCode.length > 0 ? record.failureCode : undefined
    if (
      typeof failedAt !== 'number' ||
      !Number.isSafeInteger(failedAt) ||
      failedAt <= 0 ||
      typeof consecutiveFailures !== 'number' ||
      !Number.isSafeInteger(consecutiveFailures) ||
      consecutiveFailures < 1
    ) {
      return null
    }
    return {
      failedAt,
      consecutiveFailures,
      buildId,
      ...(failureCode === undefined ? {} : { failureCode }),
    }
  } catch {
    return null
  }
}

const writeRecoveryReprobeBackoff = async (
  store: SecureStorePort,
  state: RecoveryReprobeBackoffState,
): Promise<void> => {
  try {
    await store.set(RECOVERY_REPROBE_BACKOFF_KEY, JSON.stringify(state))
  } catch {
    // Advisory backoff metadata must never block opening the isolated workspace.
  }
}

/** Clear the cold-start reprobe backoff cooldown so an explicit user retry immediately reprobes primary with full budget. */
export const clearRecoveryReprobeCooldown = async (store: SecureStorePort): Promise<void> => {
  try {
    await store.remove(RECOVERY_REPROBE_BACKOFF_KEY)
  } catch {
    // Advisory cleanup only.
  }
}

const extractFailureCode = (error: unknown): string | undefined => {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code
  if (typeof code === 'string' && code.length > 0) return code
  const kind = (error as { readonly kind?: unknown } | null | undefined)?.kind
  if (typeof kind === 'string' && kind.length > 0) return `secure-store-${kind}`
  return undefined
}

export const readRecoveryWorkspaceSelected = async (store: SecureStorePort): Promise<boolean> => {
  try {
    return (await store.get(ACTIVE_KEY)) === 'yes'
  } catch {
    return false
  }
}

export const hasRecoveryWorkspace = async (store: SecureStorePort): Promise<boolean> => {
  try {
    return (await store.get(ESTABLISHED_KEY)) === 'yes'
  } catch {
    return false
  }
}

export const selectRecoveryWorkspace = async (store: SecureStorePort, enabled: boolean): Promise<void> => {
  if (enabled) {
    await store.set(ESTABLISHED_KEY, 'yes')
    await store.set(ACTIVE_KEY, 'yes')
    await store.remove(RECOVERY_WORKSPACE_RECONCILED_KEY).catch(() => undefined)
    return
  }
  try {
    await store.remove(ACTIVE_KEY)
    await store.remove(RECOVERY_REPROBE_BACKOFF_KEY).catch(() => undefined)
  } catch {
    // Keystore unavailability after Phone Clone / container migration must never block primary workspace recovery.
  }
}

export const needsRecoveryWorkspaceReconcile = async (store: SecureStorePort): Promise<boolean> => {
  if (!(await hasRecoveryWorkspace(store))) return false
  if (await readRecoveryWorkspaceSelected(store)) return true
  try {
    return (await store.get(RECOVERY_WORKSPACE_RECONCILED_KEY)) !== 'yes'
  } catch {
    return true
  }
}

export const markRecoveryWorkspaceReconciled = async (store: SecureStorePort): Promise<void> => {
  try {
    await store.set(RECOVERY_WORKSPACE_RECONCILED_KEY, 'yes')
  } catch {
    // Advisory short-circuit marker only; primary startup must never fail if Keystore rejects it.
  }
}

export const canUseRecoveryWorkspaceFor = (code: string): boolean =>
  /^legacy-migration-(?:refused|failed|interrupted(?:-backup-available)?)$/u.test(code) ||
  /^legacy-store-(?:unreadable|version-unknown|probe-failed|capability-blocked)(?:-backup-(?:available|unknown))?$/u.test(code) ||
  code === 'first-run-marker-write-failed' ||
  code === 'main-database-unverified' ||
  code === 'backup-recovery-unverified' ||
  /^sqlite-(?:open|pragma|verify|schema|revision)-failed$/u.test(code) ||
  code === 'file-objects-migration-failed' ||
  code === 'pending-import-settle-failed' ||
  code === 'isolated-merge-failed' ||
  code === 'environment-assembly-failed' ||
  code === 'port-assembly-failed' ||
  /^secure-store-(?:unavailable|corrupt|denied)$/u.test(code) ||
  /^native-bridge-(?:marker-missing|source-missing|verify-failed)$/u.test(code) ||
  code === 'native-staged-object-store-missing' ||
  /^startup-(?:session-list-unreadable|session-unreadable|migrated-sessions-missing|data-unreadable)$/u.test(code)

export type RecoveryReprobeReason = 'build-upgrade' | 'manual' | 'cooldown-expired'

export type RecoveryReprobeContext = {
  readonly reason: RecoveryReprobeReason
}

export type RecoveryWorkspaceReprobe<T> = {
  /** Attempt to open the primary workspace when isolated recovery was previously selected. */
  readonly attempt: (context?: RecoveryReprobeContext) => Promise<T>
  /** Return true when the primary failure remains eligible for isolated fallback; false rethrows. */
  readonly onFailure?: (error: unknown) => boolean
  /** Invoked before clearing the isolated selector so isolated records can merge into primary first. */
  readonly onRecovered?: (primaryValue: T) => Promise<void>
  /** Installed app version/build identity; a version change immediately bypasses reprobe cooldown. */
  readonly buildId?: string
  readonly now?: () => number
  readonly baseCooldownMs?: number
  readonly maxCooldownMs?: number
  /** Observational hook fired when synchronous cold-start reprobing is skipped during active cooldown. */
  readonly onSkipped?: (state: RecoveryReprobeBackoffState) => void
}

/**
 * Open either the primary or isolated recovery workspace.
 * Without `reprobePrimary`, restarts stay on the selected isolated workspace without probing `primary()`.
 * With `reprobePrimary`, startup attempts to heal back to `primary` subject to exponential backoff on the
 * same `buildId` (immediately bypassing cooldown after an app version update), runs `onRecovered` (merging
 * isolated conversations/credentials), and clears the isolated selector only after recovery succeeds.
 */
export const openSelectedWorkspace = async <T>(ports: {
  readonly control: SecureStorePort
  readonly primary: () => Promise<T>
  readonly isolated: () => Promise<T>
  readonly onPrimaryFailure: (error: unknown) => boolean
  readonly reprobePrimary?: RecoveryWorkspaceReprobe<T>
}): Promise<{ readonly value: T; readonly isolated: boolean }> => {
  const now = ports.reprobePrimary?.now ?? Date.now
  const currentBuildId = ports.reprobePrimary?.buildId ?? ''
  const previouslySelected = await readRecoveryWorkspaceSelected(ports.control)
  if (!previouslySelected) {
    let initialFailureCode: string | undefined
    try {
      return { value: await ports.primary(), isolated: false }
    } catch (error) {
      if (!ports.onPrimaryFailure(error)) throw error
      initialFailureCode = extractFailureCode(error)
    }
    // Record the selection before exposing writable ports. Losing this write must not strand new records.
    await selectRecoveryWorkspace(ports.control, true)
    await writeRecoveryReprobeBackoff(ports.control, {
      failedAt: now(),
      consecutiveFailures: 1,
      buildId: currentBuildId,
      ...(initialFailureCode === undefined ? {} : { failureCode: initialFailureCode }),
    })
  } else if (ports.reprobePrimary !== undefined) {
    const priorBackoff = await readRecoveryReprobeBackoff(ports.control)
    const sameBuild = priorBackoff !== null && priorBackoff.buildId === currentBuildId
    const cooldownMs =
      priorBackoff === null
        ? 0
        : computeRecoveryReprobeCooldownMs(
            priorBackoff.consecutiveFailures,
            ports.reprobePrimary.baseCooldownMs,
            ports.reprobePrimary.maxCooldownMs,
          )
    const checkNow = now()
    const inCooldown =
      sameBuild &&
      priorBackoff !== null &&
      checkNow >= priorBackoff.failedAt &&
      checkNow - priorBackoff.failedAt < cooldownMs

    if (inCooldown && priorBackoff !== null) {
      try {
        ports.reprobePrimary.onSkipped?.(priorBackoff)
      } catch {
        // Observational only.
      }
    } else {
      const reason: RecoveryReprobeReason =
        priorBackoff === null ? 'manual' : !sameBuild ? 'build-upgrade' : 'cooldown-expired'
      try {
        const recovered = await ports.reprobePrimary.attempt({ reason })
        await ports.reprobePrimary.onRecovered?.(recovered)
        await selectRecoveryWorkspace(ports.control, false)
        return { value: recovered, isolated: false }
      } catch (error) {
        const allowFallback = (ports.reprobePrimary.onFailure ?? ports.onPrimaryFailure)(error)
        if (!allowFallback) throw error
        const failureCode = extractFailureCode(error)
        await writeRecoveryReprobeBackoff(ports.control, {
          failedAt: now(),
          consecutiveFailures: sameBuild && priorBackoff !== null ? priorBackoff.consecutiveFailures + 1 : 1,
          buildId: currentBuildId,
          ...(failureCode === undefined ? {} : { failureCode }),
        })
      }
    }
  }
  return { value: await ports.isolated(), isolated: true }
}

const stableSerialize = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`).join(',')}}`
}

const collectSessionAttachmentIds = (session: Record<string, unknown>): readonly string[] => {
  const messages = session.messages
  if (!Array.isArray(messages)) return []
  const ids = new Set<string>()
  for (const item of messages) {
    if (typeof item !== 'object' || item === null) continue
    const files = (item as { readonly files?: unknown }).files
    if (!Array.isArray(files)) continue
    for (const file of files) {
      if (typeof file === 'object' && file !== null && typeof (file as { readonly id?: unknown }).id === 'string') {
        const id = (file as { readonly id: string }).id
        if (id.length > 0) ids.add(id)
      }
    }
  }
  return [...ids]
}

const tableExists = async (driver: SqliteDriverPort, tableName: string): Promise<boolean> => {
  try {
    const stmt = await driver.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    return (await stmt.get([tableName])) !== undefined
  } catch {
    return false
  }
}

const sanitizeCredentialSegment = (raw: string): string => raw.replace(/[^A-Za-z0-9._-]/g, '.')

const VALID_SECURE_KEY = /^[A-Za-z0-9._-]+$/

/**
 * Resiliently discover candidate credential keys in the isolated SecureStore without EVER failing
 * if `isolatedCredentials.keys()` throws `SecureStoreError('unavailable')` (e.g. unindexed `expo-secure-store`).
 * Combines:
 *   1. `isolatedCredentials.keys()` (when supported / indexed);
 *   2. Static well-known credential keys across releases;
 *   3. Dynamic custom model `sourceId` entries stored in the isolated SQLite `settings` table;
 *   4. Dynamic `jingluo.acct.v1.session.<id>` & `jingluo.acct.v1.modelkey.<id>` slots expanded from `jingluo.acct.v1.index`.
 */
const discoverRecoverableCredentialKeys = async (
  isolatedCredentials: SecureStorePort,
  isolatedDriver: SqliteDriverPort,
): Promise<readonly string[]> => {
  const candidates = new Set<string>()

  try {
    const enumerated = await isolatedCredentials.keys()
    for (const k of enumerated) {
      if (typeof k === 'string' && VALID_SECURE_KEY.test(k) && k !== '__jingluo_key_index_v1__') {
        candidates.add(k)
      }
    }
  } catch {
    // Unindexed expo-secure-store throws `SecureStoreError('unavailable')`; fall back to deterministic probing below.
  }

  for (const staticKey of RECOVERABLE_STATIC_CREDENTIAL_KEYS) {
    candidates.add(staticKey)
  }

  // Extract any custom model sourceId referenced in isolated SQLite settings.
  if (await tableExists(isolatedDriver, 'settings')) {
    try {
      const stmt = await isolatedDriver.prepare(
        "SELECT value FROM settings WHERE key LIKE '%model%' OR key LIKE '%source%' LIMIT 32",
      )
      const rows = await stmt.all([])
      for (const row of rows) {
        if (typeof row.value !== 'string' || row.value.length === 0) continue
        try {
          const parsed: unknown = JSON.parse(row.value)
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const sourceId = (parsed as { readonly sourceId?: unknown }).sourceId
            if (typeof sourceId === 'string' && sourceId.trim().length > 0) {
              const candidate = `jingluo.models.credential.${sanitizeCredentialSegment(sourceId.trim())}`
              if (VALID_SECURE_KEY.test(candidate)) candidates.add(candidate)
            }
          }
        } catch {
          // Non-JSON setting value; ignore.
        }
      }
    } catch {
      // Best-effort custom source discovery only.
    }
  }

  // Expand account session & modelKey slots from `jingluo.acct.v1.index` if present in isolated credentials.
  try {
    const rawAcctIndex = await isolatedCredentials.get('jingluo.acct.v1.index')
    if (typeof rawAcctIndex === 'string' && rawAcctIndex.trim() !== '') {
      const parsed: unknown = JSON.parse(rawAcctIndex)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item !== 'string' || item.trim() === '') continue
          const safeId = sanitizeCredentialSegment(item.trim())
          if (safeId.length === 0) continue
          candidates.add(`jingluo.acct.v1.session.${safeId}`)
          candidates.add(`jingluo.acct.v1.modelkey.${safeId}`)
        }
      }
    }
  } catch {
    // Ignore missing or unreadable account index slot.
  }

  return [...candidates].sort()
}

export type IsolatedWorkspaceMergeInput = {
  readonly primaryDriver: SqliteDriverPort
  readonly isolatedDriver: SqliteDriverPort
  readonly primaryObjects?: ContentStoreBinding
  readonly isolatedObjects?: ContentStoreBinding
  readonly primaryCredentials?: SecureStorePort
  readonly isolatedCredentials?: SecureStorePort
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  readonly now?: () => number
}

export type IsolatedWorkspaceMergeReport = {
  readonly mergedSessions: number
  readonly skippedIdenticalSessions: number
  readonly forkedConflictingSessions: number
  readonly mergedAttachments: number
  readonly mergedCredentialKeys: number
  readonly failedSessions?: number
}

/**
 * Idempotently merge sessions, attachment originals/parsed texts, session memories, and non-conflicting
 * credentials created inside the isolated recovery workspace back into the primary workspace.
 * Primary records and primary login/API credentials always take precedence and are never overwritten.
 */
export const mergeIsolatedWorkspaceIntoPrimary = async (
  input: IsolatedWorkspaceMergeInput,
): Promise<IsolatedWorkspaceMergeReport> => {
  let mergedSessions = 0
  let skippedIdenticalSessions = 0
  let forkedConflictingSessions = 0
  let mergedAttachments = 0
  let mergedCredentialKeys = 0
  let failedSessions = 0
  const clock = input.now ?? Date.now
  const hashBytes = input.hasher ?? (async (bytes: Uint8Array) => sha256Hex(bytes))

  if (await tableExists(input.isolatedDriver, 'sessions')) {
    const listStmt = await input.isolatedDriver.prepare('SELECT id FROM sessions ORDER BY created_at ASC, id ASC')
    const isolatedRows = await listStmt.all([])
    if (isolatedRows.length > 0) {
      const isolatedRepo = createSqliteSessionRepository(input.isolatedDriver, {
        ...(input.isolatedObjects === undefined ? {} : { objects: input.isolatedObjects }),
        ...(input.hasher === undefined ? {} : { hasher: input.hasher }),
        ...(input.now === undefined ? {} : { now: input.now }),
      })
      const primaryRepo = createSqliteSessionRepository(input.primaryDriver, {
        ...(input.primaryObjects === undefined ? {} : { objects: input.primaryObjects }),
        ...(input.hasher === undefined ? {} : { hasher: input.hasher }),
        ...(input.now === undefined ? {} : { now: input.now }),
      })
    const hasIsolatedTexts = await tableExists(input.isolatedDriver, 'attachment_texts')
    const hasPrimaryTexts = await tableExists(input.primaryDriver, 'attachment_texts')
    const hasIsolatedMemory = await tableExists(input.isolatedDriver, 'session_memory')
    const hasPrimaryMemory = await tableExists(input.primaryDriver, 'session_memory')
    const hasPrimaryFileObjects = await tableExists(input.primaryDriver, 'file_objects')
    const hasIsolatedFileObjects = await tableExists(input.isolatedDriver, 'file_objects')
    const checkPrimaryFileStmt = hasPrimaryFileObjects
      ? await input.primaryDriver.prepare('SELECT attachment_id FROM file_objects WHERE attachment_id = ?')
      : null

    for (const row of isolatedRows) {
      const sourceId = typeof row.id === 'string' ? row.id : ''
      if (sourceId.length === 0) continue
      try {
        const loaded = await isolatedRepo.loadSession(sourceId)
        if (loaded === undefined) continue

        let targetId = sourceId
        let targetSession: Record<string, unknown> = { ...(loaded as Record<string, unknown>), id: targetId }
        const existingPrimary = await primaryRepo.loadSession(sourceId)
        let forked = false

        if (existingPrimary !== undefined) {
          if (stableSerialize(existingPrimary) === stableSerialize(targetSession)) {
            skippedIdenticalSessions += 1
            continue
          }
          let suffix = 1
          let alreadyForkedIdentical = false
          for (;;) {
            const candidateId = suffix === 1 ? `${sourceId}-recovered` : `${sourceId}-recovered-${suffix}`
            const candidateSession = { ...(loaded as Record<string, unknown>), id: candidateId }
            const existingCandidate = await primaryRepo.loadSession(candidateId)
            if (existingCandidate === undefined) {
              targetId = candidateId
              targetSession = candidateSession
              forked = true
              break
            }
            if (stableSerialize(existingCandidate) === stableSerialize(candidateSession)) {
              alreadyForkedIdentical = true
              break
            }
            suffix += 1
          }
          if (alreadyForkedIdentical) {
            skippedIdenticalSessions += 1
            continue
          }
        }

        // 先按原始 Uint8Array 读取待搬运附件原件，彻底绕过 React Native 不支持的
        // `new Blob([Uint8Array])` 与 `Blob.prototype.arrayBuffer()`（见 sqliteTargetPorts.ts）。
        const attachmentIds = collectSessionAttachmentIds(targetSession)
        const pendingFiles: { readonly id: string; readonly bytes: Uint8Array; readonly mimeType: string }[] = []
        if (hasPrimaryFileObjects && hasIsolatedFileObjects && checkPrimaryFileStmt !== null) {
          for (const attId of attachmentIds) {
            try {
              const existingRow = await checkPrimaryFileStmt.get([attId])
              if (existingRow !== undefined) continue
              const isolatedFile = await readFileObjectBytes(input.isolatedDriver, input.isolatedObjects, attId)
              if (isolatedFile !== undefined) {
                pendingFiles.push({
                  id: attId,
                  bytes: isolatedFile.bytes,
                  mimeType: isolatedFile.mimeType || 'application/octet-stream',
                })
              }
            } catch {
              // 单份损坏或缺失的原件绝不阻断会话正文与其余附件合并回主库。
            }
          }
        }

        // 先落盘会话与 attachment_meta（满足 file_objects 外键 REFERENCES attachment_meta(id)）。
        await primaryRepo.saveSession(targetSession as { id: string }, [])

        for (const file of pendingFiles) {
          try {
            const published =
              input.primaryObjects !== undefined
                ? await (async () => {
                    const receipt = await input.primaryObjects!.store.putObject(
                      input.primaryObjects!.scopeId,
                      file.bytes,
                    )
                    return {
                      sha256: receipt.sha256,
                      byteLength: receipt.byteLength,
                      storagePath: receipt.storagePath,
                      deduplicated: receipt.deduplicated,
                    }
                  })()
                : {
                    sha256: await hashBytes(file.bytes),
                    byteLength: file.bytes.byteLength,
                    storagePath: null,
                    deduplicated: false,
                  }
            await writeFileObjectRow(input.primaryDriver, {
              attachmentId: file.id,
              mimeType: file.mimeType,
              bytes: file.bytes,
              published,
              createdAt: clock(),
            })
            mergedAttachments += 1
          } catch {
            // 单份原件落盘异常不回滚已恢复的会话正文与其余原件。
          }
        }

        if (forked) {
          forkedConflictingSessions += 1
        } else {
          mergedSessions += 1
        }

        if (hasIsolatedTexts && hasPrimaryTexts && attachmentIds.length > 0) {
          const readTexts = await input.isolatedDriver.prepare(
            'SELECT attachment_id, parser_version, status, char_count, content, updated_at, schema_version FROM attachment_texts WHERE attachment_id = ?',
          )
          const checkText = await input.primaryDriver.prepare(
            'SELECT attachment_id FROM attachment_texts WHERE attachment_id = ? AND parser_version = ?',
          )
          const insertText = await input.primaryDriver.prepare(
            'INSERT INTO attachment_texts (attachment_id, parser_version, status, char_count, content, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          for (const attId of attachmentIds) {
            const textRows = await readTexts.all([attId])
            for (const tr of textRows) {
              if (typeof tr.parser_version !== 'string') continue
              const present = await checkText.get([attId, tr.parser_version])
              if (present === undefined) {
                await insertText.run([
                  attId,
                  tr.parser_version,
                  tr.status ?? 'ok',
                  tr.char_count ?? 0,
                  tr.content ?? null,
                  tr.updated_at ?? 0,
                  tr.schema_version ?? 1,
                ])
              }
            }
          }
        }

        if (hasIsolatedMemory && hasPrimaryMemory) {
          const readMem = await input.isolatedDriver.prepare(
            'SELECT memory_key, content, derived_summary, vector, updated_at, schema_version FROM session_memory WHERE session_id = ?',
          )
          const checkMem = await input.primaryDriver.prepare(
            'SELECT memory_key FROM session_memory WHERE session_id = ? AND memory_key = ?',
          )
          const insertMem = await input.primaryDriver.prepare(
            'INSERT INTO session_memory (session_id, memory_key, content, derived_summary, vector, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          const memRows = await readMem.all([sourceId])
          for (const mr of memRows) {
            if (typeof mr.memory_key !== 'string') continue
            const present = await checkMem.get([targetId, mr.memory_key])
            if (present === undefined) {
              await insertMem.run([
                targetId,
                mr.memory_key,
                mr.content ?? '',
                mr.derived_summary ?? null,
                mr.vector ?? null,
                mr.updated_at ?? 0,
                mr.schema_version ?? 1,
              ])
            }
          }
        }
      } catch {
        // 单条隔离会话异常绝不中止整批合并，确保其余全部会话与凭证无损合回主库。
        failedSessions += 1
      }
      }
    }
  }

  if (input.isolatedCredentials !== undefined && input.primaryCredentials !== undefined) {
    const candidateKeys = await discoverRecoverableCredentialKeys(
      input.isolatedCredentials,
      input.isolatedDriver,
    )
    // Merge individual keys before merging `jingluo.acct.v1.index`, and if primary already holds an account index,
    // union missing isolated account IDs into it so neither account session is orphaned.
    for (const key of candidateKeys) {
      try {
        const isolatedVal = await input.isolatedCredentials.get(key)
        if (isolatedVal === null) continue
        const existingVal = await input.primaryCredentials.get(key)
        if (existingVal !== null) {
          if (key === 'jingluo.acct.v1.index') {
            try {
              const primaryIds: unknown = JSON.parse(existingVal)
              const isolatedIds: unknown = JSON.parse(isolatedVal)
              if (Array.isArray(primaryIds) && Array.isArray(isolatedIds)) {
                const mergedIds = [...primaryIds.filter((x): x is string => typeof x === 'string')]
                let added = false
                for (const id of isolatedIds) {
                  if (typeof id === 'string' && id.length > 0 && !mergedIds.includes(id)) {
                    mergedIds.unshift(id)
                    added = true
                  }
                }
                if (added) {
                  await input.primaryCredentials.set(key, JSON.stringify(mergedIds))
                  mergedCredentialKeys += 1
                }
              }
            } catch {
              // Keep primary account index untouched if malformed.
            }
          }
          continue
        }
        await input.primaryCredentials.set(key, isolatedVal)
        mergedCredentialKeys += 1
      } catch {
        // A single unreadable or hardware-locked credential slot must NEVER abort session recovery.
      }
    }
  }

  return {
    mergedSessions,
    skippedIdenticalSessions,
    forkedConflictingSessions,
    mergedAttachments,
    mergedCredentialKeys,
    ...(failedSessions > 0 ? { failedSessions } : {}),
  }
}
