export type ContextTrimReason = 'none' | 'tokens' | 'rounds' | 'both'

export const V1_UI_COPY = Object.freeze({
  contextTrim: Object.freeze({
    prefix: '对话较长，本次只参考了最近的内容；更早的 ',
    suffix: ' 轮仍保存在本机',
  }),

  error: Object.freeze({
    technicalToggle: '技术详情',
    technicalToggleExpanded: '收起技术详情',
    requestIdLabel: '请求编号：',
  }),

  a11y: Object.freeze({
    trimReason: Object.freeze({
      none: '',
      tokens: '（对话内容较多）',
      rounds: '（对话轮数较多）',
      both: '（对话内容和轮数都较多）',
    } satisfies Readonly<Record<ContextTrimReason, string>>),
  }),
})

export const contextTrimLine = (droppedRounds: number): string =>
  `${V1_UI_COPY.contextTrim.prefix}${droppedRounds}${V1_UI_COPY.contextTrim.suffix}`
