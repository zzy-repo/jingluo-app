// 契约只从 `@jingluo/contracts/context` 取（M0 已把 C4 的临时镜像收口成真源，那份文件 M2 已删净）；
// 「这枚纪元现在真的生效吗」是纯判定，归业务内核 `@jingluo/core/context`，不在 presentation 层再写一份。
import type { CompactionEpoch, SummarySectionId } from '@jingluo/contracts/context'
import { SUMMARY_SECTION_IDS } from '@jingluo/contracts/context'
import { isEpochEffective } from '@jingluo/core/context'
import { COMPACTION_COPY, compactionHeadline } from './compactionCopy.js'

export type CompactionBarActionId = 'recompact' | 'correct'

export interface CompactionBarActionView {
  readonly id: CompactionBarActionId
  readonly label: string

  readonly disabled: boolean
}

export interface CompactionBarSectionView {
  readonly id: SummarySectionId
  readonly title: string

  readonly items: readonly string[]
  readonly empty: boolean
  readonly emptyHint: string
}

export interface CompactionBarTechnicalView {
  readonly epochId: string
  readonly algorithmVersion: string
  readonly schemaVersion: number

  readonly label: string
}

export interface CompactionBarView {
  readonly visible: boolean

  readonly headline: string

  readonly rounds: number
  readonly expanded: boolean
  readonly sections: readonly CompactionBarSectionView[]
  readonly actions: readonly CompactionBarActionView[]
  readonly toggleLabel: string
  readonly disclosure: string
  readonly correctionHint: string
  readonly busy: boolean
  readonly technical: CompactionBarTechnicalView | null
}

export interface CompactionBarInput {
  readonly activeEpoch: CompactionEpoch | null | undefined
  readonly expanded: boolean

  readonly busy?: boolean
}

export const HIDDEN_COMPACTION_BAR: CompactionBarView = Object.freeze({
  visible: false,
  headline: '',
  rounds: 0,
  expanded: false,
  sections: Object.freeze([]) as readonly CompactionBarSectionView[],
  actions: Object.freeze([]) as readonly CompactionBarActionView[],
  toggleLabel: COMPACTION_COPY.bar.expand,
  disclosure: '',
  correctionHint: '',
  busy: false,
  technical: null,
})

const itemsOfSection = (epoch: CompactionEpoch, id: SummarySectionId): readonly string[] => {
  const summary = epoch.summary
  switch (id) {
    case 'establishedFacts':
      return summary.establishedFacts
    case 'timelineEvents':
      return summary.timelineEvents
    case 'openThreads':
      return summary.openThreads
    case 'referencedEntities':
      return summary.referencedEntities.map((entity) =>
        entity.note.trim() === '' ? entity.label : `${entity.label} — ${entity.note}`,
      )
    case 'styleConstraints':
      return summary.styleConstraints
  }
}

export const selectCompactionBar = (input: CompactionBarInput): CompactionBarView => {
  const epoch = input.activeEpoch ?? null
  if (epoch === null || !isEpochEffective(epoch)) {
    return HIDDEN_COMPACTION_BAR
  }
  const busy = input.busy === true
  const rounds = epoch.coveredTurnIds.length
  // 段落顺序 = 契约顺序（`SUMMARY_SECTION_IDS`），不在渲染层重排 —— 这里直接遍历契约数组，
  // 不再抄第二份字面量（抄一份就是一处会漂移的镜像）。
  const sections = SUMMARY_SECTION_IDS.map((id) => {
    const items = itemsOfSection(epoch, id)
    return {
      id,
      title: COMPACTION_COPY.sections[id],
      items,
      empty: items.length === 0,
      emptyHint: COMPACTION_COPY.bar.emptySection,
    } as CompactionBarSectionView
  })
  const actions: readonly CompactionBarActionView[] = [
    { id: 'recompact', label: COMPACTION_COPY.bar.recompact, disabled: busy },
    { id: 'correct', label: COMPACTION_COPY.bar.correct, disabled: busy },
  ]
  return {
    visible: true,
    headline: compactionHeadline(rounds),
    rounds,
    expanded: input.expanded,
    sections,
    actions,
    toggleLabel: input.expanded ? COMPACTION_COPY.bar.collapse : COMPACTION_COPY.bar.expand,
    disclosure: COMPACTION_COPY.bar.disclosure,
    correctionHint: COMPACTION_COPY.bar.correctionHint,
    busy,
    technical: {
      epochId: epoch.epochId,
      algorithmVersion: epoch.algorithmVersion,
      schemaVersion: epoch.schemaVersion,
      label: `${COMPACTION_COPY.bar.technicalPrefix}${epoch.algorithmVersion}${COMPACTION_COPY.bar.technicalSeparator}${epoch.schemaVersion}`,
    },
  }
}
