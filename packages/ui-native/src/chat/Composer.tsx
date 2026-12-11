/**
 * 输入区（Composer）：发送 / 停止 + 组合态守门。
 *
 * 中文输入法组合态（WP-BRIEF 第 2 条、11 §6.1）：
 *   RN 没有公开的组合态 API，所以 `composing` 由平台适配器喂进来（Android 走
 *   TextInput 的 onKeyPress/onChange 推断，iOS 走 markedTextRange 的等价判断）。
 *   本组件在组合态下**禁用发送键**并显示提示；但真正的守门在 ViewModel 的 submit 事件里
 *   （`selectComposerView().blockedReason === 'ime-composing'`）—— 只用 UI 禁用守门是假的，
 *   硬件键盘回车、辅助功能触发点击都能绕过。
 *
 * 键盘避让：不在组件内做（KeyboardAvoidingView 由 ChatScreen 包在最外层），
 * 本组件只吃 `insetsBottom` 作为底部安全区。
 */
import { StyleSheet, View } from 'react-native'

import { Button } from '../components/Button.js'
import { Input } from '../components/Input.js'
import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { AppText } from '../components/Text.js'

export interface ComposerProps {
  readonly draft: string
  readonly onChangeDraft: (text: string) => void
  /** true = 输入法组合态（拼音/注音未上屏） */
  readonly composing: boolean
  /** true = 当前有请求在生成（决定显示"停止"还是"发送"） */
  readonly streaming: boolean
  readonly canSend: boolean
  /** 为什么不让发（组合态 / 正在生成 / 空内容）；null = 无阻碍 */
  readonly blockedReason: 'ime-composing' | 'streaming' | 'empty' | null
  readonly blockedLabel?: string
  readonly placeholder: string
  readonly sendLabel: string
  readonly stopLabel: string
  readonly maxLength: number
  readonly insetsBottom: number
  readonly onSubmit: () => void
  readonly onStop: () => void
  readonly testID?: string
}

export function Composer(props: ComposerProps) {
  const tokens = useTokens()
  const sendDisabled = !props.canSend || props.composing
  return (
    <View
      testID={props.testID ?? TEST_IDS.chat.composer}
      style={[
        styles.bar,
        {
          backgroundColor: tokens.color.bg,
          borderTopColor: tokens.color.border,
          paddingHorizontal: tokens.space.md,
          paddingTop: tokens.space.sm,
          paddingBottom: tokens.space.sm + props.insetsBottom,
          gap: tokens.space.sm,
        },
      ]}
    >
      <Input
        testID={TEST_IDS.chat.composerInput}
        label={props.placeholder}
        placeholder={props.placeholder}
        value={props.draft}
        onChangeText={props.onChangeDraft}
        multiline
        maxLength={props.maxLength}
        returnKeyType="send"
        accessibilityHint={props.blockedReason === 'ime-composing' ? props.blockedLabel : undefined}
        onSubmitEditing={props.onSubmit}
      />
      {props.blockedReason !== null && props.blockedLabel !== undefined ? (
        <AppText variant="caption" tone="muted" testID={TEST_IDS.chat.composerBlocked}>
          {props.blockedLabel}
        </AppText>
      ) : null}
      <View style={[styles.actions, { gap: tokens.space.sm }]}>
        {props.streaming ? (
          <Button testID={TEST_IDS.chat.composerStop} label={props.stopLabel} variant="secondary" onPress={props.onStop} />
        ) : (
          <Button
            testID={TEST_IDS.chat.composerSend}
            label={props.sendLabel}
            disabled={sendDisabled}
            onPress={props.onSubmit}
          />
        )}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    borderTopWidth: 1,
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
})
