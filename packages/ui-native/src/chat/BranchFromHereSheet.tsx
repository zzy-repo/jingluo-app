/**
 * 「从这里分支」的确认弹层（W14-04 子项 E）。
 *
 * 弹层只显示 ViewModel 算好的**两组数字**：
 *   · 带入 N 条（`kept`）；
 *   · **之后的 M 条不会带入**（`dropped`）—— 这一行是弹层存在的理由：
 *     会话级分支会**新建一条会话**，分叉点之后的回答不会跟过去。不先说清楚，
 *     用户会以为「分支」等于「复制整段对话」。
 *
 * 数字只有一处来源（`branchPointOf` 的返回值），组件不数、不猜、不四舍五入。
 * 锚点不在可见路径上时 `confirmable === false`：只解释、不给确认按钮 ——
 * 降级成「末条」会分叉出用户从未选过的历史。
 *
 * 弹层用共享的 `Modal`（系统返回键 / 遮罩点击都走 `onRequestClose`，
 * 不会出现「返回键没反应」的死键）；这里 `dismissible` 保持默认开：分支不危险，取消无害。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { Modal } from '../components/Modal.js'
import { useTokens } from '../theme/useTokens.js'
import { CHAT_TOOL_IDS } from './chatToolIds.js'

export interface BranchFromHereSheetProps {
  readonly visible: boolean
  readonly title: string
  /** 主文案（含带入 / 不带入两句） */
  readonly message: string
  /** 「带入 N 条」 */
  readonly keptMessage: string
  /** 「之后的 M 条不会带入」 */
  readonly droppedMessage: string
  readonly confirmLabel: string
  readonly cancelLabel: string
  /** `false` = 锚点不在可见路径上：只解释，不给确认按钮 */
  readonly confirmable: boolean
  readonly busy?: boolean
  readonly nameField?: ReactNode
  readonly onConfirm: () => void
  readonly onCancel: () => void
  readonly testID?: string
}

export function BranchFromHereSheet(props: BranchFromHereSheetProps): ReactNode {
  const tokens = useTokens()
  return (
    <Modal
      visible={props.visible}
      title={props.title}
      testID={props.testID ?? CHAT_TOOL_IDS.branchConfirm}
      confirmLabel={props.confirmable ? props.confirmLabel : undefined}
      cancelLabel={props.cancelLabel}
      onConfirm={props.confirmable ? props.onConfirm : undefined}
      onRequestClose={props.onCancel}
      busy={props.busy}
    >
      {/*
        旧版弹层正文容器是 `.dialogBody`（`SessionBranch.module.css:91-93`，只有 `box-sizing: border-box`，
        内边距由 `Modal` 自己给 `22px 24px`，见 `Modal.module.css:48`），RN 里 `box-sizing` 恒为 border-box，
        所以这层不需要任何样式，只负责纵向排列。
      */}
      <View style={styles.body}>
        {/*
          对应 `.confirm`（`SessionBranch.module.css:95-100`）：
          `margin: 0 0 12px; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px`。
          字号行高走 `tokens.type.ui`（14/22/400，`theme.css:15` + `:270` 同一档），
          颜色走 `tokens.color.text`（= `--dsw-alias-label-primary`），下边距 12 = `tokens.space.md`。
        */}
        <Text style={[tokens.type.ui, { color: tokens.color.text, marginBottom: tokens.space.md }]}>
          {props.message}
        </Text>
        {props.confirmable ? (
          /*
            两句数字对应旧版正文下面那条 `.note`（`SessionBranch.module.css:102-107`：
            `margin: 0 0 12px; font-size: 12px; line-height: 18px`，颜色 `--dsw-alias-label-secondary`）。
            旧版是一条 12/18 的段落；这里按语义拆成「带入 N 条 / 之后的 M 条不会带入」两行，
            字号行高与 `.note` 一致（`tokens.type.caption` = 12/18/400），行距取 `tokens.space.xxs`，
            颜色改成语义色（ok / warning）—— 这是本项目「不带入」必须被看见的既有口径，不是估色。
          */
          <View style={[styles.numbers, { marginBottom: tokens.space.md }]}>
            <Text style={[tokens.type.caption, { color: tokens.color.ok }]}>{props.keptMessage}</Text>
            <Text style={[tokens.type.caption, { color: tokens.color.warning }]}>{props.droppedMessage}</Text>
          </View>
        ) : null}
        {props.confirmable ? props.nameField : null}
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  /** 对应 `.dialogBody`（`SessionBranch.module.css:91-93`）：只有 `box-sizing: border-box`，RN 恒等，故只留纵向排列。 */
  body: { flexDirection: 'column' },
  /** 两句数字纵向排列（旧版 `.note` 是一段，这里是两行）：行距 2 = `tokens.space.xxs`（渲染处给）。 */
  numbers: { flexDirection: 'column', gap: 2 },
})
