/**
 * 聊天消息列表（回收 + 锚点 + 回到底部 + 上滑解锁）。
 *
 * 契约（11-platform-chat §7.2 / WP-BRIEF 第 2 条），每一条都能在这里找到落点：
 *   1. **虚拟列表 + 稳定 ID**：走 components/List.tsx（W11-05 起是 `@shopify/flash-list` 的
 *      FlashList，不是 FlatList）。`keyExtractor` 用消息业务 ID，不用下标 —— 下标 key 在流式
 *      更新时会让列表整行重挂载，滚动位置乱跳。
 *   2. **不在每个 token 时重排历史**：本组件拿到的 items 已是 ViewModel 按 30–60ms 合并后的
 *      快照，组件不做任何缓冲/插值（见 chatViewModel 的 STREAM_FLUSH_MIN_MS）；未提交的增量
 *      走 `streamTail`，只影响那一行的尾巴（见 MessageBubble 的 memo 说明）。
 *   3. **上滑脱离底部锁定**：`onScroll` 是本组件算出来的**唯一**滚动出口 —— 阈值判断在
 *      chat/scrollLock.ts（纯函数，24px）。这里不写滚动库、不程序化滚动：是否跟随新内容由
 *      屏幕按 ViewModel 的 `pinnedToBottom` 决定，本组件只报事实（`anchoredToBottom`）。
 *      注意 `pinnedToBottom` 只由 scroll 事件改变，新消息到达**不许**把它改回 true，
 *      否则用户读历史时视野会被反复拽走。
 *   4. **安全区**：insets 由 shell 注入（top 给列表上内边距、bottom 给输入区），组件不读系统 API ——
 *      这样在 node 侧可测，也不需要额外安装 safe-area 库。
 *   5. **键盘避让**：本组件不碰；由 ChatScreen 用 KeyboardAvoidingView 包裹（见 ChatScreen 注释）。
 */
import { StyleSheet, useWindowDimensions, View } from 'react-native'

import { List, ListContainer, type ScrollOffsets } from '../components/List.js'
import { Button } from '../components/Button.js'
import { EmptyState } from '../components/EmptyState.js'
import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { isAnchoredToBottom } from './scrollLock.js'
import { MessageBubble, type MessageRole, type MessageStatus } from './MessageBubble.js'

export interface MessageListItem {
  readonly id: string
  readonly role: MessageRole
  /** 已提交正文 */
  readonly text: string
  /** 未提交的最后一小块（流式中才有）；变化不触发本行其它部分重渲染 */
  readonly streamTail?: string
  readonly status: MessageStatus
  readonly statusLabel?: string | null
}

/** 一次滚动的采样结果 + 由本组件按阈值算出的结论（屏幕只用结论，不自己再判一遍） */
export interface MessageScrollState extends ScrollOffsets {
  readonly anchoredToBottom: boolean
}

/**
 * 消息列最大宽（本模块逐值抄自旧版 `src/app/global.css`）：
 *   · `:2` `--message-list-max-width: 840px`（宽屏）；
 *   · `:8` 712px（窄屏覆盖），断点在 `:6` `@media (max-width: 1023px)`，即 **≤ 1023 生效**。
 * `tokens.layout` 只收了 padding 与断点、没有这两档宽（本轮不得改 `tokens.ts`），所以就地给出并标出处；
 * 断点直接用 `tokens.layout.messageListNarrowMaxWidth`（1023），与 `ChatBubble` 同一个判据。
 */
const MESSAGE_LIST_MAX_WIDTH = 840
const MESSAGE_LIST_MAX_WIDTH_NARROW = 712

export interface MessageListProps {
  readonly items: readonly MessageListItem[]
  readonly streamingLabel: string
  readonly emptyTitle: string
  readonly emptyDescription?: string
  readonly jumpLabel: string
  /** 用户是否在底部（决定是否跟随新内容）；只由 scroll 事件改变 */
  readonly pinnedToBottom: boolean
  /** 用户上滑后是否显示「回到底部」入口 */
  readonly showJumpToBottom: boolean
  readonly onJumpToBottom: () => void
  readonly onScrollOffsets: (offsets: ScrollOffsets) => void
  /**
   * 「上滑脱离底部锁定」所需的滚动回调：本组件把三个数字 + 阈值结论一起交出去，
   * 屏幕据此更新 `pinnedToBottom` / `showJumpToBottom`。缺省不影响渲染。
   */
  readonly onScroll?: (state: MessageScrollState) => void
  /** 由 shell 注入的安全区内边距（不读系统 API） */
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly testID?: string
}

export function MessageList(props: MessageListProps) {
  const tokens = useTokens()
  const { width } = useWindowDimensions()
  /**
   * 消息列表 + 列容器（对应旧版 `MessageList.module.css:83-88` `.column`）：
   *   `width: calc(var(--message-list-max-width) - 2 * var(--message-list-padding-horizontal));`
   *   `max-width: calc(100% - 40px);` `margin: 0 auto;` `padding-bottom: 24px;`
   *
   * 那两条 calc 里减掉的 2×padding 就是消息行的**左右行内 padding**（44 / 窄屏 36，
   * `src/app/global.css:3` / `:9`，`tokens.layout.messageListPaddingHorizontal{,Narrow}`）。
   * RN 侧这 2×padding 由每个消息行自己带着（`ChatBubble` 的 `.container`、`ChatWorkbench`
   * 的消息行都用 `tokens.layout` 同一个值），所以本组件只给「列容器总宽」：
   *   min(--message-list-max-width, 屏宽) −  行内 2×padding  =  旧版 `.column` 的内容宽
   * 即 840−88 = 752（≤1023 时 712−72 = 640），与旧版逐像素相同 —— 这也是「气泡宽的第二个真源」：
   * 行 padding 与这里取同一个 token，两边不会各写一份，气泡就不会像 L1 那样比旧版宽 56px。
   * `max-width: calc(100% - 40px)` 的两侧最小留白被 min(…, 屏宽) 覆盖（列宽永不超过屏宽）。
   */
  const columnWidth = Math.min(
    width <= tokens.layout.messageListNarrowMaxWidth
      ? MESSAGE_LIST_MAX_WIDTH_NARROW
      : MESSAGE_LIST_MAX_WIDTH,
    width
  )
  return (
    <ListContainer>
      <View style={[styles.wrap, { paddingTop: props.insets.top, paddingBottom: props.insets.bottom }]}>
        <List
          testID={props.testID ?? TEST_IDS.chat.messageList}
          items={props.items}
          keyExtractor={(item) => item.id}
          pinNewContent={props.pinnedToBottom}
          /**
           * `.column` 的三条：宽度、`margin: 0 auto`（RN = `alignSelf: 'center'`）、
           * `padding-bottom: 24px`（`MessageList.module.css:87`，= `tokens.space.xl`）。
           * 旧版列容器没有消息间距（`gap`），行与行之间的留白住在每一行身上
           * （用户行 `UserMessage.module.css:5` 16px、助手行 `AssistantMessage.module.css:9-11` 6px），
           * 所以这里也不加 `gap` / `ItemSeparatorComponent`，否则间距会翻倍。
           */
          contentStyle={{
            width: columnWidth,
            alignSelf: 'center',
            paddingBottom: tokens.space.xl,
          }}
          onScrollOffsets={(offsets) => {
            props.onScrollOffsets(offsets)
            props.onScroll?.({ ...offsets, anchoredToBottom: isAnchoredToBottom(offsets) })
          }}
          renderItem={(item) => (
            <MessageBubble
              id={item.id}
              role={item.role}
              text={item.text}
              streamTail={item.streamTail}
              status={item.status}
              statusLabel={item.statusLabel}
              streamingLabel={props.streamingLabel}
            />
          )}
          /**
           * 空态：旧版 `MessageList.module.css` **没有**空态样式 —— 空会话由 `Welcome` 绘制
           * （`Welcome.module.css:31` `max-width: var(--message-list-max-width)`，即与本节同一条 840），
           * 所以 RN 侧把 `EmptyState` 放进同一个列容器里（列宽已由 `contentStyle` 约束成 840/712），
           * 视觉口径与旧版 Welcome 一致。加载态在旧版这一模块里也没有（首屏骨架是 `VirtualRows`
           * 的估算行高，不在 CSS 里），故不虚构一套，见 gaps。
           */
          empty={<EmptyState title={props.emptyTitle} description={props.emptyDescription} />}
        />
        {props.showJumpToBottom ? (
          <View style={[styles.jumpWrap, { bottom: tokens.space.lg + props.insets.bottom }]}>
            <Button
              testID={TEST_IDS.chat.jumpToBottom}
              label={props.jumpLabel}
              variant="secondary"
              onPress={props.onJumpToBottom}
              accessibilityHint={props.jumpLabel}
            />
          </View>
        ) : null}
      </View>
    </ListContainer>
  )
}

const styles = StyleSheet.create({
  /**
   * 对应旧版 `MessageList.module.css:1-5` `.container`
   * （`flex: 1; min-height: 0; display: flex; flex-direction: column`）。
   * `min-height: 0` 在 RN 里要显式写：列表在纵向 flex 里必须有可收缩的下界，
   * 否则内容一多它会把父容器顶出屏外（`overflow-y: scroll` 那条旧版靠滚动容器表达，
   * RN 由 FlashList 自己承担，不在这一层）。
   */
  wrap: {
    flex: 1,
    minHeight: 0,
    flexDirection: 'column',
  },
  /**
   * 对应旧版 `MessageList.module.css` 无对应块：`ScrollToBottomButton` 是单独模块，
   * 旧版由输入区（footer）挂载；RN 侧窄屏没有输入区外墙，这里先用绝对定位居中兜住。
   */
  jumpWrap: {
    position: 'absolute',
    alignSelf: 'center',
  },
})
