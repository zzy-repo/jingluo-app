/**
 * 虚拟列表（`@shopify/flash-list` 的 FlashList）。**全库唯一认识列表实现的文件**。
 *
 * W11-05：这一处已从 RN 的 FlatList 换成 FlashList（真依赖，`@shopify/flash-list` 2.3.3）。
 * 上层组件（MessageList / 屏幕）都不认识具体实现，所以这次替换的 diff 只在本文件里。
 *
 * 契约（11-platform-chat §7.2）：
 *   · 回收：FlashList v2 按**实测**行高做回收，没有 `windowSize` / `maxToRenderPerBatch` /
 *     `initialNumToRender` 这些参数（换成按像素的 `drawDistance`）。窗口参数集中在 `LIST_WINDOW`，
 *     不在调用点各写一套 —— 聊天页的性能基线要能一处改。
 *   · 稳定 ID：`keyExtractor` 必填且**由业务主键生成**（调用方传 item.id）。禁止下标当 key：
 *     流式消息会不断变更内容，下标 key 会让列表把整行重新挂载，滚动位置直接跳。
 *   · 锚点：`pinNewContent=true`（跟随底部）时关掉 `maintainVisibleContentPosition`，
 *     新内容把视野一起带着走；`false`（用户已上滑）时保持默认开启 —— 新内容插入不会把
 *     当前可视内容顶走。是否自动滚到底由屏幕按 ViewModel 的 pinnedToBottom 决定，本组件不滚。
 *   · 首屏：`startRenderingFromBottom` 让聊天进来就贴在底部，不用等一次 scrollToEnd（那一次
 *     必然闪一帧空白）。
 *   · 零 DOM：FlashList 的 onScroll 给的是 RN 的 NativeSyntheticEvent，本文件只取三个数字
 *     上抛，不碰任何浏览器 API。
 */
import type { ReactElement } from 'react'
import { FlashList } from '@shopify/flash-list'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'

import { useTokens } from '../theme/useTokens.js'

export interface ScrollOffsets {
  readonly offsetY: number
  readonly contentHeight: number
  readonly viewportHeight: number
}

export interface ListProps<ItemT> {
  readonly items: readonly ItemT[]
  /** 稳定 ID（业务主键），不是下标 */
  readonly keyExtractor: (item: ItemT) => string
  readonly renderItem: (item: ItemT, index: number) => ReactElement | null
  readonly empty: ReactElement
  readonly header?: ReactElement | null
  readonly footer?: ReactElement | null
  /** true = 跟随底部；false = 用户已上滑，新内容不得顶走视野 */
  readonly pinNewContent: boolean
  readonly onScrollOffsets?: (offsets: ScrollOffsets) => void
  readonly onEndReached?: () => void
  /**
   * 列容器版式（旧版 `MessageList.module.css:83-88` `.column`：宽度 / `margin: 0 auto` /
   * `padding-bottom`）。列宽由调用方按屏宽算好传进来 —— 本文件虽是「全库唯一认识列表实现的地方」，
   * 但不该知道「消息列多宽」（那是 `tokens.layout` 的口径，属调用方的事）。
   */
  readonly contentStyle?: StyleProp<ViewStyle>
  readonly testID: string
}

/** 窗口参数的集中定义：性能基线要能一处改，不要在调用点各写一套 */
export const LIST_WINDOW = Object.freeze({
  /** 视口外继续保留的渲染区半径（像素）。FlashList v2 用它取代 FlatList 的 windowSize */
  drawDistance: 480,
  endReachedThreshold: 0.5,
  /** 聊天列表进来就贴底渲染（否则首帧是空白 + 一次可见的跳到底） */
  startRenderingFromBottom: true,
  /** 16ms ≈ 每帧一次 scroll 采样：底部锁定的阈值判断需要这个采样率，低了会漏掉快速上滑 */
  scrollEventThrottle: 16,
})

export function List<ItemT>(props: ListProps<ItemT>) {
  return (
    <FlashList
      testID={props.testID}
      data={props.items}
      keyExtractor={props.keyExtractor}
      renderItem={({ item, index }) => props.renderItem(item, index)}
      extraData={props.pinNewContent}
      drawDistance={LIST_WINDOW.drawDistance}
      /**
       * FlashList 的这一项默认**开**（内容变动时保住锚点）；跟随底部时必须显式关掉，
       * 否则新消息到达会被"保住锚点"按住，用户看到的是内容在下面长、视野不动。
       * `startRenderingFromBottom` 同属这一项（它的类型里就在这儿），与锚点开关无关，恒开。
       */
      maintainVisibleContentPosition={{
        disabled: props.pinNewContent,
        startRenderingFromBottom: LIST_WINDOW.startRenderingFromBottom,
      }}
      onEndReachedThreshold={LIST_WINDOW.endReachedThreshold}
      onEndReached={props.onEndReached}
      scrollEventThrottle={LIST_WINDOW.scrollEventThrottle}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      ListHeaderComponent={props.header ?? undefined}
      ListFooterComponent={props.footer ?? undefined}
      ListEmptyComponent={props.empty}
      contentContainerStyle={[styles.content, props.contentStyle]}
      onScroll={(event) => {
        props.onScrollOffsets?.({
          offsetY: event.nativeEvent.contentOffset.y,
          contentHeight: event.nativeEvent.contentSize.height,
          viewportHeight: event.nativeEvent.layoutMeasurement.height,
        })
      }}
    />
  )
}

const styles = StyleSheet.create({
  /**
   * 对应旧版 `MessageList.module.css:83-88` `.column` 里**只有**这一条与内容盒有关的声明：
   * 空列表时列容器要撑满可视高（`.container { flex: 1; min-height: 0 }`，
   * `MessageList.module.css:1-5`），否则空态会贴在顶部而不是居中。
   * 旧版 `.column` 本身**没有**上下 padding（上留白来自首条消息的 `padding-top: 34px`、
   * 下留白只有那 24px），所以这里不再自带 `paddingVertical` —— 之前那 8 是凭空来的。
   */
  content: {
    flexGrow: 1,
  },
  wrap: {
    flex: 1,
  },
})

/** 列表外层容器：每个屏幕都要一层 `flex:1` + 页面底色，收在这里免得各写一遍写漏 */
export function ListContainer(props: { children: ReactElement }) {
  const tokens = useTokens()
  return <View style={[styles.wrap, { backgroundColor: tokens.color.bg }]}>{props.children}</View>
}
