import { useCallback, useEffect, useMemo, useState } from 'react'

import type { CompactionEpoch, SummarySectionId } from '@jingluo/contracts/context'

import { CHAT_COMPACTION_MOUNT_COPY } from './chatCompactionCopy.js'
import {
  buildCorrectionInstruction,
  submitCorrection,
  type CompactionCorrectionEntry,
  type CompactionCorrectionInstruction,
  type ExplicitMemoryWritePort,
} from './compactionCorrection.js'
import {
  HIDDEN_COMPACTION_BAR,
  selectCompactionBar,
  type CompactionBarActionId,
  type CompactionBarView,
} from './compactionVisibleState.js'

export interface CompactionBarSnapshot {
  readonly activeEpoch: CompactionEpoch | null | undefined

  readonly busy: boolean
}

export interface CompactionBarPorts {
  readonly readCompactionView: () => Promise<CompactionBarSnapshot>

  readonly onRecompact: (epoch: CompactionEpoch) => void | Promise<void>

  readonly memoryPort: ExplicitMemoryWritePort

  readonly onCorrectionWritten?: (instruction: CompactionCorrectionInstruction) => void

  readonly subscribe?: (onChange: () => void) => () => void
}

const EMPTY_SNAPSHOT: CompactionBarSnapshot = Object.freeze({
  activeEpoch: null,
  busy: false,
})

export const NO_EPOCH_COMPACTION_READER = async (): Promise<CompactionBarSnapshot> => EMPTY_SNAPSHOT

export interface CompactionCorrectionEditorView {
  readonly visible: boolean
  readonly section: SummarySectionId
  readonly draft: string
  readonly busy: boolean
  readonly error: string | null
}

export interface CompactionBarStatus {
  readonly tone: 'ok' | 'error'
  readonly text: string
}

export interface CompactionCorrectionController {
  readonly editor: CompactionCorrectionEditorView

  readonly sections: readonly { readonly id: SummarySectionId; readonly title: string }[]
  readonly onSelectSection: (id: SummarySectionId) => void
  readonly onChangeDraft: (text: string) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}

export interface UseCompactionBarResult {
  readonly view: CompactionBarView
  readonly onToggleExpanded: () => void
  readonly onAction: (id: CompactionBarActionId) => void

  readonly refresh: () => Promise<void>
  readonly status: CompactionBarStatus | null
  readonly correction: CompactionCorrectionController
}

interface EditorState {
  readonly section: SummarySectionId
  readonly draft: string
  readonly busy: boolean
  readonly error: string | null
}

const HIDDEN_EDITOR: CompactionCorrectionEditorView = Object.freeze({
  visible: false,
  section: 'establishedFacts',
  draft: '',
  busy: false,
  error: null,
})

export const useCompactionBar = (ports: CompactionBarPorts | null): UseCompactionBarResult => {
  const [snapshot, setSnapshot] = useState<CompactionBarSnapshot>(EMPTY_SNAPSHOT)
  const [expanded, setExpanded] = useState(false)

  const [pending, setPending] = useState(false)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [status, setStatus] = useState<CompactionBarStatus | null>(null)

  const read = useCallback(async (): Promise<CompactionBarSnapshot> => {
    if (ports === null) {
      return EMPTY_SNAPSHOT
    }
    try {
      return await ports.readCompactionView()
    } catch {
      return EMPTY_SNAPSHOT
    }
  }, [ports])

  const adopt = useCallback((next: CompactionBarSnapshot): void => {
    setSnapshot((prev) => (prev.activeEpoch === next.activeEpoch && prev.busy === next.busy ? prev : next))
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    adopt(await read())
  }, [adopt, read])

  // 挂载即读一次；装配层给了 `subscribe` 就跟它走（一轮结束、纪元新建都会触发重读）
  useEffect(() => {
    let alive = true
    const load = (): void => {
      void read().then((next) => {
        if (alive) {
          adopt(next)
        }
      })
    }
    load()
    const off = ports !== null && ports.subscribe !== undefined ? ports.subscribe(load) : null
    return () => {
      alive = false
      if (off !== null) {
        off()
      }
    }
  }, [ports, read, adopt])

  const epoch = snapshot.activeEpoch ?? null
  const busy = pending || snapshot.busy
  // 五段内容 / 轮数 / 按钮可用性全部由 ViewModel 判定；这里只把三样事实递过去
  const view = useMemo<CompactionBarView>(
    () => (ports === null ? HIDDEN_COMPACTION_BAR : selectCompactionBar({ activeEpoch: epoch, expanded, busy })),
    [ports, epoch, expanded, busy],
  )

  const runRecompact = useCallback(async (): Promise<void> => {
    if (ports === null || epoch === null) {
      return
    }
    setStatus(null)
    setPending(true)
    try {
      await ports.onRecompact(epoch)
    } catch {
      // 上游没发出去就如实说没发出去：不能显示成「正在压缩…」然后一直转下去
      setStatus({ tone: 'error', text: CHAT_COMPACTION_MOUNT_COPY.status.recompactFailed })
    } finally {
      setPending(false)
      await refresh()
    }
  }, [ports, epoch, refresh])

  const openEditor = useCallback((): void => {
    if (epoch === null) {
      return
    }
    setStatus(null)
    const firstFilled = view.sections.find((section) => !section.empty) ?? null
    setEditor({
      section: firstFilled === null ? HIDDEN_EDITOR.section : firstFilled.id,
      draft: '',
      busy: false,
      error: null,
    })
  }, [epoch, view.sections])

  const onAction = useCallback((id: CompactionBarActionId): void => {
    // 可用性以**视图**为准：即使上游把不可用的动作透传进来，这里也不再执行（T4：不是只灰不拦）
    const action = view.actions.find((item) => item.id === id)
    if (action === undefined || action.disabled) {
      return
    }
    if (id === 'recompact') {
      void runRecompact()
      return
    }
    openEditor()
  }, [view.actions, runRecompact, openEditor])

  const submitCorrectionNow = useCallback(async (): Promise<void> => {
    const draft = editor
    if (ports === null || epoch === null || draft === null) {
      return
    }
    const text = draft.draft.trim()
    if (text === '') {
      setEditor({ ...draft, busy: false, error: CHAT_COMPACTION_MOUNT_COPY.correction.emptyDraft })
      return
    }
    setEditor({ ...draft, busy: true, error: null })
    const edits: readonly CompactionCorrectionEntry[] = [{ section: draft.section, text }]
    try {
      // 指令只能落 A 类显式记忆：`epoch` 是用户此刻看到的那一枚，作用域字段由它原样带上
      const instruction = buildCorrectionInstruction({ epoch, edits })
      await submitCorrection(instruction, ports.memoryPort)
      setEditor(null)
      setStatus({ tone: 'ok', text: CHAT_COMPACTION_MOUNT_COPY.correction.saved })
      ports.onCorrectionWritten?.(instruction)
    } catch {
      setEditor({ ...draft, busy: false, error: CHAT_COMPACTION_MOUNT_COPY.correction.failed })
    }
  }, [ports, epoch, editor])

  const correction = useMemo<CompactionCorrectionController>(
    () => ({
      editor:
        editor === null
          ? HIDDEN_EDITOR
          : { visible: true, section: editor.section, draft: editor.draft, busy: editor.busy, error: editor.error },
      sections: view.sections.map((section) => ({ id: section.id, title: section.title })),
      onSelectSection: (id: SummarySectionId): void => {
        setEditor((prev) => (prev === null ? prev : { ...prev, section: id, error: null }))
      },
      onChangeDraft: (text: string): void => {
        setEditor((prev) => (prev === null ? prev : { ...prev, draft: text, error: null }))
      },
      onSubmit: (): void => {
        void submitCorrectionNow()
      },
      onCancel: (): void => {
        setEditor(null)
      },
    }),
    [editor, view.sections, submitCorrectionNow],
  )

  return {
    view,
    onToggleExpanded: (): void => {
      setExpanded((prev) => !prev)
    },
    onAction,
    refresh,
    status,
    correction,
  }
}
