/** Public entrypoint for `apps/mobile/src/bootstrap/` (pure orchestration & state projections, no React/host imports). */
export type {
  BlockedBootState, BootState, BootStateKind, BootStateSummary, ReadyBootState, RecoveringBootState, VersionTooNewBootState,
} from './bootState.js'
export { BOOT_STATE_KINDS, describeBootState, mayRenderMainUi, readyOrRecovering, recoveringFromBoot } from './bootState.js'
export type { CapabilityAssessment, CapabilityRow, CapabilitySource, CapabilityTable, DeriveCapabilitiesInput } from './capabilities.js'
export { CAPABILITY_SOURCES, deriveCapabilityTable, describeCapabilities, toCapabilityReport } from './capabilities.js'
export type { PersistenceRead, StartupSequenceDeps, StartupSequenceResult, StartupStep } from './startupSequence.js'
export { runStartupSequence, STARTUP_STEPS } from './startupSequence.js'
export type { StartupUpdateGateState } from './updateGate.js'
export { deriveStartupUpdateGate } from './updateGate.js'
