/**
 * 消息气泡。**只渲染一个消息的当前快照**，不做去重、不做合并、不持有流式缓冲。
 *
 * 为什么不做：流式合并（30–60ms）与终态判定都在 ViewModel（apps/mobile/.../chatViewModel.ts）。
 * 组件一旦自己攒 buffer，就会出现「UI 显示的文本」和「已保存的文本」两套状态 —— 停止/失败时
 * 丢字就是这么来的。
 *
 * W11-05 流式增量渲染（本条是真实现里的**性能契约**，不是注释承诺）：
 *   气泡的文本拆成两块 —— `text`（已提交的正文，只在窗口 flush 时变化）与
 *   `streamTail`（窗口内**还在增长的最后一小块**）。三者配合：
 *     1. `MessageBubble` 用 `React.memo` 包起来：列表里没变的历史消息，父组件重渲染时整行不重渲染；
 *     2. `CommittedText` 也是 memo 的，props 只有 `text` / `tone` —— 正文没提交就不动；
 *     3. 每个 chunk 只改 `streamTail` 这一个 prop，因此只有 `StreamTail` 这个很小的子树重渲染。
 *   不做这件事的后果是可测的：一条 8k 字的消息，每 30ms 重渲染一次**整段文本**，RN 侧要重新
 *   测量整块文本布局，中低端 Android 上就是肉眼可见的掉帧 + 输入法卡顿。
 *
 * 文本渲染边界：这里按**纯文本**渲染。Markdown AST → RN 的渲染器（段落/表格/公式/代码块）
 * 属独立的渲染包，不在本包 scope；本组件预留 `renderText` 注入点，接上后只替换这一段。
 *
 * 长按复制：正文 `selectable`，用户可以跨段选中（11 §6.1 明确要求测长按选词/跨段复制）。
 */
import { memo, type ReactElement } from 'react'
import { StyleSheet, View } from 'react-native'

import { itemTestId, TEST_IDS } from '../testIDs.js'
import { useTokens, useUiTheme } from '../theme/useTokens.js'
import { GlassSurface } from '../components/GlassSurface.js'
import { AppText, type TextTone } from '../components/Text.js'
import { StreamCursor } from './StreamCursor.js'

export type MessageRole = 'user' | 'assistant'
/** 与 11 §7.1 的单一消息状态机同口径，UI 不额外发明状态 */
export type MessageStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

export interface MessageBubbleProps {
  readonly id: string
  readonly role: MessageRole
  /** 已提交的正文（只在 ViewModel 的 flush 窗口到达时变化） */
  readonly text: string
  /**
   * 窗口内还在增长的最后一小块（可选）。变化频率 = 上游 chunk 频率，**不触发正文重渲染**；
   * 缺省表示"当前没有未提交增量"（非流式消息、或刚好在两次 flush 之间）。
   */
  readonly streamTail?: string
  readonly status: MessageStatus
  /** 终态原因（stopped / error 时展示，例如「已停止」）；null 与 undefined 都表示"不展示" */
  readonly statusLabel?: string | null
  readonly streamingLabel: string
  /** 需要 Markdown 渲染时注入；本包默认纯文本 */
  readonly renderText?: (text: string) => ReactElement
}

/**
 * 已提交正文：memo 的。`text` 不变就不重渲染 —— 这是「按 chunk 追加而不整块重渲染」的第一半。
 * 用嵌套 `<Text>`（RN 支持 Text 里嵌 Text 并保持同一行内流）而不是并列两个 Text：
 * 并列会让未提交的尾巴换行，看起来像"每 30ms 断一次行"。
 */
const CommittedText = memo(function CommittedText(props: { readonly text: string; readonly tone: TextTone }) {
  return (
    <AppText variant="body" tone={props.tone} selectable>
      {props.text}
    </AppText>
  )
})

/**
 * 未提交的尾巴：props 里**只有** `chunk` 与 `tone`，没有整段正文 ——
 * 这是第二半：chunk 追加时只有这个子树重渲染。
 */
const StreamTail = memo(function StreamTail(props: { readonly chunk: string; readonly tone: TextTone }) {
  return (
    <AppText variant="body" tone={props.tone}>
      {props.chunk}
    </AppText>
  )
})

function MessageBubbleImpl(props: MessageBubbleProps) {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const mine = props.role === 'user'
  const showCursor = props.status === 'streaming' || props.status === 'pending'
  const tone: TextTone = mine && !isLiquidGlass ? 'onAccent' : 'primary'
  const body = props.renderText !== undefined ? props.renderText(props.text) : null
  const tail = props.streamTail !== undefined && props.streamTail !== '' ? props.streamTail : undefined
  const inner = (
    <>
      {body ?? (
        <AppText variant="body" tone={tone} selectable>
          <CommittedText text={props.text} tone={tone} />
          {tail !== undefined ? <StreamTail chunk={tail} tone={tone} /> : null}
        </AppText>
      )}
      {showCursor ? (
        <View style={styles.cursorRow}>
          <StreamCursor accessibilityLabel={props.streamingLabel} />
        </View>
      ) : null}
      {props.statusLabel != null && props.status !== 'done' ? (
        <AppText
          variant="caption"
          tone={props.status === 'error' ? 'danger' : mine && !isLiquidGlass ? 'onAccent' : 'muted'}
          testID={TEST_IDS.chat.messageStatus}
        >
          {props.statusLabel}
        </AppText>
      ) : null}
    </>
  )
  return (
    <View
      testID={itemTestId('chat', 'bubble', props.id)}
      style={[
        styles.row,
        mine ? styles.rowMine : styles.rowTheirs,
        { paddingHorizontal: tokens.space.lg, paddingVertical: tokens.space.xs },
      ]}
    >
      {isLiquidGlass ? (
        <GlassSurface
          variant="capsule"
          material="clear"
          radius={tokens.radius.bubble}
          tintColor={
            mine
              ? (isDark ? 'rgba(44, 44, 48, 0.66)' : 'rgba(241, 242, 246, 0.66)')
              : (isDark ? 'rgba(34, 34, 38, 0.62)' : 'rgba(255, 255, 255, 0.72)')
          }
          fallbackBackgroundColor={
            mine
              ? (isDark ? 'rgba(42, 42, 46, 0.80)' : 'rgba(243, 244, 247, 0.84)')
              : (isDark ? 'rgba(32, 32, 36, 0.76)' : 'rgba(250, 250, 252, 0.86)')
          }
          borderColor={isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.075)'}
          style={[
            styles.liquidBubble,
            {
              paddingHorizontal: tokens.space.md,
              paddingVertical: tokens.space.sm,
            },
          ]}
        >
          <View style={{ zIndex: 1, gap: tokens.space.xxs }}>{inner}</View>
        </GlassSurface>
      ) : (
        <View
          style={[
            styles.bubble,
            {
              backgroundColor: mine ? tokens.color.accent : tokens.color.bgElevated,
              borderColor: tokens.color.border,
              borderRadius: tokens.radius.lg,
              paddingHorizontal: tokens.space.md,
              paddingVertical: tokens.space.sm,
              gap: tokens.space.xxs,
            },
          ]}
        >
          {inner}
        </View>
      )}
    </View>
  )
}

/**
 * memo 的默认比较是 props **浅比较**，正是这里要的：父列表因滚动/新消息重渲染时，
 * 未变化的历史气泡 props 全等（`id`/`role`/`text`/`status`…），整行跳过。
 */
export const MessageBubble = memo(MessageBubbleImpl)

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
  },
  rowMine: {
    justifyContent: 'flex-end',
  },
  rowTheirs: {
    justifyContent: 'flex-start',
  },
  bubble: {
    /** 单条消息最宽 86%：留出对侧空白，长中文段落才有"我/对方"的视觉区分 */
    maxWidth: '86%',
    borderWidth: 1,
  },
  liquidBubble: {
    maxWidth: '86%',
  },
  cursorRow: {
    flexDirection: 'row',
  },
})
