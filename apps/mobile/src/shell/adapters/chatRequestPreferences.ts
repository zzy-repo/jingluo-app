/**
 * 聊天「请求参数」的运行期持有者（深度思考 / 智能搜索 / 快速·专家 / 本会话自定义提示词）。
 *
 * 为什么需要它：这四个开关以前只活在 ui-native `useChatPreferences` 的 `useState` 里，
 * 点了只改胶囊的高亮，**从不进入请求体**（`createReply` 读的是 `plan.settings.read()`，
 * 装配层给的是写死的 `{thinking:false, search:false}`）。这里提供一份**同步可读**的持有者：
 *   · 界面（`app/index.tsx`）经 `useChatRequestPreferences` 订阅并写入；
 *   · 装配层（`productionAssembly` → `createProductionChatDeps`）在每一轮构造请求时同步读它。
 *
 * 模式提供思考默认值（专家开、快速关）；显式选择覆盖默认并在切模式时保留。
 * 生产装配从活跃工作区的 settings 表预读模式和覆盖值，旧版仅提供默认档位。
 * 搜索及旧 Web 模式镜像仍通过基准 settings 写入口。思考内容显示偏好不在此持有者内。
 *
 * 自定义提示词仍走 settings 特性自己的存储（见 `sessionPromptSpec`），持有者里只是内存副本。
 */
import { jsonCodec, type SettingSpec } from '../../../../../src/features/settings/index.js'
import { setChatMode, setSearch, useSettings } from '../../../../../src/services/settings.js'
import type { ResponsesReasoningMode } from '@jingluo/contracts/apiWire'

export type ChatRequestMode = 'fast' | 'expert'

export type ChatRequestPreferencesState = {
  readonly mode: ChatRequestMode
  readonly thinking: boolean
  readonly thinkingOverride?: boolean | null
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
 * 基准的初值（不在这里写字面量）：冷启动时 `useSettings` 已经按基准口径把
 * 「没存过 = 专家 / 深度思考开 / 智能搜索关」展开好了，直接取它即可。
 */
const initialChatRequestPreferences = (): ChatRequestPreferencesState => {
  const settings = useSettings.getState()
  return {
    mode: settings.chatMode,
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
      const fallbackMode = DEFAULT_CHAT_REQUEST_PREFERENCES.mode
      reasoningStore = store
      const before = reasoningRevision
      try {
        await pendingWrite
        const raw = await store.read(CHAT_REASONING_KEY)
        let saved: unknown = null
        try {
          saved = raw === null ? null : JSON.parse(raw)
        } catch {
          // Invalid preference values fall back to the legacy/default mode.
        }
        const value = saved as { mode?: unknown; override?: unknown; reasoning?: unknown } | null
        let mode = value?.mode
        if (mode !== 'fast' && mode !== 'expert') {
          mode = await store.read('chat-demo:chat-mode')
          if (mode !== 'fast' && mode !== 'expert') {
            mode = (await store.read('chat-demo:thinking')) === 'false' ? 'fast' : fallbackMode
          }
        }
        if (reasoningStore !== store || reasoningRevision !== before) return
        const restoredMode: ChatRequestMode = mode === 'fast' ? 'fast' : 'expert'
        const thinkingOverride = typeof value?.override === 'boolean' ? value.override : null
        const reasoning = value?.reasoning === 'on' || value?.reasoning === 'off' ? value.reasoning : 'auto'
        state = { ...state, mode: restoredMode, thinkingOverride, thinking: thinkingOverride ?? (restoredMode === 'expert'), reasoning }
        for (const listener of [...listeners]) listener()
      } catch {
        // An unavailable preference store must not make app startup fail.
      }
    },
    set(patch) {
      // 落盘走基准的两个写入口：`mode` → `setChatMode`（顺带把 `thinking` 镜像写成
      // `mode === 'expert'`，与基准 `settings.ts:233-238` 一致）、`search` → `setSearch`。
      // 其余字段（`customPrompt` / `model`）仍只放内存。
      if (patch.mode !== undefined) {
        setChatMode(patch.mode)
      }
      if (patch.search !== undefined) {
        setSearch(patch.search)
      }
      const changedReasoning = patch.mode !== undefined || patch.thinking !== undefined ||
        patch.thinkingOverride !== undefined || patch.reasoning !== undefined
      if (changedReasoning) reasoningRevision += 1
      const mode = patch.mode ?? state.mode
      const thinkingOverride = patch.thinking ?? (patch.thinkingOverride !== undefined ? patch.thinkingOverride : state.thinkingOverride ?? null)
      const next = { ...state, ...patch, mode, thinkingOverride, thinking: thinkingOverride ?? (mode === 'expert') }
      const store = reasoningStore
      if (store !== undefined && changedReasoning) {
        const value = JSON.stringify({ mode, override: thinkingOverride, reasoning: next.reasoning })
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

/**
 * 「仅对当前聊天生效」的提示词：每个会话一把键，值是 JSON 字符串。
 * 走 `features.settings`（SQLite `settings` 表），不碰 localStorage，也不改 `Session` 契约。
 */
export const sessionPromptSpec = (sessionId: string): SettingSpec<string> => ({
  key: `chat.sessionPrompt.${sessionId}`,
  defaultValue: '',
  codec: jsonCodec<string>(),
  owner: 'settings',
})
