/** 预览四态定义（正常 / 异常 / 加载中 / 空数据）。 */
export type PreviewState = 'normal' | 'error' | 'loading' | 'empty'

export const PREVIEW_STATES: readonly PreviewState[] = ['normal', 'error', 'loading', 'empty']

export const PREVIEW_STATE_LABEL: Readonly<Record<PreviewState, string>> = Object.freeze({
  normal: '正常',
  error: '异常',
  loading: '加载中',
  empty: '空数据',
})

export const PREVIEW_STATE_HINT: Readonly<Record<PreviewState, string>> = Object.freeze({
  normal: '有数据、请求成功、可提交',
  error: '请求失败 / 服务端拒绝：界面必须给出原因与出路，不许「加载失败，请重试」',
  loading: '请求在飞 / 数据还没读到：输入禁用、状态如实显示「处理中」或「读不到」',
  empty: '请求成功但没有数据：给空态，不编占位数据',
})

export const parsePreviewState = (raw: string | string[] | undefined): PreviewState => {
  const value = typeof raw === 'string' ? raw : Array.isArray(raw) ? (raw[0] ?? '') : ''
  return (PREVIEW_STATES as readonly string[]).includes(value) ? (value as PreviewState) : 'normal'
}
