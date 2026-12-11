import type { CompactionEpoch, SummarySectionId } from '@jingluo/contracts/context'

export const USER_MEMORY_TARGET = 'f11-explicit-session-memory' as const
export type UserMemoryTarget = typeof USER_MEMORY_TARGET

export interface CompactionCorrectionEntry {
  readonly section: SummarySectionId
  readonly text: string
}

export interface CompactionCorrectionInstruction {
  readonly kind: 'upgrade-to-user-memory'
  readonly dataClass: 'A'
  readonly target: UserMemoryTarget
  readonly scopeId: string
  readonly sessionId: string
  readonly branchPathHash: string
  readonly sourceEpochId: string
  readonly entries: readonly CompactionCorrectionEntry[]

  readonly pinnedKeys: readonly string[]

  readonly pinnedSections: readonly SummarySectionId[]

  readonly idempotencyKey: string
}

export const CORRECTION_INSTRUCTION_KEYS = [
  'branchPathHash',
  'dataClass',
  'entries',
  'idempotencyKey',
  'kind',
  'pinnedKeys',
  'pinnedSections',
  'scopeId',
  'sessionId',
  'sourceEpochId',
  'target',
] as const

export interface CompactionCorrectionInput {
  readonly epoch: CompactionEpoch

  readonly edits: readonly CompactionCorrectionEntry[]

  readonly idempotencyKey?: string
}

const fnv1a32 = (text: string): string => {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export const compactionEntryKey = (section: SummarySectionId, text: string): string =>
  `${section}:${fnv1a32(text)}`

export const buildCorrectionInstruction = (
  input: CompactionCorrectionInput,
): CompactionCorrectionInstruction => {
  const edits = input.edits.filter((entry) => entry.text.trim() !== '')
  if (edits.length === 0) {
    // 空提交不产生指令：否则会写一条「用户设定：空」进 A 类记忆，还把段落标记成被接管
    throw new Error('compaction-correction-empty')
  }
  const pinnedSections: SummarySectionId[] = []
  for (const entry of edits) {
    if (!pinnedSections.includes(entry.section)) {
      pinnedSections.push(entry.section)
    }
  }
  const pinnedKeys = edits.map((entry) => compactionEntryKey(entry.section, entry.text))
  return Object.freeze({
    kind: 'upgrade-to-user-memory',
    dataClass: 'A',
    target: USER_MEMORY_TARGET,
    scopeId: input.epoch.scopeId,
    sessionId: input.epoch.sessionId,
    branchPathHash: input.epoch.branchPathHash,
    sourceEpochId: input.epoch.epochId,
    entries: Object.freeze(edits.map((entry) => Object.freeze({ section: entry.section, text: entry.text }))),
    pinnedKeys: Object.freeze(pinnedKeys),
    pinnedSections: Object.freeze(pinnedSections),
    idempotencyKey:
      input.idempotencyKey ??
      `correction:${input.epoch.epochId}:${fnv1a32(edits.map((entry) => `${entry.section}=${entry.text}`).join('\u0001'))}`,
  })
}

export const collectPinnedKeys = (
  instructions: readonly CompactionCorrectionInstruction[],
): readonly string[] => {
  const keys: string[] = []
  for (const instruction of instructions) {
    for (const key of instruction.pinnedKeys) {
      if (!keys.includes(key)) {
        keys.push(key)
      }
    }
  }
  return keys
}

export const collectPinnedSections = (
  instructions: readonly CompactionCorrectionInstruction[],
): readonly SummarySectionId[] => {
  const sections: SummarySectionId[] = []
  for (const instruction of instructions) {
    for (const section of instruction.pinnedSections) {
      if (!sections.includes(section)) {
        sections.push(section)
      }
    }
  }
  return sections
}

export const isEntryPinned = (
  pinnedKeys: readonly string[],
  section: SummarySectionId,
  text: string,
): boolean => pinnedKeys.includes(compactionEntryKey(section, text))

export const isSectionOverridden = (
  pinnedSections: readonly SummarySectionId[],
  section: SummarySectionId,
): boolean => pinnedSections.includes(section)

export interface ExplicitMemoryWritePort {
  writeUserSetting(instruction: CompactionCorrectionInstruction): Promise<void>
}

export const submitCorrection = async (
  instruction: CompactionCorrectionInstruction,
  port: ExplicitMemoryWritePort,
): Promise<void> => {
  await port.writeUserSetting(instruction)
}
