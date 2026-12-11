/** 聊天工作台 Mock 场景（复用 createWorkbenchState/selectWorkbench，动作为空实现）。 */
import type { ChatWorkbenchLabels } from '../../presentation/chat/ChatWorkbench.js'
import type { ChatScreenActions } from '../../presentation/chat/chatScreenCore.js'
import { createWorkbenchState, selectWorkbench, type WorkbenchView } from '../../presentation/chat/chatScreenModel.js'
import { createChatState, type ChatError, type ChatMessageView } from '../../presentation/chat/chatViewModel.js'
import type { PreviewState } from '../preview/state.js'

const USER_ASK: ChatMessageView = {
  id: 'preview-m-1', role: 'user', text: '帮我把这三天的行程排一下，重点是别太赶。', status: 'done', stopReason: null,
}
const ASSISTANT_DONE: ChatMessageView = {
  id: 'preview-m-2', role: 'assistant', status: 'done', stopReason: null,
  text: '第一天到市区，先安顿；第二天一整天给博物馆和江边；第三天上午留白，下午返程。这样每天只有一件事是硬的。',
  usage: { inputTokens: 60, outputTokens: 143, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
}
const ASSISTANT_STREAMING: ChatMessageView = {
  id: 'preview-m-2', role: 'assistant', text: '第一天到市区，先安顿；第二天一整天给博物馆和', status: 'streaming', stopReason: null,
}

export const mockUsagePricing = (id: string) => id === ASSISTANT_DONE.id
  ? { inputPricePerMillion: 1, outputPricePerMillion: 4, tierLabel: '空闲时段', free: true, contextPercent: 0, previewNote: '仅预览 · 示例数据，非真实计费' }
  : undefined

const PREVIEW_CHAT_ERROR: ChatError = {
  code: 'chat-round-error', retryable: true, kind: 'http', status: 401,
  upstreamCode: 'invalid_api_key', message: 'Authentication Fails, Your api key: ****0000 is invalid',
}

export const mockChatView = (state: PreviewState): WorkbenchView => {
  const messages: readonly ChatMessageView[] =
    state === 'empty' ? [] : [USER_ASK, state === 'loading' ? ASSISTANT_STREAMING : ASSISTANT_DONE]
  const chat = createChatState({
    messages,
    activeRequestId: state === 'loading' ? 'req-preview-0001' : null,
    error: state === 'error' ? PREVIEW_CHAT_ERROR : null,
  })
  const view = selectWorkbench({ ...createWorkbenchState(), chat, loaded: true }, { ready: true, reason: null })
  return { ...view, title: state === 'empty' ? '' : '预览会话' }
}

export const MOCK_CHAT_LABELS: ChatWorkbenchLabels = Object.freeze({
  placeholder: '问点什么…（预览，不会发送）', send: '发送', stop: '停止', streaming: '生成中…',
  empty: '有什么可以帮你的？', emptyHint: '输入问题开始一段新对话',
  greeting: '下午好，这是预览里的欢迎页', caveat: '预览数据，不会上传也不会保存',
  jumpToBottom: '回到底部', blockedIme: '输入法正在组合文字', blockedStreaming: '正在生成，先停一下再发',
  blockedEmpty: '先写点什么', blockedAssembly: '本机装配未完成（预览不会装配）', blockedSession: '会话还没读到',
  errorTitle: '刚才那轮没走完', retry: '重试', branchPrev: '上一个版本', branchNext: '下一个版本',
  stopped: '已停止', failed: '失败', interruptedPrefix: '回复中断，已保存 ', interruptedSuffix: ' 字',
})

const noop = (): void => undefined
const NOOP_KEYS = [
  'draftChange', 'compositionStart', 'compositionEnd', 'submit', 'dismissSendBlock',
  'stop', 'retry', 'continueGeneration', 'switchVersion', 'scroll', 'jumpToBottom',
  'dismissError', 'beginEdit', 'changeEditDraft', 'cancelEdit', 'commitEdit',
] as const
export const MOCK_CHAT_ACTIONS: ChatScreenActions = Object.freeze({
  ...Object.fromEntries(NOOP_KEYS.map((k) => [k, noop])),
  loadOlderHistoryPage: async () => [],
} as unknown as ChatScreenActions)
