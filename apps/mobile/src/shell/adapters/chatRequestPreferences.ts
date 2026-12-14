/**
 * 聊天「请求参数」的运行期持有者（深度思考 / 智能搜索 / 本会话自定义提示词 / 当前模型）。
 *
 * 为什么需要它：这些开关以前只活在组件局部状态里，点了只改胶囊高亮、不进请求体。
 * 这里提供一份**同步可读**的持有者：
 *   · 界面（`app/index.tsx`）经 `useChatRequestPreferences` 订阅并写入；
 *   · 装配层（`productionAssembly` → `createProductionChatDeps`）在每一轮构造请求时同步读它。
 *
 * 深度思考开关默认开启（`thinking: true`），由输入栏「深度思考」胶囊直接控制并落盘；
 * 生产装配从活跃工作区的 settings 表预读深度思考状态（平滑兼容历史旧存值）。
 * 思考内容显示偏好不在此持有者内；自定义提示词仍走 settings 特性自己的存储。
 */
import { jsonCodec, type SettingSpec } from '../../../../../src/features/settings/index.js'
import { setSearch, setThinking, useSettings } from '../../../../../src/services/settings.js'
import type { ResponsesReasoningMode } from '@jingluo/contracts/apiWire'

export type ChatRequestPreferencesState = {
  readonly thinking: boolean
  readonly reasoning?: ResponsesReasoningMode
  readonly search: boolean
  /** 当前会话的自定义提示词（已 trim；空串 = 没有） */
  readonly customPrompt: string
  /** 模型选择里的模型名（`models.selection`）；null = 还没读到 / 没选，用默认模型 */
  readonly model: string | null
}

export type ChatReasoningStore = {
  read(key: string): Promise<string | null>
  write(key: string, value: string): Promise<void>
}

const CHAT_REASONING_KEY = 'chat.requestReasoning'

export type ChatRequestPreferences = {
  bindReasoningStore(store: ChatReasoningStore): Promise<void>
  get(): ChatRequestPreferencesState
  set(patch: Partial<ChatRequestPreferencesState>): void
  subscribe(listener: () => void): () => void
}

/**
 * 基准初值：冷启动时默认「深度思考开 / 智能搜索关」。
 */
const initialChatRequestPreferences = (): ChatRequestPreferencesState => {
  const settings = useSettings.getState()
  return {
    thinking: settings.thinking,
    search: settings.search,
    customPrompt: '',
    model: null,
  }
}

export const DEFAULT_CHAT_REQUEST_PREFERENCES: ChatRequestPreferencesState = Object.freeze(
  initialChatRequestPreferences()
)

export const createChatRequestPreferences = (
  initial: ChatRequestPreferencesState = DEFAULT_CHAT_REQUEST_PREFERENCES
): ChatRequestPreferences => {
  let state = initial
  let reasoningStore: ChatReasoningStore | undefined
  let pendingWrite = Promise.resolve()
  let reasoningRevision = 0
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    async bindReasoningStore(store) {
      const fallbackThinking = DEFAULT_CHAT_REQUEST_PREFERENCES.thinking
      reasoningStore = store
      const before = reasoningRevision
      try {
        await pendingWrite
        const raw = await store.read(CHAT_REASONING_KEY)
        let saved: unknown = null
        try {
          saved = raw === null ? null : JSON.parse(raw)
        } catch {
          // Invalid preference values fall back to legacy/default thinking state.
        }
        const value = saved as { thinking?: unknown; override?: unknown; mode?: unknown; reasoning?: unknown } | null
        const reasoning: ResponsesReasoningMode =
          value?.reasoning === 'on' || value?.reasoning === 'off' ? value.reasoning : 'auto'
        let restoredThinking: boolean | null = null
        if (typeof value?.thinking === 'boolean') {
          restoredThinking = value.thinking
        } else if (typeof value?.override === 'boolean') {
          restoredThinking = value.override
        } else if (value?.mode === 'fast' || value?.mode === 'expert') {
          restoredThinking = value.mode === 'expert'
        } else {
          const legacyThinking = await store.read('chat-demo:thinking')
          if (legacyThinking === 'true' || legacyThinking === 'false') {
            restoredThinking = legacyThinking === 'true'
          } else {
            const legacyMode = await store.read('chat-demo:chat-mode')
            restoredThinking = legacyMode === 'fast' ? false : fallbackThinking
          }
        }
        if (reasoningStore !== store || reasoningRevision !== before) return
        const thinking = reasoning === 'on' ? true : reasoning === 'off' ? false : restoredThinking
        state = { ...state, thinking, reasoning }
        for (const listener of [...listeners]) listener()
      } catch {
        // An unavailable preference store must not make app startup fail.
      }
    },
    set(patch) {
      const changedReasoning = patch.thinking !== undefined || patch.reasoning !== undefined
      if (changedReasoning) reasoningRevision += 1
      const nextReasoning =
        patch.reasoning !== undefined
          ? patch.reasoning
          : patch.thinking !== undefined
            ? (patch.thinking ? 'on' : 'off')
            : state.reasoning
      const nextThinking =
        patch.thinking !== undefined
          ? patch.thinking
          : patch.reasoning === 'on'
            ? true
            : patch.reasoning === 'off'
              ? false
              : state.thinking
      if (changedReasoning) {
        setThinking(nextThinking)
      }
      if (patch.search !== undefined) {
        setSearch(patch.search)
      }
      const next: ChatRequestPreferencesState = {
        ...state,
        ...patch,
        thinking: nextThinking,
        ...(nextReasoning === undefined ? {} : { reasoning: nextReasoning }),
      }
      const store = reasoningStore
      if (store !== undefined && changedReasoning) {
        const value = JSON.stringify({ thinking: next.thinking, reasoning: next.reasoning ?? 'auto' })
        pendingWrite = pendingWrite.then(() => store.write(CHAT_REASONING_KEY, value)).catch(() => {})
      }
      const changed = (Object.keys(next) as (keyof ChatRequestPreferencesState)[]).some(
        (key) => next[key] !== state[key]
      )
      if (!changed) {
        return
      }
      state = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** 全应用唯一一份（只有一个聊天工作台）；测试可以用 `createChatRequestPreferences()` 自建。 */
export const chatRequestPreferences: ChatRequestPreferences = createChatRequestPreferences()

/** UI and request assembly consume the same already-resolved preference. */
export const effectiveThinking = (state: ChatRequestPreferencesState): boolean =>
  state.reasoning === 'on' || (state.reasoning !== 'off' && state.thinking)

/** 自定义提示词的最大长度（码点），照旧版 `promptLimit.ts` 的 1000 字。 */
export const SESSION_PROMPT_MAX_CHARS = 1000

/** 会话级系统提示词在 SQLite `settings` 表中的键前缀与 ASCII B-Tree 范围上界（'.' = 46, '/' = 47）。 */
export const SESSION_PROMPT_KEY_PREFIX = 'chat.sessionPrompt.'
export const SESSION_PROMPT_KEY_RANGE_END = 'chat.sessionPrompt/'

/**
 * 「仅对当前聊天生效」的提示词：每个会话一把键，值是 JSON 字符串。
 * 走 `features.settings`（SQLite `settings` 表），不碰 localStorage，也不改 `Session` 契约。
 */
export const sessionPromptSpec = (sessionId: string): SettingSpec<string> => ({
  key: `${SESSION_PROMPT_KEY_PREFIX}${sessionId}`,
  defaultValue: '',
  codec: jsonCodec<string>(),
  owner: 'settings',
})

const sessionPromptChangeListeners = new Set<() => void>()

/** 备份导入或恢复点恢复批量改写 `chat.sessionPrompt.*` 后，通知活跃会话 UI 重读最新系统提示词。 */
export const notifySessionPromptsChanged = (): void => {
  for (const listener of [...sessionPromptChangeListeners]) {
    listener()
  }
}

export const subscribeSessionPromptsChanged = (listener: () => void): (() => void) => {
  sessionPromptChangeListeners.add(listener)
  return () => {
    sessionPromptChangeListeners.delete(listener)
  }
}
