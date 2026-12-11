/**
 * 模型来源的「单层手风琴」状态机（W13-03）。
 *
 * 上游线上产品把来源改成了三行手风琴：内置服务 / 第三方服务 / DeepSeek 官方服务。
 * **只有点某一行才进子页**（单层，不再有「外层选来源、内层再选协议」的两跳），
 * 并且这里钉住三件事：
 *
 * 1. **子页可见性由状态决定**，不由界面自己记 `isOpen`：`subPageOf(state).visible` 是唯一口径。
 * 2. **切源不丢已填数据**：草稿按行存在 `drafts` 里，`open-row` / `back` 只动 `openRow`，
 *    从不写草稿 —— 所以 A→B→A 回来还是原样。想清空必须显式 `reset-draft`。
 * 3. **内置服务结构上没有 Key 区**：`showKeySection('builtin')` 恒为 `false`。
 *    「不渲染」和「渲染但禁用」是两件事，前者才是上游的行为（Key 由服务端下发，用户不需要看）。
 *
 * 纯文件：不读时钟、不认识 i18n 真源、不发请求。文案只给 key 名（`titleKey`），
 * 具体语言在 `src/i18n` 里，本模块不复制任何中文界面字符串。
 */

/** 三行手风琴的固定顺序。顺序本身是行为（「第一行」= 内置服务），所以写成常量而不是让调用方排 */
export type SourceRowId = 'builtin' | 'thirdparty' | 'deepseek-official'

export const SOURCE_ROW_ORDER: readonly SourceRowId[] = ['builtin', 'thirdparty', 'deepseek-official']

export type SourceRowMeta = {
  readonly id: SourceRowId
  /** i18n key（真源在 src/i18n/zh.ts / en.ts），本模块只回传 key 名 */
  readonly titleKey: string
  readonly subtitleKey: string
  /** 是否需要用户自己维护 Key —— 内置服务为 false（服务端下发，界面上不存在这个输入框） */
  readonly userManagedKey: boolean
}

export const SOURCE_ROWS: readonly SourceRowMeta[] = [
  {
    id: 'builtin',
    titleKey: 'modelsSourceBuiltin',
    subtitleKey: 'modelsSourceBuiltinHint',
    userManagedKey: false,
  },
  {
    id: 'thirdparty',
    titleKey: 'modelsSourceThirdParty',
    subtitleKey: 'modelsSourceThirdPartyHint',
    userManagedKey: true,
  },
  {
    id: 'deepseek-official',
    titleKey: 'modelsSourceOfficial',
    subtitleKey: 'modelsSourceOfficialHint',
    userManagedKey: true,
  },
]

/** 一行的草稿：用户填过什么就留什么。`apiKey` 在内置服务行里永远是空串（没有这个输入框） */
export type SourceDraft = {
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
}

export const EMPTY_DRAFT: SourceDraft = { baseUrl: '', model: '', apiKey: '' }

export type AccordionState = {
  /** 当前生效的来源（切源只改它 + openRow，不碰草稿） */
  readonly activeRow: SourceRowId | null
  /** 展开中的子页；null = 停在列表（手风琴本身） */
  readonly openRow: SourceRowId | null
  readonly drafts: Readonly<Record<SourceRowId, SourceDraft>>
}

export type AccordionEvent =
  /** 点某一行 → 进子页（同时把该行设为生效来源：上游的行为是「进来就是选它」） */
  | { readonly type: 'open-row'; readonly row: SourceRowId }
  /** 子页返回 → 回到列表，草稿保留 */
  | { readonly type: 'back' }
  /** 改草稿：只写这一行，不影响其他行 */
  | { readonly type: 'edit-draft'; readonly row: SourceRowId; readonly patch: Partial<SourceDraft> }
  /** 清空某一行（换账号 / 用户主动重置） */
  | { readonly type: 'reset-draft'; readonly row: SourceRowId }
  /** 只改生效来源，不改变子页展开状态（列表页上的单选） */
  | { readonly type: 'select-row'; readonly row: SourceRowId }

const blankDrafts = (): Record<SourceRowId, SourceDraft> => ({
  builtin: EMPTY_DRAFT,
  thirdparty: EMPTY_DRAFT,
  'deepseek-official': EMPTY_DRAFT,
})

export const initialAccordionState = (activeRow: SourceRowId | null = null): AccordionState => ({
  activeRow,
  openRow: null,
  drafts: blankDrafts(),
})

/** 读某一行草稿（返回 `EMPTY_DRAFT` 而不是 undefined：调用方不必到处判空） */
export const draftOf = (state: AccordionState, row: SourceRowId): SourceDraft =>
  state.drafts[row] ?? EMPTY_DRAFT

/** 内置服务结构上没有 Key 区（不是禁用；是关键路径上不存在） */
export const showKeySection = (row: SourceRowId): boolean => row !== 'builtin'

export const sourceMetaOf = (row: SourceRowId): SourceRowMeta | null =>
  SOURCE_ROWS.find((meta) => meta.id === row) ?? null

export const isSourceRowId = (value: string): value is SourceRowId =>
  SOURCE_ROWS.some((meta) => meta.id === value)

/**
 * 状态机。`open-row` 会把 `activeRow` 一起改掉：上游是「点进哪一行就用哪一行」，
 * 若只展开不生效，用户回到列表会发现选中的还是旧来源 —— 那正是双份当前值的老毛病。
 *
 * 内置服务行即便收到 `apiKey` patch 也一律写空串：字段不存在就不该被填进去，
 * 否则「结构上没有 Key 区」在数据层被绕过，之后再渲染出来就是隐私事故。
 */
export const accordionReducer = (state: AccordionState, event: AccordionEvent): AccordionState => {
  switch (event.type) {
    case 'open-row':
      return state.openRow === event.row ? state : { ...state, openRow: event.row }
    case 'back':
      return state.openRow === null ? state : { ...state, openRow: null }
    case 'select-row':
      return state.activeRow === event.row ? state : { ...state, activeRow: event.row }
    case 'edit-draft': {
      const current = draftOf(state, event.row)
      const next: SourceDraft = {
        baseUrl: event.patch.baseUrl ?? current.baseUrl,
        model: event.patch.model ?? current.model,
        apiKey: showKeySection(event.row) ? (event.patch.apiKey ?? current.apiKey) : '',
      }
      return { ...state, drafts: { ...state.drafts, [event.row]: next } }
    }
    case 'reset-draft':
      return { ...state, drafts: { ...state.drafts, [event.row]: EMPTY_DRAFT } }
    default:
      return state
  }
}

export type SourceRowView = {
  readonly id: SourceRowId
  readonly titleKey: string
  readonly subtitleKey: string
  readonly isActive: boolean
  readonly isOpen: boolean
  /** 是否填过东西（列表行上的「已配置」小标） */
  readonly hasDraft: boolean
}

export const rowsView = (state: AccordionState): readonly SourceRowView[] =>
  SOURCE_ROWS.map((meta) => {
    const draft = draftOf(state, meta.id)
    return {
      id: meta.id,
      titleKey: meta.titleKey,
      subtitleKey: meta.subtitleKey,
      isActive: state.activeRow === meta.id,
      isOpen: state.openRow === meta.id,
      hasDraft: draft.baseUrl !== '' || draft.model !== '' || draft.apiKey !== '',
    }
  })

export type SubPageView = {
  /** 子页是否可见（手风琴只有一层：展开哪一行就只看那一行） */
  readonly visible: boolean
  readonly row: SourceRowId | null
  readonly titleKey: string | null
  readonly draft: SourceDraft | null
  /** 子页里是否有 Key 区（内置服务恒 false） */
  readonly showKeySection: boolean
  /** 内置服务：Key 由服务端下发，界面给的是对齐状态而不是输入框 */
  readonly usesManagedKey: boolean
}

export const subPageOf = (state: AccordionState): SubPageView => {
  const row = state.openRow
  if (row === null) {
    return { visible: false, row: null, titleKey: null, draft: null, showKeySection: false, usesManagedKey: false }
  }
  const meta = sourceMetaOf(row)
  return {
    visible: true,
    row,
    titleKey: meta === null ? null : meta.titleKey,
    draft: draftOf(state, row),
    showKeySection: showKeySection(row),
    usesManagedKey: meta !== null && !meta.userManagedKey,
  }
}
