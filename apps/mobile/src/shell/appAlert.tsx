import type { ReactNode } from 'react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { StyleSheet, View } from 'react-native'

import { AppText, Button, itemTestId, Modal, testId, useTokens } from '@jingluo/ui-native'

export type AppAlertButtonStyle = 'default' | 'cancel' | 'destructive'

export interface AppAlertButton {
  /** 业务使用的稳定标识，与可翻译的按钮文案分开。 */
  readonly key: string
  readonly text: string
  readonly style?: AppAlertButtonStyle
}

export interface AppAlertOptions {
  readonly title: string
  readonly message?: string
  /** 至少一颗。遮罩和系统返回键选择 cancel 按钮；没有 cancel 按钮时忽略这两种手势。 */
  readonly buttons: readonly AppAlertButton[]
}

interface PendingAlert {
  readonly id: number
  readonly options: AppAlertOptions
  readonly resolve: (key: string | null) => void
}

export const ALERT_MODAL_TEST_ID = testId('common', 'alertModal')
export const ALERT_MESSAGE_TEST_ID = testId('common', 'alertMessage')
export const alertActionTestId = (key: string): string => itemTestId('common', 'alertAction', key)

// 同一帧可能收到多条请求，宿主按入队顺序一次展示一条。
const pending: PendingAlert[] = []
const listeners = new Set<() => void>()
let nextAlertId = 1

const notify = (): void => {
  for (const listener of listeners) {
    listener()
  }
}

export const subscribeAppAlert = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 队首引用稳定，可用作 useSyncExternalStore 的快照。 */
export const peekAppAlert = (): PendingAlert | null => pending[0] ?? null

const settleAlert = (id: number, key: string): void => {
  // 忽略退场期间旧弹窗的重复事件，避免它们影响下一条请求。
  const item = peekAppAlert()
  if (item === null || item.id !== id) {
    return
  }
  pending.shift()
  notify()
  item.resolve(key)
}

const cancelKeyOf = (options: AppAlertOptions): string | null =>
  options.buttons.find((button) => button.style === 'cancel')?.key ?? null

/** 在原生端与 Web 使用同一个应用主题弹层，返回选中的按钮 key。 */
export const showAlert = (options: AppAlertOptions): Promise<string | null> => {
  if (options.buttons.length === 0) {
    return Promise.reject(new Error('showAlert 至少要一颗按钮：没有按钮就没有关闭通路，promise 会永远挂着。'))
  }
  return new Promise((resolve) => {
    pending.push({ id: nextAlertId, options, resolve })
    nextAlertId += 1
    notify()
  })
}

const actionVariant = (style: AppAlertButtonStyle | undefined): 'secondary' | 'danger' =>
  style === 'destructive' ? 'danger' : 'secondary'

/** 在应用根部挂载一份，统一呈现各页面的确认请求。 */
export function AppAlertHost(): ReactNode {
  const tokens = useTokens()
  const head = useSyncExternalStore(subscribeAppAlert, peekAppAlert, peekAppAlert)
  // 队列清空时保留当前内容，直到 Modal 完成退场动画。
  const [leaving, setLeaving] = useState<PendingAlert | null>(null)
  const drawerMs = tokens.motion.drawerMs
  useEffect(() => {
    if (head !== null) {
      setLeaving(head)
      return
    }
    const timer = setTimeout(() => setLeaving(null), drawerMs)
    return () => clearTimeout(timer)
  }, [head, drawerMs])

  const current = head ?? leaving
  if (current === null) {
    return null
  }
  const cancelKey = cancelKeyOf(current.options)
  const buttons = current.options.buttons
  // 三颗及以上的按钮纵向排列，为较窄的视口留出文字空间。
  const stacked = buttons.length > 2
  return (
    <Modal
      visible={head !== null}
      title={current.options.title}
      showCloseButton={false}
      dismissible={cancelKey !== null}
      onRequestClose={() => {
        if (cancelKey !== null) {
          settleAlert(current.id, cancelKey)
        }
      }}
      showCancelButton={false}
      testID={ALERT_MODAL_TEST_ID}
    >
      {current.options.message === undefined ? null : (
        <AppText variant="body" tone="secondary" testID={ALERT_MESSAGE_TEST_ID}>
          {current.options.message}
        </AppText>
      )}
      <View
        style={[
          styles.actions,
          {
            flexDirection: stacked ? 'column' : 'row',
            justifyContent: stacked ? 'flex-start' : 'flex-end',
            alignItems: stacked ? 'stretch' : 'center',
            gap: tokens.space.sm,
            marginTop: tokens.space.roomy,
          },
        ]}
      >
        {buttons.map((button) => (
          <Button
            key={button.key}
            testID={alertActionTestId(button.key)}
            label={button.text}
            variant={actionVariant(button.style)}
            fullWidth={stacked}
            onPress={() => settleAlert(current.id, button.key)}
          />
        ))}
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  actions: {
    flexShrink: 0,
  },
})
