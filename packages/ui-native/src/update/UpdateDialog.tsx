/**
 * 应用更新弹窗（复刻旧版 `src/components/update/UpdateDialog.module.css` 196 行 +
 * `src/components/settings/AppUpdateField.module.css` 200 行的「检查更新」面板部分）。
 *
 * 旧版是**两个**弹层：`UpdateDialog`（策略通知层，三档 forced / soft / normal）与
 * `AppUpdateField` 里那个「检查更新」Modal（结果面板：有新版本 / 已最新 / 检查失败）。
 * 两者共用同一套高度链、同一套说明条与事实表排版（`AppUpdateField.module.css:1-62` 与
 * `UpdateDialog.module.css:1-56` 逐条相同），所以 RN 侧收成**一个**组件：
 * 三档状态由 `state` 决定标题与说明列表，其余排版逐属性照搬旧 CSS。
 *
 * 两条不能省的旧版教训（原注释就写在这里，改代码前先读）：
 *   1. **高度链**：弹窗面板必须有上限（`min(70vh, 视口 - 32px)`，矮屏再降一档），
 *      中间内容区必须是「自己能滚 + `min-height: 0`」的容器。少任何一条，
 *      十几条更新说明会把标题顶出屏幕、把底部按钮挤出去，而遮罩又锁住了页面滚动。
 *   2. **间距一律用 margin，不用 flex `gap`**（旧仓库 #173 门禁），本文照抄；
 *      RN 里这些 margin 直接落在各块的样式表里，见下面每一块的行号出处。
 *
 * 为什么这里自己搭弹层外壳而不用 `../components/Modal`：旧版靠 `className` /
 * `mainClassName` 把「面板上限 + 内容区滚动」注入通用 Modal；RN 的 `Modal` 组件不暴露
 * 面板样式入口，而 `components/Modal.tsx` 不在本工作包写域。所以这里按 `Modal.module.css`
 * 原样复刻外壳（遮罩 / 面板 / header / footer / 240ms drawer 动效），只把
 * `.dialog` 的 max-height 与 `.main` 的滚动容器加进面板。
 */
import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Modal as RNModal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text as RNText,
  useWindowDimensions,
  View,
} from 'react-native'
import type { DimensionValue } from 'react-native'

import { Button } from '../components/Button.js'
import { GlassSurface, useGlassModalBackdropEffect } from '../components/GlassSurface.js'
import { IconButton } from '../components/IconButton.js'
import { IconCloseOutline16 } from '../icons/index.js'
import { testId } from '../testIDs.js'
import { useTokens, useUiTheme } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
import { elevationStyle, shadowStyle } from '../theme/elevation.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/** 三档状态：有新版本 / 已最新 / 检查失败（旧版结果面板的三种收场，`AppUpdateField.tsx:687-703`） */
export type UpdateDialogState = 'available' | 'latest' | 'failed'

/** 一行事实（旧版 `<dl class="facts"><div><dt/><dd/></div></dl>` 的一行） */
export interface UpdateDialogFact {
  readonly label: string
  readonly value: string
}

/** 检查失败时的缓存兜底（旧版 `.cacheFallback`，`AppUpdateField.module.css:152-198`） */
export interface UpdateDialogCache {
  readonly title: string
  readonly note: string
  readonly rows: readonly string[]
  readonly manualLabel: string
  readonly onManual: () => void
}

/** 诊断区（旧版 `.diagnostics`，`AppUpdateField.module.css:81-142`） */
export interface UpdateDialogDiagnostics {
  readonly facts: readonly UpdateDialogFact[]
  readonly copyLabel: string
  readonly onCopy: () => void
}

export interface UpdateDialogProps {
  readonly visible: boolean
  /**
   * 三档状态。只影响标题口径与 testID 后缀 —— 显示什么内容由下面各项单独给
   * （旧版也是这么分的：标题与按钮在弹窗里，事实与说明由调用方算好传进来）。
   */
  readonly state: UpdateDialogState
  readonly title: string
  /** 关闭钮的无障碍名（旧版 14px 关闭图标没有可见文案） */
  readonly closeLabel?: string
  /** Hide the header icon when the footer already provides the close action. */
  readonly hideHeaderClose?: boolean
  /** 说明条（旧版 `.notice`，`UpdateDialog.module.css:68-78`）：强制档说原因、软性档说稍后提醒 */
  readonly notice?: string | null
  /** 强制档的错误色说明条（旧版 `.reason`，`UpdateDialog.module.css:80-90`） */
  readonly reason?: string | null
  /** 版本行（旧版 `.version` `:92-99`）：有新版本时是新版本号，其余两档是当前版本号 */
  readonly version: string
  /** 三行事实（旧版 `.facts` `:102-130`）：当前版本 / 包大小 / 发布时间 */
  readonly facts?: readonly UpdateDialogFact[]
  /** 「本次更新内容」小标题（旧版 `.changesTitle` `:132-138`） */
  readonly changesTitle?: string | null
  /** 更新说明列表（旧版 `.changes` `:140-151`） */
  readonly changes?: readonly string[]
  /** 结束感那一句（旧版 `.endNote`，`AppUpdateField.module.css:65-71`） */
  readonly endNote?: string | null
  /** 下载进度（旧版 `.progress` `:154-157` + `.progressText` `:159-164`） */
  readonly progress?: { readonly received: number; readonly total: number } | null
  /** 状态行（下载中 / 已就绪 / 失败原因，旧版 `.status` `:167-173`） */
  readonly statusMessage?: string | null
  /** 有缓存时的失败兜底整块（旧版 `.cacheFallback`） */
  readonly cache?: UpdateDialogCache | null
  /** 无缓存时只留一行「手动下载最新版」（旧版 `.cacheManual`，`AppUpdateField.tsx:682` 的 else 分支） */
  readonly manualEntry?: { readonly label: string; readonly onPress: () => void } | null
  /** 诊断事实 + 复制入口（旧版 `.diagnostics`） */
  readonly diagnostics?: UpdateDialogDiagnostics | null
  /** 主按钮文案（确认下载 / 安装更新 / 下载 APK）：旧版由调用方给，弹窗不自己写死 */
  readonly primaryLabel: string
  readonly primaryDisabled?: boolean
  readonly onPrimary: () => void
  /** 次按钮文案（稍后提醒 / 关闭 / 取消 / 重新检查） */
  readonly secondaryLabel?: string | null
  readonly onSecondary?: (() => void) | null
  /**
   * 能否关闭。旧版 `forced` 档「全部失效」：不渲染关闭钮、点遮罩无效、Esc 无效
   * （`UpdateDialog.tsx:167-169`），所以这条是显式开关而不是从 `state` 推。
   */
  readonly dismissible?: boolean
  readonly onRequestClose: () => void
  /** 主按钮忙碌（旧版 `busy`：底部换成「取消」由调用方决定，这里只做禁用 + 无障碍状态） */
  readonly busy?: boolean
  readonly testID?: string
}

/** 面板定宽：`Modal.module.css:46` `width: 380px` */
const PANEL_WIDTH = 380
/** 视口左右余量：`Modal.module.css:47` `max-width: calc(100vw - 32px)` */
const PANEL_VIEWPORT_GUTTER = 32
/** 关闭钮右移量：`Modal.module.css:116` `.close { margin-right: -10px }` */
const CLOSE_MARGIN_RIGHT = -10
/** 矮屏阈值：`UpdateDialog.module.css:29` `@media (max-height: 760px)`（含 360×740 这一档） */
const SHORT_VIEWPORT_HEIGHT = 760
/** 面板上限比例：`:19` `70vh`；矮屏 `:31` `62vh` */
const PANEL_MAX_RATIO = 0.7
const PANEL_MAX_RATIO_SHORT = 0.62
/** 视口高度扣减：`:19` `- 32px`；矮屏 `:31` `- 24px` */
const VIEWPORT_GUTTER = 32
const VIEWPORT_GUTTER_SHORT = 24
/** 进度条高度：旧版是浏览器原生 `<progress>`，CSS 没有给高度，RN 自绘取 6（见 gaps） */
const PROGRESS_BAR_HEIGHT = 6

/**
 * 包大小展示（旧版 `UpdateDialog.tsx:10` / `AppUpdateField.tsx:52` 同一个函数，1 位小数 MB）：
 * 弹窗与设置面板必须一致，别一处 5.2 MB 一处 5452595 B。
 */
export const updateSizeText = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`

/**
 * 发布时间展示（旧版 `UpdateDialog.tsx:18-27`）：ISO 串收成「YYYY-MM-DD HH:mm」（设备本地时区）。
 * 解析不了就**原样返回**，不猜、不补时区 —— 时间读错会让用户拿它判断「这次更新是不是我要的」。
 */
export const updatePublishedText = (value: string): string => {
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) {
    return value
  }
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(
    at.getMinutes()
  )}`
}

/**
 * 缓存快照时间（旧版 `AppUpdateField.tsx:81-90` 的 `snapshotText`）：带日期到秒。
 * 只给 `19:05:16` 会让用户以为是今天拉到的，而缓存可能来自好几天前。
 */
export const updateSnapshotText = (atMs: number): string => {
  const date = new Date(atMs)
  if (Number.isNaN(date.getTime())) {
    return '—'
  }
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 三档各自的 testID 后缀（`w8.update.dialog<State>`），让用例能分辨这次弹的是哪一档 */
const STATE_ELEMENT = {
  available: 'dialogAvailable',
  latest: 'dialogLatest',
  failed: 'dialogFailed',
} as const

export function UpdateDialog(props: UpdateDialogProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const dismissible = props.dismissible !== false
  const busy = props.busy === true

  /*
   * 面板上限：旧版 `.dialog`（`UpdateDialog.module.css:14-41`）
   *   max-height: min(70vh, calc(100vh - 32px))            ← 常态
   *   max-height: min(62vh, calc(100vh - 24px))            ← @media (max-height: 760px)
   * 旧版用 `--modal-viewport-height`（visualViewport，键盘弹起时变小）；RN 的
   * `useWindowDimensions().height` 在键盘弹出时是否变小取决于 `android:windowSoftInputMode`，
   * 这里取它作为等价输入（拿不到更细的值，见 gaps）。
   */
  const shortViewport = windowHeight <= SHORT_VIEWPORT_HEIGHT
  const panelMaxHeight = Math.min(
    (shortViewport ? PANEL_MAX_RATIO_SHORT : PANEL_MAX_RATIO) * windowHeight,
    windowHeight - (shortViewport ? VIEWPORT_GUTTER_SHORT : VIEWPORT_GUTTER)
  )

  // 进出场进度 0 = closed / 1 = open。时长与曲线同 `Modal.module.css:27-29`：
  // `--motion-duration-drawer`（240ms）+ `--motion-ease-drawer`（motion.css:26）。
  const progressValue = useRef(new Animated.Value(0)).current
  const [mounted, setMounted] = useState(props.visible)
  useGlassModalBackdropEffect(isLiquidGlass && mounted)
  const drawerMs = tokens.motion.drawerMs
  const drawerEase = tokens.motion.easeDrawerBezier
  useEffect(() => {
    const easing = Easing.bezier(drawerEase[0], drawerEase[1], drawerEase[2], drawerEase[3])
    if (props.visible) {
      if (!mounted) {
        setMounted(true)
        return
      }
      let cancelled = false
      const play = (duration: number): void => {
        Animated.timing(progressValue, { toValue: 1, duration, easing, useNativeDriver: true }).start()
      }
      // `@media (prefers-reduced-motion: reduce)`（`Modal.module.css:88-92` `animation: none`）
      AccessibilityInfo.isReduceMotionEnabled()
        .then((reduced) => {
          if (!cancelled) play(reduced ? 0 : drawerMs)
        })
        .catch(() => {
          if (!cancelled) play(drawerMs)
        })
      return () => {
        cancelled = true
        progressValue.stopAnimation()
      }
    }
    if (!mounted) return
    const animation = Animated.timing(progressValue, { toValue: 0, duration: drawerMs, easing, useNativeDriver: true })
    animation.start(({ finished }) => {
      if (finished) setMounted(false)
    })
    return () => animation.stop()
  }, [props.visible, mounted, progressValue, drawerMs, drawerEase])

  // 关闭态三值：`Modal.module.css:96-97` `opacity: 0; transform: translateY(8px) scale(0.97)`
  const panelMotion = {
    opacity: progressValue,
    transform: [
      { translateY: progressValue.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) },
      { scale: progressValue.interpolate({ inputRange: [0, 1], outputRange: [0.97, 1] }) },
    ],
  }

  // `forced` 档的返回键 / Esc / 遮罩全失效（`UpdateDialog.tsx:167-169`）：闸门在负号上，不在渲染上
  const requestClose = (): void => {
    if (dismissible) {
      props.onRequestClose()
    }
  }

  const dialogTestID = props.testID ?? testId('update', STATE_ELEMENT[props.state])

  return (
    <RNModal
      visible={mounted}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={requestClose}
      testID={dialogTestID}
    >
      {/* 对应旧版 `Modal.module.css:1-8` `.overlay`：铺满 + 居中 */}
      <View style={styles.overlay}>
        {/* `Modal.module.css:19-29` `.overlay::before`：`rgba(0,0,0,var(--overlay-opacity))`
            （浅 0.36 / 暗 0.6），opacity 1 → 关闭态 0。RN 无 backdrop-filter，`blur(2px)` 见 gaps。 */}
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundColor: tokens.color.overlay, opacity: progressValue }]}
        />
        <Pressable
          style={StyleSheet.absoluteFill}
          disabled={!dismissible}
          accessibilityRole="button"
          accessibilityLabel={props.closeLabel ?? '关闭'}
          onPress={requestClose}
          testID={testId('update', 'dialogBackdrop')}
        />
        <Animated.View
          style={[
            styles.panel,
            {
              width: PANEL_WIDTH,
              maxWidth: windowWidth - PANEL_VIEWPORT_GUTTER,
              maxHeight: panelMaxHeight,
              paddingVertical: tokens.space.wide,
              paddingHorizontal: tokens.space.xl,
              ...(isLiquidGlass
                ? {
                    overflow: 'hidden',
                    borderRadius: tokens.glass.radius.dialog,
                    backgroundColor: 'transparent',
                    ...elevationStyle({
                      color: isDark ? '#000000' : '#0f172a',
                      offsetHeight: 14,
                      radius: 34,
                      opacity: isDark ? 0.44 : 0.14,
                      elevation: 0,
                    }),
                  }
                : {
                    borderRadius: tokens.radius.card,
                    backgroundColor: tokens.color.bgElevated,
                    borderWidth: 1,
                    borderColor: tokens.color.borderInverted,
                    ...shadowStyle(tokens.shadow.popover),
                  }),
            },
            panelMotion,
          ]}
        >
          {isLiquidGlass ? (
            <GlassSurface
              variant="dialog"
              material="regular"
              surfaceScope="modal-window"
              radius={tokens.glass.radius.dialog}
              style={StyleSheet.absoluteFill}
              pointerEvents="none"
            />
          ) : null}
          {/* 对应旧版 `Modal.module.css:100-113` `.header` / `.title` */}
          <View style={[styles.header, { gap: tokens.space.sm, marginBottom: tokens.space.md }]}>
            <RNText style={[styles.title, { color: tokens.color.text }]} accessibilityRole="header">
              {props.title}
            </RNText>
            {dismissible && !props.hideHeaderClose ? (
              <View style={{ marginRight: CLOSE_MARGIN_RIGHT }}>
                <IconButton
                  size="xs"
                  tone="primary"
                  accessibilityLabel={props.closeLabel ?? '关闭'}
                  onPress={props.onRequestClose}
                >
                  <IconCloseOutline16 size={14} color={tokens.color.text} />
                </IconButton>
              </View>
            ) : null}
          </View>

          {/* 对应旧版 `.main`（`UpdateDialog.module.css:44-56`）：
              flex 1 1 auto / min-height 0 / overflow-y auto / padding-right 2px。
              `-webkit-overflow-scrolling: touch` 与 `touch-action: pan-y`、
              `overscroll-behavior-y: contain` 在 RN 里没有对应属性（见 gaps）。 */}
          <ScrollView
            style={styles.main}
            contentContainerStyle={styles.body}
            nestedScrollEnabled
            testID={testId('update', 'dialogBody')}
          >
            {/* `.notice`（`UpdateDialog.module.css:68-78`）：强制 / 软性说明条 */}
            {props.notice === null || props.notice === undefined ? null : (
              <RNText
                style={[
                  styles.notice,
                  { color: tokens.color.text, backgroundColor: tokens.color.interactiveHover },
                ]}
                testID={testId('update', 'dialogNotice')}
              >
                {props.notice}
              </RNText>
            )}

            {/* `.reason`（`:80-90`）：强制档的错误色竖线说明条 */}
            {props.reason === null || props.reason === undefined ? null : (
              <RNText
                style={[
                  styles.reason,
                  {
                    color: tokens.color.textSecondary,
                    backgroundColor: tokens.color.interactiveHover,
                    borderLeftColor: tokens.color.danger,
                  },
                ]}
                testID={testId('update', 'dialogReason')}
              >
                {props.reason}
              </RNText>
            )}

            {/* `.version`（`:92-99`）：h3 里只放版本号 */}
            <RNText style={[styles.version, { color: tokens.color.text }]}>{props.version}</RNText>

            {/* `.facts`（`:102-130`）：三行事实，标签列定宽靠 margin-right 对齐（不用 gap） */}
            {props.facts === undefined || props.facts.length === 0 ? null : (
              <View style={styles.facts}>
                {props.facts.map((fact, index) => (
                  <View key={`${fact.label}-${String(index)}`} style={index === 0 ? styles.factRow : styles.factRowGap}>
                    <RNText style={[styles.factLabel, { color: tokens.color.labelCaption }]}>{fact.label}</RNText>
                    <RNText style={[styles.factValue, { color: tokens.color.text }]}>{fact.value}</RNText>
                  </View>
                ))}
              </View>
            )}

            {/* `.changesTitle`（`:132-138`）+ `.changes`（`:140-151`） */}
            {props.changesTitle === null || props.changesTitle === undefined ? null : (
              <RNText style={[styles.changesTitle, { color: tokens.color.text }]}>{props.changesTitle}</RNText>
            )}
            {props.changes === undefined || props.changes.length === 0 ? null : (
              <View style={styles.changes} testID={testId('update', 'dialogChanges')}>
                {props.changes.map((change, index) => (
                  <View
                    key={`change-${String(index)}`}
                    style={index === 0 ? styles.changeRow : styles.changeRowGap}
                  >
                    {/* 旧版是 `<ul>` 的浏览器默认 disc 项目符号；RN 没有列表标记，用「•」字复现，
                        缩进仍由 `.changes` 的 padding-left: 18px 给 */}
                    <RNText style={[styles.changeBullet, { color: tokens.color.textSecondary }]}>•</RNText>
                    <RNText style={[styles.changeText, { color: tokens.color.textSecondary }]}>{change}</RNText>
                  </View>
                ))}
              </View>
            )}

            {/* `.progress`（`:154-157`）+ `.progressText`（`:159-164`）：数值文案由这里按
                旧版 `sizeText` 拼（调用方只给 received / total） */}
            {props.progress === undefined || props.progress === null ? null : (
              <View style={styles.progress}>
                <View style={[styles.progressTrack, { backgroundColor: tokens.color.interactiveHover }]}>
                  <View
                    style={[
                      styles.progressFill,
                      {
                        width: `${progressPercent(props.progress.received, props.progress.total)}%` as DimensionValue,
                        backgroundColor: isLiquidGlass ? tokens.color.text : tokens.color.accent,
                      },
                    ]}
                  />
                </View>
                <RNText
                  style={[styles.progressText, { color: tokens.color.textSecondary }]}
                  testID={testId('update', 'dialogProgress')}
                >
                  {`${updateSizeText(props.progress.received)} / ${updateSizeText(props.progress.total)}`}
                </RNText>
              </View>
            )}

            {/* `.status`（`:167-173`）：只在有话说时出现 */}
            {props.statusMessage === null || props.statusMessage === undefined ? null : (
              <RNText
                style={[styles.status, { color: tokens.color.textSecondary }]}
                testID={testId('update', 'dialogStatus')}
              >
                {props.statusMessage}
              </RNText>
            )}

            {/* `.endNote`（`AppUpdateField.module.css:65-71`）：滚到最后一条时能看到 */}
            {props.endNote === null || props.endNote === undefined ? null : (
              <RNText style={[styles.endNote, { color: tokens.color.labelCaption }]}>{props.endNote}</RNText>
            )}

            {/* `.cacheFallback`（`AppUpdateField.module.css:152-198`）：只在检查失败且读到
                上次成功清单时渲染 —— 更淡的底 + 左侧竖线，让人一眼看出「这不是刚查到的结论」。 */}
            {props.cache === undefined || props.cache === null ? null : (
              <View
                style={[
                  styles.cacheFallback,
                  { backgroundColor: tokens.color.interactiveHover, borderLeftColor: tokens.color.interactiveHover },
                ]}
                testID={testId('update', 'dialogCacheFallback')}
              >
                <RNText style={[styles.cacheTitle, { color: tokens.color.text }]}>{props.cache.title}</RNText>
                <RNText style={[styles.cacheNote, { color: tokens.color.textSecondary }]}>{props.cache.note}</RNText>
                <View style={styles.cacheList}>
                  {props.cache.rows.map((row, index) => (
                    <View key={`cache-${String(index)}`} style={index === 0 ? styles.cacheRow : styles.cacheRowGap}>
                      <RNText style={[styles.cacheBullet, { color: tokens.color.textSecondary }]}>•</RNText>
                      <RNText style={[styles.cacheText, { color: tokens.color.textSecondary }]}>{row}</RNText>
                    </View>
                  ))}
                </View>
                <View style={styles.cacheManual}>
                  <RNText
                    style={[styles.copyButtonText, { color: isLiquidGlass ? tokens.color.text : tokens.color.brandText }]}
                    accessibilityRole="button"
                    onPress={props.cache.onManual}
                  >
                    {props.cache.manualLabel}
                  </RNText>
                </View>
              </View>
            )}

            {/* 无缓存时的唯一出口（`AppUpdateField.tsx:682` 的 else 分支，`.cacheManual`） */}
            {props.manualEntry === undefined || props.manualEntry === null ? null : (
              <View style={styles.cacheManual}>
                <RNText
                  style={[styles.copyButtonText, { color: isLiquidGlass ? tokens.color.text : tokens.color.brandText }]}
                  accessibilityRole="button"
                  onPress={props.manualEntry.onPress}
                  testID={testId('update', 'dialogManualEntry')}
                >
                  {props.manualEntry.label}
                </RNText>
              </View>
            )}

            {/* `.diagnostics`（`AppUpdateField.module.css:81-142`）：淡色 + 细分隔线 + 可复制事实 */}
            {props.diagnostics === undefined || props.diagnostics === null ? null : (
              <View
                style={[styles.diagnostics, { borderTopColor: tokens.color.interactiveHover }]}
                testID={testId('update', 'dialogDiagnostics')}
              >
                <View style={styles.diagnosticsFacts}>
                  {props.diagnostics.facts.map((fact, index) => (
                    <View key={`diag-${String(index)}`} style={index === 0 ? styles.factRow : styles.factRowGap}>
                      <RNText
                        style={[styles.diagnosticsFactLabel, { color: tokens.color.labelCaption }]}
                        selectable
                      >
                        {fact.label}
                      </RNText>
                      <RNText
                        style={[styles.diagnosticsFactValue, { color: tokens.color.text }]}
                        selectable
                      >
                        {fact.value}
                      </RNText>
                    </View>
                  ))}
                </View>
                <RNText
                  style={[styles.copyButton, { color: isLiquidGlass ? tokens.color.text : tokens.color.brandText }]}
                  accessibilityRole="button"
                  onPress={props.diagnostics.onCopy}
                  testID={testId('update', 'dialogCopy')}
                >
                  {props.diagnostics.copyLabel}
                </RNText>
              </View>
            )}
          </ScrollView>

          {/* 对应旧版 `Modal.module.css:128-134` `.footer`：
              flex-shrink 0 / flex-end / gap 8px / margin-top 20px。
              旧版次按钮是 `Button variant="outlined"`（= 本组件库的 `secondary`）、主按钮是 `.primary`，
              两档都是 l 档 40px 高（`theme.css:10`）。 */}
          <View style={[styles.footer, { gap: tokens.space.sm, marginTop: tokens.space.roomy }]}>
            {props.secondaryLabel === null || props.secondaryLabel === undefined ? null : (
              <Button
                testID={testId('update', 'dialogSecondary')}
                label={props.secondaryLabel}
                variant="secondary"
                onPress={() => props.onSecondary?.()}
              />
            )}
            <Button
              testID={testId('update', 'dialogPrimary')}
              label={props.primaryLabel}
              variant="primary"
              disabled={props.primaryDisabled === true}
              busy={busy}
              onPress={props.onPrimary}
            />
          </View>
        </Animated.View>
      </View>
    </RNModal>
  )
}

/** 进度百分比：夹到 0–100，保留两位（`total` 非法时按 0 处理，不抛错） */
const progressPercent = (received: number, total: number): string => {
  if (!Number.isFinite(received) || !Number.isFinite(total) || total <= 0) {
    return '0'
  }
  const ratio = Math.max(0, Math.min(1, received / total))
  return (ratio * 100).toFixed(2)
}

const styles = StyleSheet.create({
  /** 对应旧版 `Modal.module.css:1-8` `.overlay` */
  overlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应旧版 `Modal.module.css:40-45` `.content`（布局部分，尺寸与配色在渲染处给） */
  panel: {
    flexDirection: 'column',
  },
  /** 对应旧版 `Modal.module.css:100-104` `.header` */
  header: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  /** 对应旧版 `Modal.module.css:109-113` `.title`：16/24/500 */
  title: {
    fontSize: metrics.type.body.fontSize,
    lineHeight: 24,
    fontWeight: '500',
    flexShrink: 1,
  },
  /**
   * 对应旧版 `.main`（`UpdateDialog.module.css:44-56`）：
   * flex 1 1 auto / min-height 0 / overflow-x hidden / overflow-y auto / padding-right 2px。
   * RN 的 `minHeight: 0` 在这里是**必备项**：少了它，子内容只会把盒子越撑越高，
   * 滚动根本不会触发（这正是旧版 `.main` 原来的那个 bug）。
   */
  main: {
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
    paddingRight: metrics.space.xxs,
  },
  /** 对应旧版 `.body`（`:58-61`）`display: flex; flex-direction: column` */
  body: {
    flexDirection: 'column',
  },
  /** 对应旧版 `.notice`（`:68-78`）：margin 0 0 12px / padding 10px 12px / radius 8 / 13-20 */
  notice: {
    marginBottom: metrics.space.md,
    paddingVertical: metrics.space.gap,
    paddingHorizontal: metrics.space.md,
    borderRadius: 8,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
  },
  /** 对应旧版 `.reason`（`:80-90`）：padding 8px 12px + 左侧 2px 竖线 */
  reason: {
    marginBottom: metrics.space.md,
    paddingVertical: metrics.space.sm,
    paddingHorizontal: metrics.space.md,
    borderRadius: 8,
    borderLeftWidth: 2,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
  },
  /** 对应旧版 `.version`（`:92-99`）：16/24/600 */
  version: {
    fontSize: metrics.type.body.fontSize,
    lineHeight: 24,
    fontWeight: '600',
  },
  /**
   * 对应旧版 `.facts`（`:102-108`）：margin 10px 0 0 / 12-18。
   * 12/18 在这个 `<dl>` 上，由子节点 `dt` / `dd` 各自承接（RN 的 View 不继承字号，
   * 字号写在这里既无效也会被类型挡回）。
   */
  facts: {
    marginTop: metrics.space.gap,
  },
  /** 对应旧版 `.facts > div`（`:110-113`）：display flex / min-width 0 */
  factRow: {
    flexDirection: 'row',
    minWidth: 0,
  },
  /** 对应旧版 `.facts > div + div`（`:115-117`）：margin-top 4px */
  factRowGap: {
    flexDirection: 'row',
    minWidth: 0,
    marginTop: metrics.space.xs,
  },
  /** 对应旧版 `.facts dt`（`:119-123`）：flex 0 0 auto / margin-right 8px */
  factLabel: {
    flexShrink: 0,
    flexGrow: 0,
    marginRight: metrics.space.sm,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /** 对应旧版 `.facts dd`（`:125-130`）：min-width 0 / 可断行 */
  factValue: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /** 对应旧版 `.changesTitle`（`:132-138`）：margin 16px 0 0 / 13-20-600 */
  changesTitle: {
    marginTop: metrics.space.lg,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
    fontWeight: '600',
  },
  /**
   * 对应旧版 `.changes`（`:140-147`）：margin 6px 0 0 / padding-left 18px / 13-20。
   * 13/20 由每一行的文字承接（见 `changeText` / `changeBullet`）。
   */
  changes: {
    marginTop: metrics.space.half,
    paddingLeft: metrics.space.snug,
  },
  /** `.changes li` 的一行：符号列 + 文字列 */
  changeRow: {
    flexDirection: 'row',
  },
  /** 对应旧版 `.changes li + li`（`:149-151`）：margin-top 4px */
  changeRowGap: {
    flexDirection: 'row',
    marginTop: metrics.space.xs,
  },
  /** `ul` 的 disc 标记在 RN 里的等价物（旧版没有单独样式，随正文字号走） */
  changeBullet: {
    width: 8,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
  },
  /** 列表文字：占满剩余宽度并允许换行（旧版 `overflow-wrap: anywhere`） */
  changeText: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
  },
  /** 对应旧版 `.progress`（`:154-157`）：width 100% / margin 16px 0 0 */
  progress: {
    marginTop: metrics.space.lg,
  },
  /** 进度条轨道：旧版是浏览器原生 `<progress>`，CSS 没有给高度与配色（见 gaps） */
  progressTrack: {
    width: '100%',
    height: PROGRESS_BAR_HEIGHT,
    borderRadius: PROGRESS_BAR_HEIGHT / 2,
    overflow: 'hidden',
  },
  progressFill: {
    height: PROGRESS_BAR_HEIGHT,
    borderRadius: PROGRESS_BAR_HEIGHT / 2,
  },
  /** 对应旧版 `.progressText`（`:159-164`）：margin 4px 0 0 / 12-18 */
  progressText: {
    marginTop: metrics.space.xs,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /** 对应旧版 `.status`（`:167-173`）：margin 10px 0 0 / 13-20 */
  status: {
    marginTop: metrics.space.gap,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
  },
  /** 对应旧版 `.endNote`（`AppUpdateField.module.css:65-71`）：margin 12px 0 0 / 12-18 / 居中 */
  endNote: {
    marginTop: metrics.space.md,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
    textAlign: 'center',
  },
  /** 对应旧版 `.cacheFallback`（`AppUpdateField.module.css:152-158`）：
      margin 12px 0 0 / padding 10px 12px / 左侧 2px 竖线 / radius 6 */
  cacheFallback: {
    marginTop: metrics.space.md,
    paddingVertical: metrics.space.gap,
    paddingHorizontal: metrics.space.md,
    borderLeftWidth: 2,
    borderRadius: 6,
  },
  /** 对应旧版 `.cacheTitle`（`:161-167`）：13-20-600 */
  cacheTitle: {
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
    fontWeight: '600',
  },
  /** 对应旧版 `.cacheNote`（`:169-176`）：margin 4px 0 0 / 12-18 */
  cacheNote: {
    marginTop: metrics.space.xs,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /**
   * 对应旧版 `.cacheList`（`:178-184`）：margin 8px 0 0 / padding-left 18px / 12-18。
   * 12/18 落在行文字上；`.cacheList li + li` 的 2px（`:186-188`）是下面 `cacheRowGap`。
   */
  cacheList: {
    marginTop: metrics.space.sm,
    paddingLeft: metrics.space.snug,
  },
  /** `.cacheList` 的一行：符号列 + 文字列 */
  cacheRow: {
    flexDirection: 'row',
  },
  /** 对应旧版 `.cacheList li + li`（`:186-188`）：margin-top 2px */
  cacheRowGap: {
    flexDirection: 'row',
    marginTop: metrics.space.xxs,
  },
  /** 缓存行的 disc 标记（随 12/18 字号走） */
  cacheBullet: {
    width: 8,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /** 缓存行的文字：12/18（`AppUpdateField.module.css:181-183` 的 `.cacheList` 字号档） */
  cacheText: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /** 对应旧版 `.cacheManual`（`:191-195`）：margin 8px 0 0 / 12-18 */
  cacheManual: {
    marginTop: metrics.space.sm,
  },
  /** 对应旧版 `.cacheManual a`（`:197-200`）+ `.copyButton`（`:126-138`）的可点文字形态 */
  copyButtonText: {
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
    textDecorationLine: 'underline',
  },
  /** 对应旧版 `.diagnostics`（`:81-87`）：margin 16px 0 0 / padding-top 12px / 1px 上分隔线 / 竖向 */
  diagnostics: {
    marginTop: metrics.space.lg,
    paddingTop: metrics.space.md,
    borderTopWidth: 1,
    flexDirection: 'column',
  },
  /**
   * 对应旧版 `.facts`（`:94-100`，与 UpdateDialog 那份同值）：12-18。
   * 字号落在下面的 `dt` / `dd` 上（View 不继承字号）。
   */
  diagnosticsFacts: {
    flexDirection: 'column',
  },
  /** 对应旧版 `.facts dt`（`:111-116`） */
  diagnosticsFactLabel: {
    flexShrink: 0,
    flexGrow: 0,
    marginRight: metrics.space.sm,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /** 对应旧版 `.facts dd`（`:118-124`）：可断行，长地址 / 版本号不撑出横向滚动 */
  diagnosticsFactValue: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /** 对应旧版 `.copyButton`（`:126-138`）：align-self start / padding 6px 2px / 12-18 */
  copyButton: {
    alignSelf: 'flex-start',
    marginTop: metrics.space.gap,
    paddingVertical: metrics.space.half,
    paddingHorizontal: metrics.space.xxs,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  /** 对应旧版 `Modal.module.css:128-130` `.footer` */
  footer: {
    flexShrink: 0,
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
})
