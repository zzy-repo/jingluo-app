import type { SecureStorePort } from '@jingluo/contracts/security'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import { applySqliteSchema, TABLE_SCHEMAS } from '@jingluo/infrastructure/storage/sqlite/dbSchema'
import {
  createSqliteSessionRepository,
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
export const RECOVERY_REPROBE_BACKOFF_KEY = 'jingluo.isolated-recovery-v1.reprobe-backoff'
export const RECOVERY_WORKSPACE_CREDENTIAL_PREFIX = 'jingluo.isolated.recovery.credentials'
export const RECOVERY_WORKSPACE_CONTROL_PREFIX = 'jingluo.isolated.recovery.control'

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
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

export const readRecoveryWorkspaceSelected = async (store: SecureStorePort): Promise<boolean> =>
  (await store.get(ACTIVE_KEY)) === 'yes'

export const hasRecoveryWorkspace = async (store: SecureStorePort): Promise<boolean> =>
  (await store.get(ESTABLISHED_KEY)) === 'yes'

export const selectRecoveryWorkspace = async (store: SecureStorePort, enabled: boolean): Promise<void> => {
  if (enabled) {
    await store.set(ESTABLISHED_KEY, 'yes')
    await store.set(ACTIVE_KEY, 'yes')
  } else {
    await store.remove(ACTIVE_KEY)
    try {
      await store.remove(RECOVERY_REPROBE_BACKOFF_KEY)
    } catch {
      // Advisory cleanup only.
    }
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
  let previouslySelected = false
  try {
    previouslySelected = await readRecoveryWorkspaceSelected(ports.control)
  } catch {
    // Do not block primary workspace probing if control slot cipher was invalidated after Phone Clone.
    previouslySelected = false
  }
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

  if (await tableExists(input.isolatedDriver, 'sessions')) {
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

    const listStmt = await input.isolatedDriver.prepare('SELECT id FROM sessions ORDER BY created_at ASC, id ASC')
    const isolatedRows = await listStmt.all([])
    const hasIsolatedTexts = await tableExists(input.isolatedDriver, 'attachment_texts')
    const hasPrimaryTexts = await tableExists(input.primaryDriver, 'attachment_texts')
    const hasIsolatedMemory = await tableExists(input.isolatedDriver, 'session_memory')
    const hasPrimaryMemory = await tableExists(input.primaryDriver, 'session_memory')

    for (const row of isolatedRows) {
      const sourceId = typeof row.id === 'string' ? row.id : ''
      if (sourceId.length === 0) continue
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

      const attachmentIds = collectSessionAttachmentIds(targetSession)
      const filesToSave: { id: string; blob: Blob; mimeType?: string }[] = []
      for (const attId of attachmentIds) {
        const existingFile = await primaryRepo.loadFile(attId)
        if (existingFile !== undefined) continue
        const isolatedFile = await isolatedRepo.loadFile(attId)
        if (isolatedFile !== undefined) {
          filesToSave.push({
            id: attId,
            blob: isolatedFile,
            ...(isolatedFile.type ? { mimeType: isolatedFile.type } : {}),
          })
        }
      }

      await primaryRepo.saveSession(targetSession as { id: string }, filesToSave)
      mergedAttachments += filesToSave.length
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
    }
  }

  if (input.isolatedCredentials !== undefined && input.primaryCredentials !== undefined) {
    const isolatedKeys = await input.isolatedCredentials.keys()
    for (const key of isolatedKeys) {
      const existingVal = await input.primaryCredentials.get(key)
      if (existingVal !== null) continue
      const isolatedVal = await input.isolatedCredentials.get(key)
      if (isolatedVal !== null) {
        await input.primaryCredentials.set(key, isolatedVal)
        mergedCredentialKeys += 1
      }
    }
  }

  return {
    mergedSessions,
    skippedIdenticalSessions,
    forkedConflictingSessions,
    mergedAttachments,
    mergedCredentialKeys,
  }
}
