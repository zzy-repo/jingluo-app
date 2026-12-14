/**
 * Deterministic startup pipeline: assemble -> read-persistence -> migrate -> enter-ui.
 * Each step runs only after the previous succeeds; only `ready` may mount the main UI.
 */
import { BootDatabaseRefusedError } from '../shell/adapters/bootPorts.js'
import { errorSubStageOf } from '../shell/startupStageError.js'
import { runBootstrap, type BootstrapHooks, type BootstrapOutcome } from '../shell/bootstrap.js'
import { composeRoot, type RootContainer } from '../shell/composeRoot.js'
import type { ShellEnvironmentLoader } from '../shell/bootController.js'
import { PortAssemblyError, type AssemblyGap } from '../shell/featureWiring.js'
import { readyOrRecovering, type BootState } from './bootState.js'
import type { ShellReadOnlySnapshot } from './updateGate.js'

type OpenedStartupSession = Extract<Awaited<ReturnType<RootContainer['features']['sessions']['open']>>, { ok: true }>['value']

export type VerifiedStartupChat = Readonly<{ requestedSessionId: string | null; session: OpenedStartupSession | null }>
export type StartupChatHandoff = Readonly<{
  requestedSessionId: string | null; sessionId: string | null
  preload: { peek(): OpenedStartupSession | null | undefined; consume(): void }
}>

export const createStartupChatHandoff = ({ requestedSessionId, session }: VerifiedStartupChat): StartupChatHandoff => {
  let pending: OpenedStartupSession | null | undefined = session
  return {
    requestedSessionId,
    sessionId: session?.id ?? null,
    preload: { peek: () => pending, consume: () => { pending = undefined } },
  }
}

/** Verify repository readability; skip deserializing 100MB full trees when booting to home/new chat. */
export const verifyStartupSessionReadiness = async (
  sessions: Pick<RootContainer['features']['sessions'], 'list' | 'open'>,
  initialSessionId: string | null,
  expectedSessionIds: readonly string[] = [],
  loadStartupSessionSample?: (requestedId?: string) => Promise<readonly { id: string }[]>,
  probeSessionReadable?: (sessionId: string) => Promise<boolean>,
): Promise<VerifiedStartupChat> => {
  const requestedId = initialSessionId === null || initialSessionId === 'new' ? undefined : initialSessionId
  const summaries = await (async () => {
    if (loadStartupSessionSample !== undefined && expectedSessionIds.length === 0) return loadStartupSessionSample(requestedId)
    const listed = await sessions.list()
    if (!listed.ok) throw new Error('startup-session-list-unreadable')
    return listed.value
  })().catch(() => { throw new Error('startup-session-list-unreadable') })
  const visible = new Set(summaries.map(({ id }) => id))
  if (expectedSessionIds.some((id) => !visible.has(id))) throw new Error('startup-migrated-sessions-missing')

  if (initialSessionId !== null && initialSessionId !== 'new') {
    const opened = await sessions.open(initialSessionId)
    if (opened.ok) return { requestedSessionId: initialSessionId, session: opened.value }
    if (opened.error.code !== 'session-not-found' || visible.has(initialSessionId)) throw new Error('startup-session-unreadable')
  }
  if (loadStartupSessionSample !== undefined && expectedSessionIds.length === 0 && initialSessionId === null) {
    return { requestedSessionId: initialSessionId, session: null }
  }
  const candidates: string[] = []
  const seenCandidates = new Set<string>()
  for (const id of [...expectedSessionIds, ...summaries.map((item) => item.id)]) {
    if (!seenCandidates.has(id)) {
      seenCandidates.add(id)
      candidates.push(id)
      if (candidates.length >= 8) break
    }
  }
  if (candidates.length > 0) {
    let anyReadable = false
    for (const candidateId of candidates) {
      if (probeSessionReadable !== undefined) {
        const ok = await probeSessionReadable(candidateId).catch(() => false)
        if (ok) {
          anyReadable = true
          break
        }
        continue
      }
      const opened = await sessions.open(candidateId).catch(() => ({ ok: false as const }))
      if (opened.ok) {
        anyReadable = true
        break
      }
    }
    if (!anyReadable) throw new Error('startup-session-unreadable')
  }
  return { requestedSessionId: initialSessionId, session: null }
}

export const STARTUP_STEPS = ['assemble', 'read-persistence', 'migrate', 'enter-ui'] as const
export type StartupStep = (typeof STARTUP_STEPS)[number]
export type PersistenceRead =
  | { readonly kind: 'ok' }
  | { readonly kind: 'version-too-new'; readonly reason: string; readonly foundVersion: number | null; readonly supportedVersion: number }
export type LegacyWebViewDirCheck = Readonly<{ exists: boolean; nonEmpty: boolean }>
export type StartupLoadHints = Readonly<{ skipLegacyWebViewProbe?: boolean }>
export type LegacyProbeSkipReason = 'webview-dir-absent' | 'webview-dir-empty'

export type StartupOutcomeTelemetry = {
  readonly state: BootState['kind']
  readonly steps: readonly StartupStep[]
  readonly durationMs: number
  readonly legacyProbeSkipped: boolean
  readonly gaps: readonly AssemblyGap[]
}

export type StartupSequenceDeps = {
  readonly load: (hints?: StartupLoadHints) => ReturnType<ShellEnvironmentLoader>
  readonly probeLegacyWebViewDir?: () => Promise<LegacyWebViewDirCheck>
  readonly onLegacyWebViewProbeSkipped?: (reason: LegacyProbeSkipReason) => void
  readonly readPersistence?: (container: RootContainer) => Promise<PersistenceRead>
  readonly hooks?: BootstrapHooks
  readonly verifyReady?: (container: RootContainer) => Promise<void>
  readonly updateGate?: () => Promise<ShellReadOnlySnapshot>
  readonly now?: () => number
  readonly onOutcome?: (outcome: StartupOutcomeTelemetry) => void
}

export type StartupSequenceResult = {
  readonly state: BootState; readonly steps: readonly StartupStep[]
  readonly container: RootContainer | null; readonly boot: BootstrapOutcome | null
  readonly readOnly: ShellReadOnlySnapshot | null; readonly legacyProbeSkipped?: boolean
  readonly durationMs?: number
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.length > 0 ? code : error instanceof TypeError ? 'assembly-contract' : 'unknown'
}
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const gapsOf = (error: unknown): readonly AssemblyGap[] => (error instanceof PortAssemblyError ? error.gaps : [])

export const runStartupSequence = async (deps: StartupSequenceDeps): Promise<StartupSequenceResult> => {
  const readNow = deps.now ?? Date.now
  const startedAt = readNow()
  const steps: StartupStep[] = ['assemble']
  let legacyProbeSkipped = false
  let loadHints: StartupLoadHints | undefined
  if (deps.probeLegacyWebViewDir !== undefined) {
    try {
      const check = await deps.probeLegacyWebViewDir()
      if (!check.exists || !check.nonEmpty) {
        legacyProbeSkipped = true
        loadHints = { skipLegacyWebViewProbe: true }
        deps.onLegacyWebViewProbeSkipped?.(!check.exists ? 'webview-dir-absent' : 'webview-dir-empty')
      }
    } catch { legacyProbeSkipped = false }
  }
  const finish = (state: BootState, container: RootContainer | null, boot: BootstrapOutcome | null, readOnly: ShellReadOnlySnapshot | null): StartupSequenceResult => {
    const durationMs = Math.max(0, readNow() - startedAt)
    try {
      deps.onOutcome?.({
        state: state.kind,
        steps: [...steps],
        durationMs,
        legacyProbeSkipped,
        gaps: state.kind === 'blocked' ? state.gaps : [],
      })
    } catch {
      // Telemetry must never block startup settlement.
    }
    return { state, steps, container, boot, readOnly, durationMs, ...(legacyProbeSkipped ? { legacyProbeSkipped } : {}) }
  }

  let container: RootContainer
  try {
    container = composeRoot(loadHints === undefined ? await deps.load() : await deps.load(loadHints))
  } catch (error) {
    const subStage = errorSubStageOf(error)
    return finish({
      kind: 'blocked', code: errorCode(error), reason: errorMessage(error), gaps: gapsOf(error),
      ...(subStage === null ? {} : { subStage }),
      ...(error instanceof BootDatabaseRefusedError && error.rescueEvidence !== undefined ? { rescueEvidence: error.rescueEvidence } : {}),
      ...(error instanceof BootDatabaseRefusedError && error.backupRestore !== undefined ? { backupRestore: error.backupRestore } : {}),
    }, null, null, null)
  }

  steps.push('read-persistence')
  const [readOnly, persistenceResult] = await Promise.all([
    deps.updateGate ? deps.updateGate().catch(() => null) : Promise.resolve(null),
    (async (): Promise<{ ok: true; read?: PersistenceRead } | { ok: false; error: unknown }> => {
      if (deps.readPersistence === undefined) return { ok: true }
      try { return { ok: true, read: await deps.readPersistence(container) } } catch (error) { return { ok: false, error } }
    })(),
  ])
  if (!persistenceResult.ok) {
    return finish({
      kind: 'recovering', reason: `持久化状态读不出来：${errorMessage(persistenceResult.error)}`, phase: 'read-only-safe-mode',
      subStage: 'read-persistence',
      recoveryOptions: ['export-archive'], failure: { code: errorCode(persistenceResult.error), message: errorMessage(persistenceResult.error) },
    }, container, null, readOnly)
  }
  if (persistenceResult.read?.kind === 'version-too-new') {
    const { reason, foundVersion, supportedVersion } = persistenceResult.read
    return finish({ kind: 'version-too-new', reason, foundVersion, supportedVersion }, container, null, readOnly)
  }

  steps.push('migrate')
  let boot: BootstrapOutcome
  try { boot = await runBootstrap(container, deps.hooks ?? {}) } catch (error) {
    return finish({
      kind: 'recovering', reason: `迁移流程抛错：${errorMessage(error)}`, phase: 'migration-failed',
      subStage: errorSubStageOf(error) ?? 'migrate',
      recoveryOptions: [], failure: { code: errorCode(error), message: errorMessage(error) },
    }, container, null, readOnly)
  }

  const state = readyOrRecovering(boot)
  if (state.kind === 'ready') {
    try { await deps.verifyReady?.(container) } catch (error) {
      const verifyCode = errorCode(error)
      return finish({
        kind: 'blocked',
        code: verifyCode !== 'unknown' ? verifyCode : 'startup-data-unreadable',
        subStage: errorSubStageOf(error) ?? 'verify-ready',
        reason: '暂时无法读取本机记录；请先不要卸载应用。',
        gaps: [],
      }, null, boot, readOnly)
    }
    steps.push('enter-ui')
  }
  return finish(state, container, boot, readOnly)
}
