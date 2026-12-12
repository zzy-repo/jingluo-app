import { useUiTheme } from '../theme/useTokens.js'
import { ClassicModal } from './ModalClassic.js'
/**
 * 通用弹层（确认 / 说明）。
 *
 * 旧 Web 版真源：`src/components/base/Modal.tsx` + `Modal.module.css`（144 行）。
 * 本轮按「逐属性搬运」重写：下面每个样式块都注明「对应旧版 <文件>:<行号> <选择器>」，
 * 颜色一律取 `tokens.color.*`（alias 语义色）/ `tokens.palette.*`，尺寸取 `tokens.space/radius/type/motion`。
 *
 * 为什么必须显式要求 `onRequestClose`：Android 的系统返回键落在 Modal 上时，RN 只会调它；
 * 不传的话返回键变成"什么都不发生"的死键 —— 用户以为卡死了。iOS 的滑动关闭同理走这里。
 * 所以它在这个组件里是**必填**，而不是可选。
 *
 * 遮罩点击也走 onRequestClose（等价于"取消"）；危险确认（删除/恢复）不允许点遮罩关闭，
 * 由调用方传 `dismissible={false}` 显式声明 —— 默认开门是为了不误伤普通弹层，危险的自己关掉。
 *
 * 动效（旧版 `Modal.module.css:27-29 / :59-63 / :74-98`）：遮罩与面板统一
 * `--motion-duration-drawer`（240ms）`--motion-ease-drawer`；面板关闭态
 * `opacity: 0; transform: translateY(8px) scale(0.97)`，打开态回到恒等。RN 侧用一条
 * `Animated.Value`（0 = closed，1 = open）同时驱动遮罩 opacity 与面板 opacity/transform，
 * 因此「背景先到位、面板还在飘」这个旧版注释里要避免的问题天然不存在。
 */
import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Modal as RNModal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native'

import { IconCloseOutline16 } from '../icons/index.js'
import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { Button, type ButtonSize } from './Button.js'
import { GlassSurface, useGlassControlSheen, useGlassModalBackdropEffect } from './GlassSurface.js'

import { pickTokens } from '../theme/tokens.js'
import { elevationStyle } from '../theme/elevation.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export interface ModalProps {
  readonly visible: boolean
  readonly title: string
  /**
   * 自定义标题节点：传了就用它**替代** `title` 字符串的渲染，`title` 仍然必填（留作无障碍回退、
   * 以及「默认是否显示关闭钮」的判断依据），既有调用点一行都不用改。
   *
   * 为什么需要它：公告弹窗要把「重要公告」的红色感叹号摆回**标题行行首**（旧版 Android 基准
   * `old-02.png` 实测：图标盒 16×16 落在 x 40..56 / y 182..198，标题墨迹从 x 61.7 起 = 56 + 6 间距），
   * 而 `title: string` 只能出纯文字。调用方自己拼 `[图标][Text]` 的 row 传进来即可。
   */
  readonly titleNode?: ReactNode
  readonly children?: ReactNode
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  /**
   * 确认按钮的高度档。默认 `'l'`（40，`Button.tsx` 的既有默认档，不改默认值：
   * 其他调用方的按钮高度必须原样不动）。公告弹窗按旧版基准实测 36（`--ds-control-height-m`）传 `'m'`。
   */
  readonly confirmButtonSize?: ButtonSize
  /**
   * 是否显示左下角的「取消」按钮。默认 `true`（与既有行为一致：`dismissible` 就有取消钮）。
   * 传 `false` 只关掉这颗按钮的**渲染**，`dismissible`（遮罩点击 / 系统返回键）语义不受影响。
   * 公告弹窗用它把 footer 收成只有右下角一颗蓝色胶囊（旧版 `old-02.png` 实测 footer 里只有一颗按钮）。
   */
  readonly showCancelButton?: boolean
  readonly onConfirm?: () => void
  /** 关闭意图：系统返回键 / 遮罩点击 / 取消按钮 / header 右上角关闭钮全走这里（都是"关闭"，不额外造回调） */
  readonly onRequestClose: () => void
  readonly dismissible?: boolean
  /**
   * header 右上角是否显示关闭按钮。**可选**，不传时按「有标题就显示」处理
   * （旧版 `closable` 默认 false，但 header 布局恒为「标题 + 右侧关闭钮」两端对齐：
   * `Modal.module.css:100-107` `.header`）。
   * 传 `false` 可关掉（例如纯说明、只能点按钮的小弹层）。
   */
  readonly showCloseButton?: boolean
  readonly closeTestID?: string
  readonly busy?: boolean
  readonly testID?: string
}

/** 面板定宽：`Modal.module.css:46` `width: 380px` */
const PANEL_WIDTH = 380
/** 视口左右余量：`Modal.module.css:47` `max-width: calc(100vw - 32px)` */
const PANEL_VIEWPORT_GUTTER = 32

export function Modal(props: ModalProps) {
  const uiTheme = useUiTheme()
  return uiTheme === 'liquid-glass' ? <LiquidGlassModal {...props} /> : <ClassicModal {...props} />
}

function LiquidGlassModal(props: ModalProps) {
  const tokens = useTokens()
  const closeSheen = useGlassControlSheen(tokens.scheme === 'dark', 'clear')
  const { width: windowWidth } = useWindowDimensions()
  const dismissible = props.dismissible !== false
  // 旧版 header 的右侧恒有一个关闭钮（`Modal.module.css:100-107` `.header` = 标题 + 关闭钮两端对齐，
  // `:115-121` `.close` = 14px 图标、`margin-right: -10px` 让图标右缘贴住面板内边距）。
  // 这里保持**可选**：`title` 是必填项、既有调用点都传了标题，所以默认「有标题就显示」，
  // 调用方可用 `showCloseButton={false}` 关掉，不必改任何既有调用点。
  const showClose = props.showCloseButton ?? props.title.trim() !== ''

  // 进场 / 退场进度：0 = closed，1 = open。
  const progress = useRef(new Animated.Value(0)).current
  const [mounted, setMounted] = useState(props.visible)
  useGlassModalBackdropEffect(mounted)
  const drawerMs = tokens.motion.drawerMs
  const dialogExitMs = tokens.motion.dialogExitMs
  const drawerEase = tokens.motion.easeDrawerBezier
  const [reducedMotion, setReducedMotion] = useState(false)
  useEffect(() => {
    let active = true
    let receivedChange = false
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      receivedChange = true
      setReducedMotion(enabled)
    })
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (active && !receivedChange) {
        setReducedMotion(enabled)
      }
    }).catch(() => undefined)
    return () => {
      active = false
      subscription.remove()
    }
  }, [])

  useEffect(() => {
    const easing = Easing.bezier(drawerEase[0], drawerEase[1], drawerEase[2], drawerEase[3])
    if (props.visible) {
      if (!mounted) {
        setMounted(true)
        return
      }
      const animation = Animated.timing(progress, {
        toValue: 1, duration: reducedMotion ? 0 : drawerMs, easing, useNativeDriver: true, isInteraction: false,
      })
      animation.start()
      return () => animation.stop()
    }
    if (!mounted) {
      return
    }
    const animation = Animated.timing(progress, {
      toValue: 0, duration: reducedMotion ? 0 : dialogExitMs, easing, useNativeDriver: true, isInteraction: false,
    })
    animation.start(({ finished }) => {
      if (finished) {
        setMounted(false)
      }
    })
    return () => animation.stop()
  }, [props.visible, mounted, progress, drawerMs, dialogExitMs, drawerEase, reducedMotion])

  // 入场 0.92 → 1 / 退场 → 0.97（RNModal 处于独立系统窗口，Android 下走 Tier 1 高质感磨砂实底）
  const enterScaleFrom = props.visible ? tokens.motion.dialogEnterScale : tokens.motion.dialogExitScale
  const panelMotion = {
    opacity: progress,
    transform: [
      { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) },
      { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [enterScaleFrom, 1] }) },
    ],
  }

  return (
    <RNModal
      visible={mounted}
      transparent
      // 旧版的进出场是自己算的（240ms drawer 曲线 + 8px 下移 / 0.97 缩放），
      // RN 自带的 'fade' 既改不了时长也改不了曲线，还会双份动画 —— 关掉，全交给上面的 progress。
      animationType="none"
      statusBarTranslucent
      onRequestClose={props.onRequestClose}
      testID={props.testID ?? TEST_IDS.common.modal}
    >
      {/* 对应旧版 `Modal.module.css:1-13` `.overlay`：
          position fixed / inset 0 / z-index 1000 / display flex / align-items center /
          justify-content center。 */}
      <View
        style={[styles.overlay, { zIndex: OVERLAY_Z_INDEX }]}
        // `Modal.module.css:31-38` `.overlay[data-motion-state='closed'] { pointer-events: none }`：
        // 退出动画期间不再拦点击。
        pointerEvents={props.visible ? 'auto' : 'none'}
      >
        {/* 对应旧版 `Modal.module.css:19-29` `.overlay::before`：
            background-color: rgba(0, 0, 0, var(--overlay-opacity))（浅 0.36 `:2` / 暗 0.6 `:11-12`）,
            opacity 1 → 关闭态 0（`:35-37`），transition opacity 240ms --motion-ease-drawer（`:28`）。
            RN 无 backdrop-filter，`blur(2px)`（`:25`）用不了 —— 见 gaps。 */}
        <Animated.View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: tokens.scheme === 'dark' ? 'rgba(6, 10, 18, 0.42)' : 'rgba(15, 23, 42, 0.18)', opacity: progress },
          ]}
        />
        {/* 旧版是靠 `onMouseDown` 判 `event.target === event.currentTarget`（`Modal.tsx:121`）实现
            「点遮罩关闭、点卡片不关闭」。RN 用一张铺满的 Pressable 垫在最底层 + 面板盖在上面，
            效果等价（面板后渲染，永远在上层）。

            Issue #116：这个全屏 Pressable 在 DOM 里是一个 bounds = 整屏的 `button[aria-label=cancel]`。
            此前它只在**绘制顺序**上位于面板之下（靠 JSX 里后渲染），z-index 却是两边都是 0 ——
            一旦顺序被调整或某侧出现层叠上下文，命中测试就会和视觉分层脱节（真实触点被下面那层
            吃掉、`elementFromPoint` 却报正文元素）。现在把两侧层级显式写死：遮罩 0、面板 1
            （旧 Web 版同样靠 `.content { z-index: 1 }`，见 `Modal.module.css:42-43`）。 */}
        <Pressable
          testID={dismissible && props.showCancelButton !== false ? TEST_IDS.common.modalBackdrop : TEST_IDS.common.modalCancel}
          style={[StyleSheet.absoluteFill, { zIndex: BACKDROP_Z_INDEX, outlineWidth: 0, outlineStyle: 'none' as 'solid' }]}
          disabled={!dismissible}
          focusable={false}
          accessible={false}
          onPress={props.onRequestClose}
        />
        {/* 对应旧版 `Modal.module.css:40-63` `.content`：
            position relative / z-index 1 / display flex / flex-direction column /
            box-sizing border-box / width 380px / max-width calc(100vw - 32px) /
            padding 22px 24px / border-radius 24px / font-size 14px / line-height 22px /
            color label-primary / background bg-layer-2 /
            box-shadow(4 层) + transition(transform, opacity) 240ms drawer。 */}
        <Animated.View
          style={[
            {
              width: PANEL_WIDTH,
              maxWidth: windowWidth - PANEL_VIEWPORT_GUTTER,
              zIndex: PANEL_Z_INDEX,
              borderRadius: tokens.glass.radius.dialog,
              overflow: 'hidden',
              backgroundColor: 'transparent',
              ...elevationStyle({
                color: tokens.scheme === 'dark' ? '#000000' : '#0f172a',
                offsetHeight: 14,
                radius: 34,
                opacity: tokens.scheme === 'dark' ? 0.44 : 0.14,
                elevation: 0,
              }),
            },
            panelMotion,
          ]}
        >
          <GlassSurface
            variant="dialog"
            material="regular"
            surfaceScope="modal-window"
            radius={tokens.glass.radius.dialog}
            fallbackBackgroundColor={tokens.scheme === 'dark' ? 'rgba(30, 30, 30, 0.92)' : 'rgba(248, 248, 248, 0.92)'}
            borderColor={tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.10)' : 'rgba(255, 255, 255, 0.88)'}
            style={[
              styles.panel,
              {
                paddingVertical: tokens.space.wide,
                paddingHorizontal: tokens.space.xl,
              },
            ]}
          >
          {/* 对应旧版 `Modal.module.css:100-107` `.header`：
              flex-shrink 0 / display flex / align-items center / justify-content space-between /
              gap 8px / margin-bottom var(--modal-header-gap, 12px)。 */}
          <View
            style={[
              styles.header,
              { gap: tokens.space.sm, marginBottom: tokens.space.md },
            ]}
          >
            {/* 对应旧版 `Modal.module.css:109-113` `.title`：
                font-size 16px / line-height 24px / font-weight 500。
                用 RN 的 Text 而不是 AppText：AppText 最接近的 `title` 档是 17px
                （tokens.type.title），差 1px；这里必须逐值对齐旧版，故显式写。 */}
            {props.titleNode !== undefined ? (
              props.titleNode
            ) : (
              <Text style={[styles.title, { color: tokens.color.text }]} accessibilityRole="header">
                {props.title}
              </Text>
            )}
            {showClose ? (
              // 对应旧版 `Modal.module.css:115-121` `.close { margin-right: -10px }` +
              // `svg { width: 14px; height: 14px }`；按钮本体是 IconButton `size="xs"`（28px 圆）、
              // `tone="primary"`（`IconButton.module.css:71-73` label-primary）。
              // 图标用 icons 集的 IconCloseOutline16（旧版 `icons.tsx:37`），size 压到 14。
              <Pressable
                disabled={!dismissible}
                accessibilityRole="button"
                accessibilityLabel="关闭"
                hitSlop={8}
                onPress={props.onRequestClose}
                {...(props.closeTestID === undefined ? {} : { testID: props.closeTestID })}
                style={({ pressed }) => ({
                  width: 32,
                  height: 32,
                  borderRadius: 16,
                  overflow: 'hidden',
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderWidth: tokens.scheme === 'dark' ? 1 : StyleSheet.hairlineWidth,
                  borderColor: tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.04)',
                  backgroundColor: pressed
                    ? (tokens.scheme === 'dark' ? 'rgba(54, 54, 56, 0.96)' : 'rgba(238, 238, 240, 0.96)')
                    : (tokens.scheme === 'dark' ? 'rgba(38, 38, 38, 0.94)' : 'rgba(255, 255, 255, 0.96)'),
                  transform: [{ scale: pressed ? 0.95 : 1 }],
                })}
              >
                {closeSheen}
                <IconCloseOutline16 size={14} color={tokens.color.text} />
              </Pressable>
            ) : null}
          </View>
          {/* 对应旧版 `Modal.module.css:124-126` `.main { color: var(--dsw-alias-label-secondary) }`：
              旧版靠 CSS 继承把正文染成次级色；RN 的 View 不继承文字色，所以这里不套壳，
              子节点各自用 AppText 的 tone 上色（现有调用点也都显式给了 tone）。见 gaps。 */}
          {props.children}
          {/* 对应旧版 `Modal.module.css:128-134` `.footer`：
              flex-shrink 0 / display flex / justify-content flex-end / gap 8px / margin-top 20px。 */}
          {(dismissible && props.showCancelButton !== false) || props.onConfirm !== undefined ? (
            <View
              style={[
                styles.footer,
                { gap: tokens.space.sm, marginTop: tokens.space.roomy },
              ]}
            >
              {dismissible && props.showCancelButton !== false ? (
                <Button
                  testID={TEST_IDS.common.modalCancel}
                  label={props.cancelLabel ?? 'cancel'}
                  variant="secondary"
                  onPress={props.onRequestClose}
                />
              ) : null}
              {props.onConfirm !== undefined ? (
                <Button
                  testID={TEST_IDS.common.modalConfirm}
                  label={props.confirmLabel ?? 'confirm'}
                  size={props.confirmButtonSize ?? 'l'}
                  busy={props.busy === true}
                  onPress={props.onConfirm}
                />
              ) : null}
            </View>
          ) : null}
          </GlassSurface>
        </Animated.View>
      </View>
    </RNModal>
  )
}

/** `Modal.module.css:5` `z-index: 1000` */
const OVERLAY_Z_INDEX = 1000

/**
 * 弹层内部的层叠顺序（Issue #116）：**遮罩点击区 0 / 面板 1**。
 *
 * 旧 Web 版这两层的关系写在 CSS 里（`.overlay::before` 是伪元素、`.content` 是 `z-index: 1`），
 * 天然不会错；RN 侧之前只有「面板在 JSX 里后渲染」这一条隐含约定 —— 看着对、命中也对，但
 * 只要有人调整子节点顺序、或给某一侧加上 `opacity/transform` 之外的层叠上下文，真实触点就会
 * 落到下面那层全屏 `Pressable` 上（= 「点知道了没反应」）。把两个层级显式写死后，命中顺序不再
 * 依赖 DOM 顺序，`document.elementFromPoint()` 的落点与视觉最上层元素保持一致。
 */
const BACKDROP_Z_INDEX = 0
const PANEL_Z_INDEX = 1

const styles = StyleSheet.create({
  // `Modal.module.css:1-8` `.overlay`：display flex / align-items center / justify-content center
  overlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // `Modal.module.css:40-45` `.content`：position relative / display flex / flex-direction column
  panel: {
    flexDirection: 'column',
  },
  // `Modal.module.css:100-104` `.header`：flex-shrink 0 / display flex / align-items center /
  // justify-content space-between（gap 与 margin-bottom 是方案值，见上面的内联注释）
  header: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  // `Modal.module.css:109-113` `.title`：font-size 16px / line-height 24px / font-weight 500
  title: {
    fontSize: metrics.type.body.fontSize,
    lineHeight: 24,
    fontWeight: '500',
    // 标题长了要让位给关闭钮（旧版靠 flex 收缩，RN 需要显式 flexShrink）
    flexShrink: 1,
  },
  // `Modal.module.css:128-130` `.footer`：flex-shrink 0 / display flex / justify-content flex-end
  footer: {
    flexShrink: 0,
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
})
