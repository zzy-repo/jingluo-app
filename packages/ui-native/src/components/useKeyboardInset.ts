/**
 * 软键盘占掉的高度（dp），给「贴底浮层」把自己顶到键盘上沿用。
 *
 * 为什么要自己量：Android 窗口是 edge-to-edge（`LAYOUT_IN_SCREEN`），`adjustResize` 对 `Modal` 不起作用，
 * `KeyboardAvoidingView` 在 Android 上也没有可用的 `behavior`。旧 APK（WebView `adjustResize`）里面板整体
 * 贴在键盘上沿；这里用 RN 的 `Keyboard` 事件拿键盘高度，调用方把它加进自己的底部偏移即可。
 *
 * 口径：
 *   · 高度**直接取事件给的 `endCoordinates.height`**，不写任何设备常量；
 *   · edge-to-edge 下键盘盖住了导航栏，所以键盘出现时调用方要**去掉**自己原来的 `insets.bottom`
 *     （否则导航栏高度被算了两次，面板离键盘多出一截）；键盘收起（返回 0）再恢复；
 *   · 只在 Android 订阅：iOS 的 `KeyboardAvoidingView behavior="padding"` 已经管了，返回 0 不重复处理。
 */
import { useEffect, useState } from 'react'
import { Keyboard, Platform, type KeyboardEvent } from 'react-native'

/** 从键盘事件取要让出的高度；缺字段 / 负数 / 非有限数一律按 0（不编一个高度出来） */
export const keyboardInsetOf = (event: Pick<KeyboardEvent, 'endCoordinates'> | undefined): number => {
  const height = event?.endCoordinates?.height
  return typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : 0
}

export const useKeyboardInset = (): number => {
  const [inset, setInset] = useState(0)

  useEffect(() => {
    if (Platform.OS !== 'android') {
      return undefined
    }
    const shown = Keyboard.addListener('keyboardDidShow', (event) => setInset(keyboardInsetOf(event)))
    const hidden = Keyboard.addListener('keyboardDidHide', () => setInset(0))
    return () => {
      shown.remove()
      hidden.remove()
    }
  }, [])

  return inset
}
