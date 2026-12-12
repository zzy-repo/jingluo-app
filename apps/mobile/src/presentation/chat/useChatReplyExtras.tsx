import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { SiteThumbnails } from '@jingluo/ui-native'

import type {
  Source,
  ThinkingDisplay,
} from '../../../../../src/services/chat/index.js'

import { buildReplyExtras, type ChatReplyExtras, type ChatReplyMessage, type ChatReplyNoticeHandlers } from './chatReplyExtras.js'
import { visibleAssistantMapOf, type ChatSession, type WorkbenchView } from './chatScreenModel.js'

export interface UseChatReplyExtrasInput {
  readonly session: ChatSession | null

  readonly streamingMessageId: string | null
  readonly liveReasoning?: WorkbenchView['liveReasoning']
  readonly messages: WorkbenchView['messages']

  readonly thinkingDisplay?: ThinkingDisplay
  readonly noticeHandlers?: ChatReplyNoticeHandlers
}

export interface UseChatReplyExtrasResult {
  readonly replyExtras: (messageId: string) => ChatReplyExtras | null

  readonly onToggleExpanded: (messageId: string, next: boolean) => void
}

const useStreamingTick = (active: boolean): number => {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) {
      return undefined
    }
    const timer = setInterval(() => setTick((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [active])
  return tick
}

export const useChatReplyExtras = (input: UseChatReplyExtrasInput): UseChatReplyExtrasResult => {
  const { session, streamingMessageId, liveReasoning, messages, noticeHandlers } = input
  const thinkingDisplay: ThinkingDisplay = input.thinkingDisplay ?? 'collapsed'
  const activeMessage = streamingMessageId === null ? undefined : messages.find((message) => message.id === streamingMessageId)
  const activeText = activeMessage?.text ?? ''
  // 仅在首字等待期（activeText === ''）或思考流实时计时（liveReasoning !== undefined）才启动 1s 计时器；
  // 普通正文输出阶段及非活跃列表不再每秒唤醒整棵组件树。
  const needsStreamingTick = streamingMessageId !== null && (liveReasoning !== undefined || activeText === '')
  const tick = useStreamingTick(needsStreamingTick)
  // The active row can exist before its persisted reply is available under the same ID.
  const optimisticReply = useMemo<ChatReplyMessage | undefined>(() => {
    if (activeMessage?.optimisticStartedAtMs === undefined || activeMessage.role !== 'assistant' ||
      activeMessage.text !== '' || (activeMessage.status !== 'pending' && activeMessage.status !== 'streaming')) {
      return undefined
    }
    return {
      id: activeMessage.id,
      role: 'assistant',
      createdAt: activeMessage.optimisticStartedAtMs,
      status: activeMessage.status,
      model: null,
      prefix: false,
      blocks: [],
    }
  }, [activeMessage])
  const answerStarted = liveReasoning !== undefined && activeText !== '' && thinkingDisplay !== 'hidden'

  const [opened, setOpened] = useState<Readonly<Record<string, { expanded: boolean; answering: boolean }>>>({})
  useEffect(() => {
    if (!answerStarted || streamingMessageId === null) return
    setOpened((current) => current[streamingMessageId]?.answering === true
      ? current
      : { ...current, [streamingMessageId]: { expanded: false, answering: true } })
  }, [answerStarted, streamingMessageId])

  const cache = useRef(new Map<string, { key: string; message: ChatSession['messages'][number]; value: ChatReplyExtras | null }>())

  const renderThumbs = useCallback(
    (sources: readonly Source[]) => <SiteThumbnails sources={sources} />,
    []
  )

  const byId = useMemo(() => visibleAssistantMapOf(session), [session])

  const replyExtras = useCallback(
    (messageId: string): ChatReplyExtras | null => {
      const streaming = messageId === streamingMessageId
      const live = streaming && liveReasoning?.id === messageId ? liveReasoning : undefined
      const source = byId.get(messageId) ?? (optimisticReply?.id === messageId ? optimisticReply : undefined)
      const message = live === undefined ? source : {
        id: messageId,
        role: 'assistant' as const,
        createdAt: live.createdAt,
        status: 'streaming' as const,
        model: null,
        prefix: false,
        blocks: [
          { type: 'thinking' as const, id: `${messageId}-thinking`, thinking: live.text, startedAt: live.createdAt },
          ...(activeText === '' ? [] : [{ type: 'text' as const, id: `${messageId}-text`, text: activeText }]),
        ],
      }
      if (message === undefined) return null
      const manual = opened[messageId]
      const answering = streaming && activeText !== ''
      const openedHere = manual?.answering === answering || !streaming ? manual?.expanded : undefined
      // buildReplyExtras 不依赖正文文本具体内容（仅关心是否已进入 answering 态及 liveReasoning 变化），
      // 缓存键与对比拆出 blocks 中的 activeText，消除流式期间 0% 缓存命中（P9）。
      const cacheKeySource = live === undefined ? source : `${live.createdAt}:${live.text.length}:${answering ? 1 : 0}`
      const key = `${streaming ? tick : 'static'}|${thinkingDisplay}|${openedHere ?? 'auto'}|${live === undefined ? 'static-msg' : cacheKeySource}`
      const hit = cache.current.get(messageId)
      if (hit !== undefined && hit.key === key && (live !== undefined || hit.message === source)) {
        return hit.value
      }
      const value = buildReplyExtras({
        message,
        streaming,
        nowMs: Date.now(),
        thinkingDisplay,
        opened: openedHere ?? (live !== undefined && answering ? false : null),
        renderThumbs,
        ...(noticeHandlers === undefined ? {} : { noticeHandlers }),
      })
      cache.current.set(messageId, { key, message: live !== undefined ? message : source!, value })
      return value
    },
    [byId, streamingMessageId, liveReasoning, activeText, optimisticReply, tick, opened, thinkingDisplay, renderThumbs, noticeHandlers]
  )

  const onToggleExpanded = useCallback((messageId: string, next: boolean): void => {
    const answering = messageId === streamingMessageId && activeText !== ''
    setOpened((current) => ({ ...current, [messageId]: { expanded: next, answering } }))
  }, [streamingMessageId, activeText])

  return { replyExtras, onToggleExpanded }
}
