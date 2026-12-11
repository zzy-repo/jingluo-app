import type { SecureStorePort } from '@jingluo/contracts/security'
import { applySqliteSchema, TABLE_SCHEMAS } from '@jingluo/infrastructure/storage/sqlite/dbSchema'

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
export const RECOVERY_WORKSPACE_CREDENTIAL_PREFIX = 'jingluo.isolated.recovery.credentials'
export const RECOVERY_WORKSPACE_CONTROL_PREFIX = 'jingluo.isolated.recovery.control'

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
  }
}

export const canUseRecoveryWorkspaceFor = (code: string): boolean =>
  /^legacy-migration-(?:refused|failed|interrupted(?:-backup-available)?)$/u.test(code) ||
  /^legacy-store-(?:unreadable|version-unknown|probe-failed|capability-blocked)(?:-backup-(?:available|unknown))?$/u.test(code)

/** Do not probe the main database on restarts while this workspace remains selected. */
export const openSelectedWorkspace = async <T>(ports: {
  readonly control: SecureStorePort
  readonly primary: () => Promise<T>
  readonly isolated: () => Promise<T>
  readonly onPrimaryFailure: (error: unknown) => boolean
}): Promise<{ readonly value: T; readonly isolated: boolean }> => {
  if (!(await readRecoveryWorkspaceSelected(ports.control))) {
    try {
      return { value: await ports.primary(), isolated: false }
    } catch (error) {
      if (!ports.onPrimaryFailure(error)) throw error
    }
    // Record the selection before exposing writable ports. Losing this write must not strand new records.
    await selectRecoveryWorkspace(ports.control, true)
  }
  return { value: await ports.isolated(), isolated: true }
}
