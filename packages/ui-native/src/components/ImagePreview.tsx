/**
 * 应用内图片预览层（全屏遮罩 + 等比缩进视口内 + 点击/返回键关闭）。
 *
 * 真源：`src/components/base/ImagePreview.tsx`（98 行）+ `ImagePreview.module.css`（71 行）。
 * 每个样式块注明「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 旧版为什么长这样（`ImagePreview.tsx:28-43` 的长注释）：消息里的图片原来是
 * `<a target="_blank">`，点开在新页面打开**原件**，3000px 宽的图在 360 宽屏幕上要横向滚动。
 * 本组件的职责只有一件：遮罩 + 一张等比缩进视口内的图，点任意处或 Esc 关闭。
 *
 * RN 与 Web 的差异（都写进 gaps，不假装做到）：
 *   1. `object-fit: contain` → RN `<Image resizeMode="contain">`（同一件事，名字不同）。
 *      `max-width/max-height: 100%` + `width/height: auto` 在 RN 没有等价物（不写尺寸就是 0×0），
 *      所以用「撑满内容盒 + contain」表达同一个视觉结果：图居中、不裁切、不拉伸。
 *   2. 旧版 `detectObjectFit()`（`ImagePreview.tsx:19-26`）探测内核认不认 `object-fit`；
 *      RN 的 `resizeMode` 是原生能力，不需要探测 —— 这条探测逻辑**不复刻**（没有对应物）。
 *   3. Esc 关闭（`ImagePreview.tsx:60-72`）在 RN 无键盘事件；用 Android 返回键 / iOS 下滑
 *      （`onRequestClose`）承担同一个「退出预览」意图。
 *   4. `position: fixed; inset: 0` → RN `<Modal transparent>`（等价于 portal 到根，且压在一切之上）。
 *      `env(safe-area-inset-*)` 本包没有 safe-area 依赖，改为可选 `topInset` / `rightInset` props。
 */
import { useEffect, useRef, useState } from 'react'
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Image,
  Modal as RNModal,
  Pressable,
  StyleSheet,
} from 'react-native'

import { IconCloseOutline16 } from '../icons/index.js'
import { useTokens } from '../theme/useTokens.js'

export interface ImagePreviewProps {
  readonly src: string
  /** 同时作为图片的无障碍名称与预览层名称（旧版 `<img alt>` + `aria-label`，`ImagePreview.tsx:46-47` / `:80`） */
  readonly alt: string
  readonly onClose: () => void
  readonly testID?: string
  /**
   * 对应 `env(safe-area-inset-top)`（`ImagePreview.module.css:51`）；由调用方传 `useScreenInsets().top`。
   * 不传的语义是「不知道」而不是「是 0」：此时只用固定 8px 偏移，并在 dev 构建里 `console.warn` 一次。
   */
  readonly topInset?: number
  /** 对应 `env(safe-area-inset-right)`（`ImagePreview.module.css:52`）；同样不传就不叠 */
  readonly rightInset?: number
}

/** `ImagePreview.module.css:14` `.overlay { padding: 12px }` */
const OVERLAY_PADDING = 12
/** `ImagePreview.module.css:16` `animation: ds-image-preview-fade-in 160ms ease-out` */
const FADE_MS = 160
/** `ImagePreview.module.css:51-52` `top/right: max(8px, env(safe-area-inset-*))` 的固定 8px 部分 */
const CLOSE_OFFSET = 8
/** `ImagePreview.tsx:90` 关闭钮用 `size="xl"` = 44（`IconButton.module.css:62-65` --ds-control-height-xl） */
const CLOSE_SIZE = 44
/** `ImagePreview.module.css:8` `.overlay { z-index: 1200 }` */
const OVERLAY_Z_INDEX = 1200

/**
 * 漏传 `topInset` 的提醒（dev 构建一次，生产静默）。
 *
 * `topInset` / `rightInset` 是**宿主能力**（`env(safe-area-inset-*)`），本包取不到，只能由调用方注入。
 * 缺省写成 `?? 0` 会让「调用方漏传」和「宿主 inset 真的是 0」无法区分：关闭钮只是被刘海压住一点，
 * 不会报错。所以缺省不叠 inset，dev 里点名一次。
 */
let missingInsetWarned = false
const warnMissingInset = (): void => {
  if (missingInsetWarned) {
    return
  }
  if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') {
    return
  }
  missingInsetWarned = true
  console.warn(
    '[@jingluo/ui-native] ImagePreview 未收到 topInset：请由调用方传 useScreenInsets().top（或宿主同源的顶部安全区）。' +
      '为避免静默退化为 0，当前只保留固定 8px 偏移。',
  )
}

export function ImagePreview(props: ImagePreviewProps) {
  const tokens = useTokens()
  // 0 = 完全透明，1 = 终态（`ImagePreview.module.css:57-65` 的 from/to opacity）
  const progress = useRef(new Animated.Value(0)).current
  const [reduceMotion, setReduceMotion] = useState(false)
  // 顶部 / 右侧安全区只有调用方知道真值：传 `useScreenInsets().top`（Web 上就是 `env(safe-area-inset-top)`，
  // Android 上等于状态栏高度）。这里**不按 `Platform.OS` 猜**：身份说明不了宿主给不给得出安全区，
  // 浏览器里的 Android 模拟端正是被这种猜法算成 0 的。缺省也**不叠 0**（那会把漏传伪装成真值）。
  const topInset = props.topInset
  const rightInset = props.rightInset
  useEffect(() => {
    if (topInset === undefined) {
      warnMissingInset()
    }
  }, [topInset])

  useEffect(() => {
    let cancelled = false
    // `@media (prefers-reduced-motion: reduce) { .overlay { animation: none } }`（`:67-71`）
    AccessibilityInfo.isReduceMotionEnabled()
      .then((reduced) => {
        if (!cancelled) setReduceMotion(reduced)
      })
      .catch(() => {
        if (!cancelled) setReduceMotion(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (reduceMotion) {
      progress.setValue(1)
      return
    }
    const animation = Animated.timing(progress, {
      toValue: 1,
      // `:16` 160ms（旧版字面量，非令牌）
      duration: FADE_MS,
      // `:16` `ease-out` = cubic-bezier(0, 0, 0.58, 1)
      easing: Easing.bezier(0, 0, 0.58, 1),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [progress, reduceMotion])

  // 旧版遮罩底色是 rgba(0, 0, 0, 0.88)（`:15`）：令牌里没有这一档，
  // 取调色板最深的 bluish-1000（rgb(15,17,21)，theme.css:50）再乘 0.88 的不透明度表达，不写字面 hex。
  const maskOpacity = progress.interpolate({ inputRange: [0, 1], outputRange: [0, 0.88] })

  return (
    <RNModal
      visible
      transparent
      statusBarTranslucent
      animationType="none"
      // 旧版 Esc（`ImagePreview.tsx:60-72`）→ RN 的返回键 / 下滑关闭
      onRequestClose={props.onClose}
      testID={props.testID}
    >
      {/* 对应旧版 `ImagePreview.module.css:4-17` `.overlay`：
          position fixed / inset 0 / z-index 1200 / display flex / align-items center /
          justify-content center / padding 12px / animation fade-in 160ms ease-out。
          旧版「点遮罩任意处关闭（点图也关）」（`ImagePreview.tsx:74-84`）→ 整层一个 Pressable。 */}
      <Pressable
        style={[styles.overlay, { zIndex: OVERLAY_Z_INDEX, padding: OVERLAY_PADDING }]}
        onPress={props.onClose}
        accessibilityRole="button"
        accessibilityLabel={props.alt}
      >
        {/* `:15` background-color: rgba(0, 0, 0, 0.88)（见上面 maskOpacity 的取色说明） */}
        <Animated.View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: tokens.palette.bluish1000, opacity: maskOpacity },
          ]}
        />
        {/* 对应旧版 `ImagePreview.module.css:22-32` `.image`：
            display block / max-width 100% / max-height 100% / width auto / height auto /
            object-fit contain（RN 用 resizeMode="contain" 表达，见文件头差异 1）。
            `user-select: none`（`:30`）/ `-webkit-user-drag: none`（`:31`）在 RN 无对应。 */}
        <Animated.View style={[styles.imageBox, { opacity: progress }]}>
          <Image
            source={{ uri: props.src }}
            resizeMode="contain"
            style={styles.image}
            accessibilityRole="image"
            accessibilityLabel={props.alt}
          />
        </Animated.View>
        {/* 对应旧版 `ImagePreview.module.css:49-55` `.close`：
            position absolute / top max(8px, safe-area-top) / right max(8px, safe-area-right) /
            color bluish-00 / background rgba(0,0,0,0.45)；
            44×44 命中区（`:48` 注释「由 IconButton 的 size="xl" 提供」）。
            旧版复用 IconButton 再把颜色换成白；RN 的 IconButton 按 tone 上色（tertiary/primary 都是深色字），
            给不出深色遮罩上的白，所以这里手写同一个圆钮（尺寸/圆角/命中区与 IconButton xl 一致）。 */}
        <Animated.View
          style={[
            styles.closeBox,
            {
              top: topInset === undefined ? CLOSE_OFFSET : Math.max(CLOSE_OFFSET, topInset),
              right: rightInset === undefined ? CLOSE_OFFSET : Math.max(CLOSE_OFFSET, rightInset),
              opacity: progress,
            },
          ]}
        >
          <Pressable
            onPress={props.onClose}
            accessibilityRole="button"
            accessibilityLabel="关闭"
            // 视觉 44 已是 iOS HIG 下界；上下不再补，只沿用水平 hitSlop
            hitSlop={{ top: 0, bottom: 0, left: tokens.control.hitSlop, right: tokens.control.hitSlop }}
            style={(state) => [
              styles.close,
              {
                width: CLOSE_SIZE,
                height: CLOSE_SIZE,
                // 44 / 2：旧版是圆钮
                borderRadius: CLOSE_SIZE / 2,
                // `:54` background-color: rgba(0, 0, 0, 0.45)：令牌无此档，
                // 取 tokens.color.overlay（rgba(0,0,0,0.36)，Modal 遮罩那枚）近似，见 gaps
                backgroundColor: tokens.color.overlay,
                // 按压反馈来自旧版复用的 IconButton：`IconButton.module.css:17-21` `transform: scale(0.92)`
                transform: [{ scale: state.pressed ? 0.92 : 1 }],
              },
            ]}
          >
            {/* `:53` color: var(--dsw-static-neutral-bluish-00) = tokens.color.labelPrimaryInverted（白） */}
            <IconCloseOutline16 color={tokens.color.labelPrimaryInverted} />
          </Pressable>
        </Animated.View>
      </Pressable>
    </RNModal>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `ImagePreview.module.css:9-11` `.overlay`：display flex / align-items center / justify-content center */
  overlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 图片盒子：撑满遮罩的内容盒（`padding: 12px` 之后），contain 由 Image 的 resizeMode 承担 */
  imageBox: {
    flex: 1,
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应旧版 `ImagePreview.module.css:22-32` `.image`：等比缩进内容盒，不裁切不拉伸 */
  image: {
    width: '100%',
    height: '100%',
  },
  /** 对应旧版 `ImagePreview.module.css:49-52` `.close`：position absolute（top/right 见内联） */
  closeBox: {
    position: 'absolute',
  },
  /** 圆钮本体（`:48` 的 44×44 命中区；颜色见内联） */
  close: {
    alignItems: 'center',
    justifyContent: 'center',
  },
})
