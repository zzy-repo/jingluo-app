// WhaleFall UI V1: historical CSS coordinates in comments are provenance, not the new visual contract.
/**
 * 设置页内容层 —— 旧版 Android App「设置」那套 6 个子页 + 主页的全部呈现，只做渲染。
 *
 * 结构（旧版无障碍树实测，1080×2280、密度 3.0、dp = px / 3）：
 *   · 外壳由 `@jingluo/ui-native` 的 `SettingsDialogShell` 承担（顶 88 / 高 648 / 只圆上两角 24 /
 *     标题 17·24·600 居中 / 关闭钮 30×30 @ right12 top14 / 返回 61×32 @ left12 +54 / 内容从 +94 起）；
 *   · 卡片的左右外边距 16、卡内再缩 16（文字从 32 起）、圆角 13、一级行 56 高；
 *   · 组标题 12/16/500、字距 0.24、色 `tokens.color.groupTitle`、`margin: 0 0 7px 4px`、组间距 20（窄屏）。
 *
 * 主页 = 5 组（账户 / 应用 / 数据 / 公告 / 关于）+ 7 个一级行，行高 56：
 *   账户与消费 ›｜外观（当前值）›｜通用 · 语音｜聊天记录与备份｜公告栏（● 未读数）｜开发团队社媒（值 + 卡内第二行灰字）。
 * 子页 = 外壳 + 各自的内容块，路由见 `apps/mobile/app/(main)/settings/*.tsx`。
 *
 * 数据与事件一律来自 `SettingsPanelsView` 与调用方回调（`settings.tsx` 装配）：
 * 本文件不读端口、不做业务判定，缺数据就如实画空 —— 要补数据得去内核补，不在这里编。
 */
import { useRouter } from 'expo-router'
import type { Capability } from '@jingluo/contracts/capability'
import type { ContextEnhancementMode } from '@jingluo/contracts/contextMode'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text as RNText, TextInput, View } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, { runOnJS, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated'
import type { ComponentRef } from 'react'

import type { TextTone, Tokens } from '@jingluo/ui-native'
import {
  ANNOUNCEMENT_LABELS_EN,
  ANNOUNCEMENT_LABELS_ZH,
  AnnouncementList,
  AppText,
  SectionCard,
  Button,
  type AnnouncementView,
  IconAnnounceOutline16,
  IconChevronRightOutline14,
  IconCopyOutline16,
  IconDarkOutline16,
  IconDataOutline16,
  IconFollowsystemOutline16,
  IconLightOutline16,
  IconMicOutline16,
  IconRefreshOutline16,
  IconHelpOutline16,
  IconSettingsOutline16,
  IconSocialOutline16,
  IconUserOutline16,
  IconWalletOutline16,
  Select,
  itemTestId,
  GlassSurface,
  elevationStyle,
  isDomHost,
  testId,
  pickTokens,
  liquidGlassInsetRimShadow,
  liquidGlassRimStyle,
  useGlassControlSheen,
  useGlassModalBackdropEffect,
  useTokens,
  useUiTheme,
  type UiTheme,
} from '@jingluo/ui-native'
import { SETTINGS_CONTENT_PADDING_H, SettingsDialogShell } from '@jingluo/ui-native/settings'

// 公告栏数据来自壳容器（`features.announcements`）。设置屏仍只渲染：`container === null` 时画空。
import { useShellRuntime } from '../../shell/providers.js'
import { showAlert } from '../../shell/appAlert.js'
import type { RootContainer } from '../../shell/composeRoot.js'
import { useSettings } from '../../../../../src/services/settings.js'

import { isAndroidUpdate, isNativeRuntime } from './hostCapabilityAdapter.js'
import { useAccountEntry } from './useAccountEntry.js'
import { AccountAuthCard, type AccountAuthSubmitPayload } from '../accounts/AccountAuthCard.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../accounts/accountsRuntime.js'
import { AccountInviteSection } from '../wallet/InviteAffSection.js'
import { useDataManagement } from './useDataManagement.js'
import { IMPORT_MODE_LABEL, type ImportMode } from './dataManagementRuntime.js'
import type {
  EnterKeyMode,
  Locale,
  ReadingFontSize,
  ReadingFontWeight,
  ReadingLineHeight,
  ThinkingDisplay,
  TtsVoice,
} from './usePreferenceSettings.js'
import { usePreferenceSettings } from './usePreferenceSettings.js'
import { FeedbackSheet } from './FeedbackSheet.js'
import { IconModelPricingOutline16, SettingsModelPricingPage } from './ModelPricingPage.js'
export { SettingsModelPricingPage }
import { useShareImport } from './useShareImport.js'
import { ShareBrowserDialog } from './ShareBrowserDialog.js'
import { DataBackupFields, readDataBackupSurface } from './DataBackupFields.js'
import type { SettingsPage } from './settingsNavContext.js'
import { useSettingsNav, type SettingsExternalRoute } from './settingsNavContext.js'
import { useRouteAction } from './useRouteAction.js'
import type { SettingsPanelsView, ThemePreference } from './settingsPanelsViewModel.js'
/**
 * 应用更新（旧版 `AppUpdateField` + `UpdateDialog` 的复刻）—— 走包入口 `@jingluo/ui-native/update`，
 * 该子路径已写进 `packages/ui-native/package.json` 的 `exports` 表。
 */
import {
  AppUpdateField,
  UPDATE_CACHE_PREVIEW_ROWS,
  updatePublishedText,
  updateSizeText,
  updateSnapshotText,
  type UpdateDialogProps,
  type UpdateDialogState,
} from '@jingluo/ui-native/update'
import { monoFontFamily } from '@jingluo/ui-native'

import { DOUYIN_ACCOUNT_ID } from '../../../../../src/services/settings/douyinAccount.js'
import {
  applyChatBackground,
  removeChatBackground,
} from '../../../../../src/services/chat/background.js'
import { useDefaultChatBackground } from '../chat/useChatBackdrop.js'
import { pickBackgroundImage } from './chatBackgroundAdapter.js'

/**
 * 静态度量（间距 / 圆角 / 字号阶梯与配色无关，深浅两套同值）：模块级 `StyleSheet` 只能读静态值。
 * 这里原先有一个 `pickMetrics()` 假件，把 `space: { xs: 8 }` / `radius: { pill: 999 }` 手抄了一遍
 * —— 那是间距阶梯的第二份真源（`space.xs` 在阶梯里是 4）。现在统一回到 `pickTokens('light')`：
 * 下拉胶囊的间距按 `space.sm`（= 8，与旧字面值同值、观感不变），圆角按阶梯里的 `radius.pill`。
 */
const metrics = pickTokens('light')

/* ── 度量常量（旧版无障碍树 + `Settings.module.css` 双证据，改前先回去对）──────────────── */

/**
 * 组间距：基准 `.group { margin-bottom: 22px }` 是桌面值；窄屏（390/360 实测基准都是 20）被
 * `@media` 里的 `.group { margin-bottom: 20px }` 覆盖。本 App 只跑窄屏，取 20；最后一组 4（`:last-child` 未被覆盖）。
 */
const GROUP_GAP = 20
const GROUP_GAP_LAST = 4
/** 组标题：`margin: 0 0 7px 4px` */
const GROUP_TITLE_INSET = 4
const GROUP_TITLE_GAP = 7
/** 基准 `.groupTitle { font-size: 12px; line-height: 16px; letter-spacing: 0.02em }` */
const GROUP_TITLE_FONT_SIZE = 12
const GROUP_TITLE_LINE_HEIGHT = 16
/** 卡片：圆角 13 / 横向内边距 16（基准 `.card { padding: 0 16px; border-radius: 13px }`；外层 16 + 卡内 16 → 行起于 x=32） */
const CARD_RADIUS = 13
const CARD_PADDING_H = 16
/** 一级行 56 高（基准 `.card .cell { min-height: 56px }`）；图标位 20 + 12 间距（分隔线内缩 32） */
const ROW_MIN_HEIGHT = 56
const ICON_SIZE = 20
const ICON_GAP = 12
const ROW_DIVIDER_INSET = ICON_SIZE + ICON_GAP
/** chevron 14 + 左间距 6 */
const CHEVRON_SIZE = 14
const CHEVRON_GAP = 6
/** 主题三选卡：高 82、圆角 12、间距 12（两大一小：142 + 12 + 142 = 296） */
/* ── 平台判断 / 版本号（各一份，别处不许再写第二套）────────────────────────── */

/*
 * 是否原生端 / 有无内置更新：宿主能力判断见 `hostCapabilityAdapter.ts`（问宿主能力，不问 Platform.OS；
 * 浏览器里 Platform.OS 被伪装成 android 时仍走 Web 分支，与基准 Capacitor 口径一致）。
 */

/**
 * 本机已装版本号：构建期由 `babel.config.js` / `metro.config.js` 从仓库根 `package.json`
 * 的 `version` 注入（`__APP_VERSION__`）。取不到就是空串 —— **不写死版本号**，
 * 否则「注入失败」看起来像「正常显示」（与基准 `services/appUpdate.ts:46-49` 同一口径）。
 */
const readInstalledVersion = (): string =>
  typeof __APP_VERSION__ === 'undefined' ? '' : __APP_VERSION__

const THEME_OPTION_HEIGHT = 82
const THEME_OPTION_RADIUS = 12
const THEME_OPTION_GAP = 12

/** 缓存兜底里的一行（旧版 `AppUpdateField.tsx:671-676`：版本号 · 包大小 · 渠道名） */
export interface SettingsUpdateCacheRow {
  readonly version: string
  readonly sizeBytes: number
  readonly channelLabel?: string | null
}

/** 检查结果弹窗的数据（三档：有新版本 / 已最新 / 检查失败），只承载事实，不承载排版 */
export interface SettingsUpdateDialogView {
  readonly state: UpdateDialogState
  readonly titleKey: string
  readonly version: string
  readonly currentVersion: string
  readonly sizeBytes: number
  readonly releasedAt?: string | null
  readonly changes: readonly string[]
  readonly notice?: string | null
  readonly reason?: string | null
  readonly endNote?: string | null
  readonly statusMessage?: string | null
  readonly progress?: { readonly received: number; readonly total: number } | null
  readonly primaryLabel: string
  readonly secondaryLabel?: string | null
  readonly busy?: boolean
  readonly dismissible?: boolean
  readonly cache?: { readonly savedAtMs: number; readonly rows: readonly SettingsUpdateCacheRow[] } | null
  readonly diagnostics?: readonly { readonly label: string; readonly value: string }[] | null
  readonly copyLabel?: string | null
}

/** 设置页「应用更新」区块：字段行 + 结果弹窗 + 全部回调 */
export interface SettingsAppUpdateView {
  readonly version: string
  readonly busy: boolean
  readonly onCheck: () => void
  readonly dialog: SettingsUpdateDialogView | null
  readonly onDialogPrimary: () => void
  readonly onDialogSecondary: () => void
  readonly onDialogClose: () => void
  readonly onDialogManual: () => void
  readonly onDialogCopy: () => void
}

/**
 * 每个子页 / 主页拿到的全部入参与回调。
 *
 * 形状与改动前一致（`view` / `t` / `insets` / 五个回调）+ `onSelectTheme`：
 * 旧版外观页是三选卡「点哪张选哪档」，所以右值/选档走 `onSelectTheme`。
 *
 * 原来的 `onCycleTheme`（主页那行「循环切主题」）已删除：主页「外观」行早就改成
 * `router.push('/settings/appearance')`，三选卡只在子页里，那个回调**没有任何调用点**，
 * 留着只会让下一个人以为主页那行还能循环切档。
 */
export interface SettingsScreenProps {
  readonly view: SettingsPanelsView
  /**
   * 取词。`key` 必填；带 `{detail}` 这类占位符的条目把值放在 `params` 里
   * （`src/i18n/index.ts` 的 `translateUntrusted` 本来就支持第二参数，这里只是把它声明出来）。
   *
   * 为什么参数类型写在这里而不是 import `TranslationParams`：本文件在 `apps/mobile`，
   * 从 i18n 再 import 一个类型就是一条新的跨层边（`check-mobile-imports` 棘轮不允许）。
   */
  readonly t: (key: string, params?: Readonly<Record<string, string | number>>) => string
  readonly insets: { readonly top: number; readonly bottom: number }
  /**
   * 「应用更新」的可点入口。**`undefined` / `null` = 这一屏没有入口**，页面按能力档位如实说原因
   * （`SettingsUpdatePage` 的 `updateNotWired` 块），绝不画一颗点不动的「检查更新」。
   *
   * 生产装配点是 `apps/mobile/src/shell/settingsAppUpdateView.ts` 的 `useSettingsAppUpdateView`：
   * 只有端口自报 `capability().status === 'available'` 才给这个对象。
   */
  readonly appUpdate?: SettingsAppUpdateView | null
  /**
   * V1 收口：上下文增强档位，与 `ChatWorkbench` 的 `enhancementMode` 同一个来源、同一份类型。
   * **缺省 `window-only`**：V1 不暴露压缩高级设置（两个开关都不显示），但组件、store、
   * 落盘端口一行没删 —— 换档位就原样回来。
   *
   * 为什么缺省取「不显示」：漏配一次只会让用户看不到两个他本来也用不上的高级开关；
   * 反过来缺省全显示，则是漏配一次就把「摘要纪元 / 自定义模型压缩」这些 V1 明确要收掉的东西
   * 摆回设置页。缺省值的真源是契约的 `DEFAULT_CONTEXT_ENHANCEMENT_MODE`，不在这里另写一份。
   */
  readonly enhancementMode?: ContextEnhancementMode
  readonly onSelectTheme: (preference: ThemePreference) => void
  readonly onOpenDataProtection: () => void
}

/**
 * 旧版弹层的两个出口（6 个子页 + 主页共用一份实现）：
 *   · `onClose`（右上 ×）= 退出整个设置，回聊天主界面；能回上一屏就回上一屏；
 *   · `onBack`（左上「‹ 返回」）= 回上一屏；栈里没有上一屏（深链直接进子页）时回落 `/settings`。
 */
export const useSettingsDialogNav = (): { readonly onClose: () => void; readonly onBack: () => void } => {
  const router = useRouter()
  const onClose = useCallback(() => {
    if (router.canGoBack()) {
      router.back()
      return
    }
    router.replace('/')
  }, [router])
  const onBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back()
      return
    }
    router.replace('/settings')
  }, [router])
  return useMemo(() => ({ onClose, onBack }), [onClose, onBack])
}

/**
 * 打开一个设置子页 —— 全仓库唯一的入口，7 处一级行都走这里。
 *
 * 两种运行形态：
 *   · **在弹层容器里**（`app/(main)/settings.tsx` 挂的 `SettingsNavProvider`）：只换容器内部那一块内容，
 *     不推任何原生 Screen —— 这正是「切页不卡」的关键；
 *   · **不在容器里**（独立路由页、测试、将来的其它入口）：回落到原来的 `router.push('/settings/xxx')`，
 *     行为与改动前一致。回落分支存在是有意的：宁可多推一层，也不要让这些调用点因为缺 context 崩掉。
 */
const useOpenSettingsPage = (): ((page: SettingsPage) => void) => {
  const router = useRouter()
  const nav = useSettingsNav()
  return useCallback(
    (page: SettingsPage) => {
      if (nav !== null) {
        nav.openPage(page)
        return
      }
      // 没有容器时只能走路由；`home` 没有对应的子页路由，落回设置主页本身
      if (page === 'home') {
        router.push('/settings')
        return
      }
      // `update` 只有弹层内部这一页，没有独立路由文件：用深链参数进同一页，别推一层空屏
      if (page === 'update') {
        router.push('/settings?page=update')
        return
      }
      router.push({ pathname: '/settings', params: { page } })
    },
    [nav, router]
  )
}

/** 一级行的图标渲染：20×20，颜色 `--dsw-alias-label-secondary` = `tokens.color.textSecondary` */
type IconRenderer = (props: { size?: number; color?: string }) => ReactNode

const renderRowIcon = (Icon: IconRenderer, tokens: Tokens): ReactNode => (
  <Icon size={ICON_SIZE} color={tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.textSecondary} />
)

/**
 * `AppText` 的 tone → 颜色的本地副本。
 *
 * 为什么重复一遍：右侧当前值在旧版是 **15/20**，而 `tokens.type` 里没有 15/20 这一档，
 * `AppText` 又只接受 5 档语义字号、不接受裸样式 —— 值只能用 `RNText` + 显式字号写，
 * 颜色也就得自己按 tone 取。映射规则与 `components/Text.tsx` 完全一致。
 */
const toneColor = (tokens: Tokens, tone: TextTone): string => {
  switch (tone) {
    case 'secondary':
      return tokens.color.textSecondary
    case 'muted':
      return tokens.color.textMuted
    case 'danger':
      return tokens.color.danger
    case 'warning':
      return tokens.color.warning
    case 'ok':
      return tokens.color.ok
    case 'onAccent':
      return tokens.color.onAccent
    case 'primary':
    default:
      return tokens.color.text
  }
}

/** 把「检查结果」数据翻成更新弹窗的属性（三档共用一套排版，差异只在标题、说明条与按钮） */
/** 「检查结果」弹窗：数据全部来自 `appUpdate.dialog`，这里只做事实 → 文案的翻译 */
export const buildUpdateDialogProps = (
  appUpdate: SettingsAppUpdateView,
  t: (key: string) => string
): Omit<UpdateDialogProps, 'visible'> | null => {
  const dialog = appUpdate.dialog
  if (dialog === null) {
    return null
  }
  /**
   * 三行事实。**包大小只在真有安装包事实时出现**（`sizeBytes > 0`）：
   * 「已是最新」「检查失败」两档没有候选包，`updateSizeText(0)` 会把「没有这个事实」
   * 画成 `0.0 MB` —— 那是把未知说成了一个数字。
   */
  const facts = [
    { label: '当前版本', value: dialog.currentVersion },
    ...(dialog.sizeBytes > 0
      ? [{ label: '安装包大小', value: updateSizeText(dialog.sizeBytes) }]
      : []),
    {
      label: '发布时间',
      value:
        dialog.releasedAt === null || dialog.releasedAt === undefined
          ? '未知'
          : updatePublishedText(dialog.releasedAt),
    },
  ]
  const cacheData = dialog.cache ?? null
  const cache =
    cacheData === null
      ? null
      : {
          title: '上次检查的结果',
          note: `快照时间 ${updateSnapshotText(cacheData.savedAtMs)}，共 ${String(cacheData.rows.length)} 条`,
          rows: cacheData.rows
            .slice(0, UPDATE_CACHE_PREVIEW_ROWS)
            .map(
              (row) =>
                `${row.version} · ${updateSizeText(row.sizeBytes)}${
                  row.channelLabel === null || row.channelLabel === undefined ? '' : ` · ${row.channelLabel}`
                }`
            ),
          manualLabel: '手动下载',
          onManual: appUpdate.onDialogManual,
        }
  const diagnosticsData = dialog.diagnostics ?? null
  const copyLabel = dialog.copyLabel ?? null
  const diagnostics =
    diagnosticsData === null || copyLabel === null
      ? null
      : { facts: diagnosticsData, copyLabel, onCopy: appUpdate.onDialogCopy }
  return {
    state: dialog.state,
    title: t(dialog.titleKey),
    version: dialog.version,
    facts,
    changesTitle: '更新内容',
    changes: dialog.changes,
    notice: dialog.notice ?? null,
    reason: dialog.reason ?? null,
    endNote: dialog.endNote ?? null,
    statusMessage: dialog.statusMessage ?? null,
    progress: dialog.progress ?? null,
    cache,
    manualEntry: cache === null ? { label: '手动下载', onPress: appUpdate.onDialogManual } : null,
    diagnostics,
    primaryLabel: dialog.primaryLabel,
    onPrimary: appUpdate.onDialogPrimary,
    secondaryLabel: dialog.secondaryLabel ?? null,
    hideHeaderClose: dialog.state === 'latest' || dialog.secondaryLabel === t('close'),
    onSecondary: appUpdate.onDialogSecondary,
    busy: dialog.busy ?? false,
    dismissible: dialog.dismissible ?? true,
    onRequestClose: appUpdate.onDialogClose,
  }
}

/* ── 基础零件 ──────────────────────────────────────────────────────────────── */

/** 分组：卡片外一行灰色小字标题 + 圆角白卡（组间距 22，最后一组 4） */
export const SettingsGroup = (props: {
  readonly title?: string | null
  readonly testID?: string
  readonly last?: boolean
  readonly children: ReactNode
}): ReactNode => {
  const tokens = useTokens()
  const isLiquidGlass = tokens.uiTheme === 'liquid-glass'
  const groupTitleColor = isLiquidGlass
    ? (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.46)' : 'rgba(0, 0, 0, 0.44)')
    : tokens.color.groupTitle
  return (
    <View style={{ marginBottom: props.last === true ? GROUP_GAP_LAST : GROUP_GAP }}>
      {props.title === null || props.title === undefined ? null : (
        <RNText
          accessibilityRole="header"
          numberOfLines={1}
          style={[styles.groupTitle, { color: groupTitleColor }]}
        >
          {props.title}
        </RNText>
      )}
      <SectionCard
        testID={props.testID}
        style={[styles.card, { paddingVertical: 0, gap: 0, borderRadius: isLiquidGlass ? 24 : CARD_RADIUS }]}
      >
        {props.children}
      </SectionCard>
    </View>
  )
}

/** 没有组标题的白卡（子页顶部的第一个块就是这样：旧版 `外观` 页的卡片不带组标题） */
export const SettingsCard = (props: {
  readonly testID?: string
  readonly style?: { readonly marginBottom?: number }
  readonly children: ReactNode
}): ReactNode => {
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  return (
    <SectionCard
      testID={props.testID}
      style={[
        styles.card,
        {
          paddingVertical: 0,
          gap: 0,
          borderRadius: isLiquidGlass ? 24 : CARD_RADIUS,
          marginBottom: props.style?.marginBottom ?? 0,
        },
      ]}
    >
      {props.children}
    </SectionCard>
  )
}

/**
 * 卡片内行分隔线：只从文字起始处开始（图标行内缩 32，无图标行 0）。
 *
 * `overlay`：一级行（`SettingsRow`）专用。旧版这条线是行自己上沿的 1px 内阴影
 * （`Settings.module.css` `.cell + .cell { box-shadow: inset 0 1px 0 0 … }`），**不占布局高度**；
 * 之前它是 1dp 高的流式子节点，把带线的行撑成 57dp，后面每一行都再多漂一格。
 * overlay 时改成 `position: absolute` 贴在父节点上沿（父节点必须是行的外层容器），
 * 不参与高度计算；其余非一级行的块（思考过程 / 回车键等）保持流式，行为不变。
 */
export const CardDivider = (props: { readonly inset?: number; readonly overlay?: boolean; readonly edgePadding?: number }): ReactNode => {
  const tokens = useTokens()
  const dividerColor =
    tokens.uiTheme === 'liquid-glass'
      ? (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.065)' : 'rgba(0, 0, 0, 0.055)')
      : tokens.color.borderSoft
  const inset = props.inset === undefined ? ROW_DIVIDER_INSET : props.inset
  const edgePad = props.edgePadding ?? 0
  if (props.overlay === true) {
    return (
      <View
        // 纯装饰：不拦截触摸，落在这 1dp 上的点击直接归下层的行（Pressable）
        pointerEvents="none"
        style={[styles.dividerOverlay, { left: edgePad + inset, right: edgePad, backgroundColor: dividerColor }]}
      />
    )
  }
  return <View style={[styles.divider, { marginLeft: inset, backgroundColor: dividerColor }]} />
}

/**
 * 一级行：20 图标位 + 标题（16/22）+ 右侧当前值（15/20 三级色）+ chevron 14。
 *
 * `valueNode` 用于「不是纯文字」的右值（公告栏的未读红点 + 计数、关于页的账号 + 复制图标）。
 */
export const SettingsRow = (props: {
  readonly label: string
  readonly value?: string | null
  readonly valueNode?: ReactNode
  readonly tone?: TextTone
  readonly detail?: string | null
  /** 说明是否再缩进一个图标位（默认缩进；关于页那行按基准从 x=32 起，故传 false） */
  readonly detailIndent?: boolean
  /**
   * 说明与控件**上下堆叠**（基准 `Settings.module.css:182-195` `.stackedCell`）：
   * 标题 + 说明占满一行，右值（Select）另起一行、贴右、上留 8px。
   * 基准「通用」页的「思考过程」「回车键行为」两行就是这个形态（`SettingsDialog.tsx:665-700` /
   * `:2034-2050` 都传了 `className={styles.stackedCell}`）。
   */
  readonly stacked?: boolean
  readonly testID?: string
  readonly icon?: ReactNode
  readonly valueTestID?: string
  readonly valueMono?: boolean
  readonly chevron?: boolean
  readonly dividerBefore?: boolean
  readonly dividerInset?: number
  readonly onPress?: () => void
  /** 读屏名；缺省按行文字读（基准抖音号胶囊是 `aria-label="复制抖音号"`） */
  readonly accessibilityLabel?: string
}): ReactNode => {
  const tokens = useTokens()
  const hasDetail = props.detail !== null && props.detail !== undefined && props.detail !== ''
  const value = props.value ?? null
  const rowStyle = [styles.row, hasDetail ? styles.rowWithDetail : null]
  const content = (
    <>
      {props.icon == null ? null : <View style={styles.rowIcon}>{props.icon}</View>}
      <View style={styles.rowMain}>
        <View style={styles.rowTop}>
          <RNText style={[styles.rowLabel, { color: tokens.color.text }]}>
            {props.label}
          </RNText>
          {props.valueNode !== undefined && props.stacked !== true ? (
            <View style={styles.rowValueSlot}>{props.valueNode}</View>
          ) : value === null ? (
            <View style={styles.rowSpacer} />
          ) : (
            <RNText
              testID={props.valueTestID}
              style={[
                styles.rowValue,
                props.valueMono === true ? { fontFamily: monoFontFamily } : null,
                { color: props.tone === undefined ? tokens.color.textMuted : toneColor(tokens, props.tone) },
              ]}
            >
              {value}
            </RNText>
          )}
          {props.chevron === true ? (
            <IconChevronRightOutline14 size={CHEVRON_SIZE} color={tokens.color.labelCaption} style={styles.chevron} />
          ) : null}
        </View>
        {hasDetail ? (
          <RNText
            style={[styles.rowDetail, props.detailIndent === false ? null : { paddingLeft: ICON_GAP }, { color: tokens.color.textMuted }]}
          >
            {props.detail}
          </RNText>
        ) : null}
        {/* stacked：右值另起一行、整行贴右（基准 `.stackedCell .cellActions`） */}
        {props.stacked === true && props.valueNode !== undefined ? (
          <View style={styles.rowValueBlock}>{props.valueNode}</View>
        ) : null}
      </View>
    </>
  )
  /**
   * 分隔线必须**在可点区域里面**。
   *
   * 真机实测（「我的钱包」行，旧版无障碍树给的行上沿是 dp y≈238、行高 56）：该行是账户页里
   * 第一条带 `dividerBefore` 的行。旧版 Android 把 1dp 分隔线画在**行自己的上沿**上，点那一像素
   * 仍属于这一行；而本文件原来把 `CardDivider` 放在 `Pressable` **外面**当兄弟节点 ——
   * 那 1dp 就成了一条谁都不响应的死带：点在上沿什么也不发生，看起来正是「点这一行没反应」。
   * 现在分隔线放进同一个 `Pressable`，上沿那一像素也计入该行的点击区；并且它是绝对定位的叠层
   * （`top: 0`，不占高度），行高恒为 56，不会再因为这 1dp 把后面的行整体下推。
   * 没有 `onPress` 的展示行保持原样：它们不需要点击区，也就不该多包一层。
   */
  if (props.onPress === undefined) {
    return (
      <View>
        <View testID={props.testID} style={rowStyle}>
          {content}
        </View>
        {/* 画在行内容之后（绘制顺序在上），绝对定位不占高度 */}
        {props.dividerBefore === true ? <CardDivider overlay inset={props.dividerInset ?? (props.icon == null ? 0 : ROW_DIVIDER_INSET)} /> : null}
      </View>
    )
  }
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      unstable_pressDelay={55}
      {...(props.accessibilityLabel === undefined ? {} : { accessibilityLabel: props.accessibilityLabel })}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.rowTouch,
        pressed ? { backgroundColor: tokens.color.interactiveHover } : null,
      ]}
    >
      <View style={rowStyle}>{content}</View>
      {/* 分隔线仍是 Pressable 的子节点（点上沿那 1dp 照样触发本行），但绝对定位、不占高度：
          行恒为 minHeight 56，带线与不带线一致 */}
      {props.dividerBefore === true ? <CardDivider overlay edgePadding={CARD_PADDING_H} inset={props.dividerInset ?? (props.icon == null ? 0 : ROW_DIVIDER_INSET)} /> : null}
    </Pressable>
  )
}

/** 卡片里的一段说明（13/20 三级色） */
const SectionNote = (props: { readonly children: string; readonly inset?: boolean }): ReactNode => {
  const tokens = useTokens()
  return (
    <RNText
      style={[styles.note, props.inset === false ? null : { paddingLeft: ICON_SIZE + ICON_GAP }, { color: tokens.color.groupTitle }]}
    >
      {props.children}
    </RNText>
  )
}


/* ── 公告栏数据（主页红点 + 公告栏页共用一份）────────────────────────────────── */

interface AnnouncementsState {
  readonly items: readonly AnnouncementView[] | null
  readonly unread: number
  readonly markRead: (id: string) => void
  readonly markAllRead: () => void
}

/**
 * 公告数据：读壳容器的 `features.announcements`（`list` / `markRead`），不在屏幕里重写已读逻辑。
 * `container === null`（装配未完成）时 `items` 为 null —— 调用方按「没有数据」画，不编空列表。
 */
const useAnnouncements = (): AnnouncementsState => {
  const runtime = useShellRuntime()
  const container = runtime.container
  const [items, setItems] = useState<readonly AnnouncementView[] | null>(null)
  const [unread, setUnread] = useState(0)
  const [refreshTick, setRefreshTick] = useState(0)

  useEffect(() => {
    if (container === null) {
      return
    }
    let alive = true
    container.features.announcements
      .list()
      .then((result) => {
        if (!alive) {
          return
        }
        setItems(result.items)
        // `unread: null` = 未知（断网 / 解析失败）：保持上一次的计数，不抹成「没有未读」
        setUnread(typeof result.unread === 'number' ? result.unread : 0)
      })
      .catch(() => {
        if (alive) {
          setItems(null)
        }
      })
    return () => {
      alive = false
    }
  }, [container, refreshTick])

  const reload = (): void => {
    setRefreshTick((prev) => prev + 1)
  }

  const markRead = (id: string): void => {
    if (container === null || items === null) {
      return
    }
    void container.features.announcements.markRead(id, items.length).then(reload)
  }

  /** 一键已读：逐条走同一个 `markRead`（业务层没有批量入口，UI 不发明第二套语义） */
  const markAllRead = (): void => {
    if (container === null || items === null) {
      return
    }
    const pending = items.filter((item) => !item.read)
    void Promise.all(pending.map((item) => container.features.announcements.markRead(item.id, items.length))).then(reload)
  }

  return { items, unread, markRead, markAllRead }
}

/* ── 主页：5 组 + 7 个一级行 ───────────────────────────────────────────────── */

/**
 * 主页**内容**（旧版弹层里那一块）：5 组 + 7 个一级行。
 *
 * 与 `SettingsScreen` 的分工：这里只画内容，外壳（标题 / 关闭钮 / 返回行 / 底边安全区）由调用方给。
 * 设置容器（`app/(main)/settings.tsx`）内部切页时，换的就是这一块 —— 全程只有一次装配、一个屏幕。
 */
export function SettingsHomePage(props: SettingsScreenProps): ReactNode {
  // 「关于 → 帮助与反馈」叠加在设置主页上，不改路由。
  const shellRuntime = useShellRuntime()
  const [feedbackSheetOpen, setFeedbackSheetOpen] = useState(false)
  /**
   * 「抖音号」复制结果：基准 `SettingsDialog.tsx` `DouyinSetting` 走全局 toast
   * （`douyinCopyToast`：「抖音号已复制」/「复制失败」），行下说明文字保持免费声明不变。
   * 有弹层宿主（`nav.toast`）就弹 toast；没有（独立路由 / 测试）才退回行内状态条。
   */
  const settingsNav = useSettingsNav()
  const [socialStatus, setSocialStatus] = useState<{ readonly key: string; readonly error?: boolean } | null>(null)
  useEffect(() => {
    if (socialStatus === null) {
      return undefined
    }
    const timer = setTimeout(() => setSocialStatus(null), 2000)
    return () => clearTimeout(timer)
  }, [socialStatus])
  const reportSocial = (message: { readonly key: string; readonly error?: boolean }): void => {
    if (settingsNav?.toast !== undefined) settingsNav.toast(message)
    else setSocialStatus(message)
  }
  const copySocialHandle = async (): Promise<void> => {
    const container = shellRuntime.container
    if (container === null) {
      reportSocial({ key: 'copyFailed', error: true })
      return
    }
    const copied = await writeSocialHandle((text) =>
      container.ports.adapters.clipboardAudio.writeText(text),
    )
    reportSocial(copied ? { key: 'settingDouyinCopied' } : { key: 'copyFailed', error: true })
  }

  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const { view, t } = props
  const themeRow = view.preferenceRows.find((row) => row.id === 'theme') ?? null
  const announcements = useAnnouncements()
  const openSettingsPage = useOpenSettingsPage()
  /**
   * Issue #199：「数据管理」进的是**基准那一页**（`SettingsDataPage`，页 id `'data'`），
   * 不是后来新增的「聊天记录与备份」整屏页 —— 那一页在基准 `92b87a24` 里不存在，已整页删除。
   * 数据管理保留导入、导出及备份区。
   * 就是 `SettingsDataPage` 的内容，所以这里与「账户与消费 / 外观 / 通用 / 语音」四行同一走法。
   */

  return (
    <>
      {/* 只读模式 / 存储被阻止：都是「现在能不能继续用」的第一条信息，排在分组之前 */}
      {view.readOnlyBanner.visible ? (
        <View testID={testId('settings', 'readOnlyBanner')} style={styles.banner}>
          <AppText variant="bodyStrong" tone="warning" selectable>
            {t(view.readOnlyBanner.bannerKey)}
          </AppText>
          {view.readOnlyBanner.requiredVersionCode === null || view.readOnlyBanner.requiredVersionKey === null ? null : (
            <AppText variant="caption" tone="warning" selectable>
              {t(view.readOnlyBanner.requiredVersionKey).replace('{code}', String(view.readOnlyBanner.requiredVersionCode))}
            </AppText>
          )}
        </View>
      ) : null}

      <SettingsGroup title={t('settingsGroupAccount')}>
        <SettingsRow
          testID={testId('settings', 'homeAccount')}
          icon={renderRowIcon(IconWalletOutline16, tokens)}
          label={t('accountConsumeTitle')}
          chevron
          onPress={() => {
            openSettingsPage('account')
          }}
        />
      </SettingsGroup>

      <SettingsGroup title={t('settingsGroupApp')}>
        {/* 外观：右值是当前主题（跟随系统 / 浅色 / 深色），点整行**进子页** `/settings/appearance`
            —— 旧版 `base-appearance.xml` 里这一行是导航入口，三选卡只在子页里（子页点哪张选哪档）。
            改动前这里错绑成「循环切主题」，导致点了不跳转、界面停在主页。 */}
        <SettingsRow
          testID={testId('settings', 'themeOption')}
          icon={renderRowIcon(IconLightOutline16, tokens)}
          label={t('settingsRowAppearance')}
          value={
            themeRow === null
              ? null
              : isLiquidGlass
                ? `${t('settingsUiThemeLiquidGlassOption')} · ${t(themeRow.valueKey)}`
                : t(themeRow.valueKey)
          }
          chevron
          onPress={() => {
            openSettingsPage('appearance')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'homeGeneral')}
          icon={renderRowIcon(IconSettingsOutline16, tokens)}
          label={t('settingsRowGeneral')}
          dividerBefore
          chevron
          onPress={() => {
            openSettingsPage('general')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'homeVoice')}
          icon={renderRowIcon(IconMicOutline16, tokens)}
          label={t('settingsRowVoice')}
          dividerBefore
          chevron
          onPress={() => {
            openSettingsPage('voice')
          }}
        />
      </SettingsGroup>

      <SettingsGroup title={t('settingsGroupData')}>
        <SettingsRow
          testID={testId('settings', 'homeData')}
          icon={renderRowIcon(IconDataOutline16, tokens)}
          label={t('settingDialogAsideDataOptionLabel')}
          chevron
          onPress={() => {
            openSettingsPage('data')
          }}
        />
      </SettingsGroup>

      <SettingsGroup title={t('settingsGroupAnnouncement')}>
        <SettingsRow
          testID={testId('settings', 'homeAnnounce')}
          icon={renderRowIcon(IconAnnounceOutline16, tokens)}
          label={t('settingsRowAnnouncement')}
          valueNode={
            announcements.unread <= 0 ? undefined : (
              <View style={styles.unreadSlot}>
                <View style={[styles.unreadDot, { backgroundColor: tokens.color.danger }]} />
                <RNText style={[styles.unreadCount, { color: tokens.color.danger }]}>{String(announcements.unread)}</RNText>
              </View>
            )
          }
          chevron
          onPress={() => {
            openSettingsPage('announce')
          }}
        />
      </SettingsGroup>

      <SettingsGroup title={t('settingsGroupAbout')} last>
        <SettingsRow
          testID={testId('settings', 'homeSocial')}
          icon={renderRowIcon(IconSocialOutline16, tokens)}
          label={t('settingsSocialLabel')}
          valueNode={
            <View style={styles.socialSlot}>
              <RNText numberOfLines={1} style={[styles.rowValue, { fontFamily: monoFontFamily, color: tokens.color.textMuted }]}>
                {DOUYIN_ACCOUNT_ID}
              </RNText>
              <IconCopyOutline16 size={16} color={tokens.color.textMuted} />
            </View>
          }
          detail={socialStatus === null ? t('settingsSocialFreeNotice') : t(socialStatus.key)}
          detailIndent={false}
          accessibilityLabel={t('settingDouyinCopyAria')}
          onPress={() => {
            void copySocialHandle()
          }}
        />
        {/*
         * 「应用更新」入口（基准 `SettingsDialog.tsx:291-298`：`settings-row-update` +
         * `IconRefreshOutline16` + 右值版本号 + `onOpen('update')`）。
         * 它指向**独立二级页**，不是这一组里的一个字段块 —— 上一轮把页尾那块删了之后
         * 入口一起没了，这里按基准补回。右值读 `__APP_VERSION__`（当前 2.0.2）。
         */}
        <SettingsRow
          testID={testId('settings', 'homeUpdate')}
          icon={renderRowIcon(IconRefreshOutline16, tokens)}
          label={t('settingDialogAppUpdate')}
          value={readInstalledVersion()}
          valueTestID={testId('settings', 'appVersion')}
          dividerBefore
          chevron
          onPress={() => {
            openSettingsPage('update')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'rowHelp')}
          icon={renderRowIcon(IconHelpOutline16, tokens)}
          label={t('settingsRowHelpFeedback')}
          dividerBefore
          chevron
          onPress={() => {
            setFeedbackSheetOpen(true)
          }}
        />
      </SettingsGroup>
      <FeedbackSheet visible={feedbackSheetOpen} onClose={() => setFeedbackSheetOpen(false)} />
    </>
  )
}

/**
 * 「自己带外壳」的主页整页 —— **保留**，因为它是改动前的公开用法（`app/(main)/settings.tsx` 以外的
 * 调用点、测试、将来的独立入口都按 `<SettingsScreen {...model} />` 用它）。
 *
 * 现在它只剩三根线：标题、右上关闭、底边安全区；内容全部交给 `SettingsHomePage`。
 * 设置容器内部切页时**不**走这里（容器自己画外壳，外壳要跨子页复用，不能被切页拆掉重挂）。
 */
export function SettingsScreen(props: SettingsScreenProps): ReactNode {
  const nav = useSettingsDialogNav()
  return (
    <SettingsDialogShell
      title={props.t(props.view.titleKey)}
      onClose={nav.onClose}
      /**
       * 底部让开系统导航条：旧版弹层 `Dialog bounds="[0,264][1080,2208]"` ⇒ 底边 2208px = 736dp
       * = 760（基准屏高）− 24（导航条）。外壳的高度算式 `windowHeight − 88 − bottomInset`
       * 早就写好了，但**这里没把 `props.insets.bottom` 传下去** ⇒ 缺省 0 ⇒ 弹层一路铺到 2280。
       * 装配层（`app/(main)/settings.tsx`）已经用 `useSafeAreaInsets()` 拿到真值了，只差这一根线。
       */
      topInset={props.insets.top}
      bottomInset={props.insets.bottom}
    >
      <SettingsHomePage {...props} />
    </SettingsDialogShell>
  )
}

/**
 * 开发团队社媒（抖音号）：把 `DOUYIN_ACCOUNT_ID` 写进系统剪贴板。
 *
 * 依据基准 2.0.2 `git show 92b87a24:src/components/settings/SettingsDialog.tsx`（`DouyinSetting`，
 * 位置在「关于」组第一行）+ `git show 92b87a24:src/components/settings/douyinAccount.ts`：
 * 值是 `DOUYIN_ACCOUNT_ID`，复制结果经 `douyinCopyToast` 变成「抖音号已复制」/「复制失败」。 */
/**
 * 抖音号「复制」这一下的纯逻辑：写剪贴板，成功回 `true`、被拒回 `false`。
 *
 * 与改动前（`Share.share({ message })`）的区别很重要：系统分享面板**不会**把号码写进剪贴板，
 * 所以旧写法连「点击能复制」这条都不成立 —— 它只是弹了一下分享面板。
 * 现在走容器里那个剪贴板端口（`container.ports.adapters.clipboardAudio.writeText`），
 * 与聊天气泡右键复制是同一个端口，失败必须抛（`copyText` 的合同），这里翻成 `false` 好上屏。
 */
const writeSocialHandle = async (writeText: (text: string) => Promise<void>): Promise<boolean> => {
  try {
    await writeText(DOUYIN_ACCOUNT_ID)
    return true
  } catch {
    return false
  }
}

/* ── 子页：账户与消费 ─────────────────────────────────────────────────────── */

/**
 * 「模型来源」行右值（基准 `AccountConsumePage.tsx:1032`：`configured ? t(sourceLabelKey) : undefined`）。
 * 移动端的「已配置」= 用户点过「确认使用」、持久层里有一份选择（`models.selection`）；没有就不写右值。
 */
const SOURCE_LABEL_KEYS: Readonly<Record<string, string>> = {
  builtin: 'accountConsumeSourceBuiltin',
  ours: 'accountConsumeSourceBuiltin',
  thirdparty: 'accountConsumeSourceThird',
  'deepseek-official': 'accountConsumeSourceOfficial',
  deepseek: 'accountConsumeSourceOfficial',
}

const useConfirmedSourceLabelKey = (): string | null => {
  const runtime = useShellRuntime()
  const [key, setKey] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const read = runtime.container?.ports.features.models.selection.read
    if (read === undefined) return undefined
    void read()
      .then((selection) => {
        if (alive) setKey(selection === null ? null : (SOURCE_LABEL_KEYS[selection.sourceId] ?? null))
      })
      .catch(() => {
        if (alive) setKey(null)
      })
    return () => {
      alive = false
    }
  }, [runtime.container])
  return key
}

export function SettingsAccountPage(props: SettingsScreenProps): ReactNode {
  const router = useRouter()
  const tokens = useTokens()
  const { t } = props
  const account = useAccountEntry()
  const openSettingsPage = useOpenSettingsPage()
  const sourceValueKey = useConfirmedSourceLabelKey()
  const nav = useSettingsNav()
  const runRouteAction = useRouteAction()
  const openRoute = (route: SettingsExternalRoute) => {
    if (nav) nav.openRoute(route)
    else runRouteAction(() => router.push(route))
  }

  /**
   * 旧版这一页只有一张卡、三行：模型来源 / 我的钱包 / 账号。
   * 以前这里还塞了「模型与 API Key」「额度与卡密」两整段 —— 旧版没有，那两段的内容各有归属：
   *   · 卡密兑换 / 流水 / 订单 → 「我的钱包」页（`/wallet`，WalletScreen 已有这些 Tab）；
   * 已登录点「账号」进账户详情页（`/settings/profile`），退出登录也在那一页，不再堆在这里。
   */
  return (
    <>
      <SettingsGroup last>
        <SettingsRow
          testID={testId('settings', 'openModels')}
          icon={renderRowIcon(IconSettingsOutline16, tokens)}
          label={t('accountConsumeGroupSource')}
          value={sourceValueKey === null ? null : t(sourceValueKey)}
          chevron
          onPress={() => {
            openRoute('/models')
          }}
        />
        {/* Issue #103：「我的钱包」入口原先被一份与 `/wallet` 路由同名的「模块总开关」常量包着
            （Issue #23 实验 2 的脚手架残留），两处靠人工同步。已删除：基准 `92b87a2` 无此开关，
            入口无条件渲染。 */}
        <SettingsRow
          testID={testId('settings', 'openWallet')}
          icon={renderRowIcon(IconWalletOutline16, tokens)}
          label={t('accountConsumeWallet')}
          dividerBefore
          chevron
          onPress={() => {
            openRoute('/wallet')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'openAccount')}
          icon={renderRowIcon(IconUserOutline16, tokens)}
          label={t('accountConsumeTabAccount')}
          // 基准 `AccountConsumePage.tsx:1048`：已登录无右值，未登录「登录 / 注册」
          value={account.signedIn ? null : t('accountConsumeSignedOutCta')}
          dividerBefore
          chevron
          onPress={() => {
            if (account.signedIn) {
              openSettingsPage('profile')
              return
            }
            // #130：留在弹层里（不踢到整屏 /login）；#168：登录卡是独立的「账号」子页，返回只有弹层顶部那一个
            openSettingsPage('auth')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'openModelPricing')}
          icon={renderRowIcon(IconModelPricingOutline16, tokens)}
          label={t('accountConsumeModelPricing')}
          dividerBefore
          chevron
          onPress={() => {
            openSettingsPage('pricing')
          }}
        />
      </SettingsGroup>
    </>
  )
}

/* ── 子页：账号（未登录 = 登录 / 注册卡）───────────────────────────────────── */

/**
 * 基准 `AccountConsumePage.tsx:881-943`：「账号」L2 页未登录时就是登录界面 ——
 * 顶部只有弹层自己的「返回」（`subBack(null)`），下面一张卡放 `SettingsAuthCard`，没有第二个返回行（#168）。
 * 已经登录（例如刚在这里登录成功）就回到「账户与消费」：账号行会显示刚登录的邮箱。
 */
export function SettingsAuthPage(_props: SettingsScreenProps): ReactNode {
  const router = useRouter()
  const account = useAccountEntry()
  const openSettingsPage = useOpenSettingsPage()
  const setAuthOpen = (open: boolean): void => {
    if (!open) openSettingsPage('account')
  }
  const runtime = useShellRuntime()
  const authDeps = useAccountScreenDeps((runtime.container ?? null) as AccountsContainerLike | null)

  /** 卡片提交：登录 / 注册走 `accountSession` 现成端口；失败把错误体抛回去让卡片自己变错误行 */
  const submitAuth = useCallback(
    async (payload: AccountAuthSubmitPayload) => {
      if (authDeps === null) {
        throw { kind: 'badResponse', i18nKey: 'auth.error.unsupported' }
      }
      const outcome =
        payload.mode === 'register'
          ? await authDeps.session.signUp(
              { email: payload.email, password: payload.password, verifyCode: payload.verifyCode },
              // 基准 `signUp(..., { autoSignIn: false })`：注册成立但**不建会话**，用户自己再登
              { autoSignIn: false }
            )
          : await authDeps.session.signIn({ email: payload.email, password: payload.password })
      if (!outcome.result.ok) {
        throw 'error' in outcome.result ? outcome.result.error : { kind: 'badResponse', i18nKey: 'auth.error.unsupported' }
      }
      /**
       * 注册成功但没建会话（`{ autoSignIn: false }` 已由 `accountSession` 保证不写会话）：
       * **什么都不导航**，让 `AccountAuthCard` 自己收尾 —— 它在 `onSubmit` 的 promise 成功后走
       * `backToLogin`（切回登录段 / 预填刚注册的邮箱 / 清空密码与验证码 / 提示「注册成功，请登录」，
       * 基准 `AuthGate.tsx:150` `loginNotice` + `authRegisterDonePleaseLogin`）。
       * 上一版在这里 `openSettingsPage('account')` 收起整张卡，卡片随页面卸载，这一整段收尾（含提示）就丢了；
       * 当时的注释说卡片「没有切回登录段的端口」——不成立，端口一直在卡内。
       */
      if (payload.mode === 'register') {
        return
      }
      // 登录成功：留在「账号」看资料区（基准同页按登录态换内容）
      openSettingsPage('profile')
    },
    [authDeps, openSettingsPage]
  )

  /** 获取验证码：网关扩展面已有 `sendVerifyCode`；未接线时如实抛「暂不支持」，不假装发送成功 */
  const sendAuthCode = useCallback(
    async (email: string) => {
      if (authDeps === null || authDeps.extras === null) {
        throw { kind: 'badResponse', i18nKey: 'auth.error.unsupported' }
      }
      const outcome = await authDeps.extras.sendVerifyCode(email, 'register')
      if (!outcome.ok) {
        throw 'error' in outcome ? outcome.error : { kind: 'badResponse', i18nKey: 'auth.error.unsupported' }
      }
    },
    [authDeps]
  )
  // 基准：账号页**同一页**按登录态换内容 —— 登录成功后留在「账号」看资料区，而不是退回一级列表
  useEffect(() => {
    if (account.signedIn) openSettingsPage('profile')
  }, [account.signedIn, openSettingsPage])

  return (
    /**
     * 不再套 `SettingsGroup` 的白卡（#40）：`AccountAuthCard` 的卡体已经是基准「外层 `.card` padding 0 16 + 内层
     * `.authCard` padding 20」**合并后的单个白盒**（`AuthGateParts.tsx` 文件头：左右内距 16+20=36），
     * 再套一层 `SettingsGroup`（卡内 16）就变成 16+16+20=52，输入框在 390 视口 x=68 / 宽 254，
     * 比基准（x=52 / 宽 286）每侧窄 16。直接放在页面 16 内距上：卡 x=16、输入 x=52。
     */
    <View testID={testId('settings', 'authCardHost')} style={{ marginBottom: 4 }}>
      <AccountAuthCard
        onSubmit={submitAuth}
        onDismiss={() => setAuthOpen(false)}
        onForgotPassword={() => router.push('/forgot-password')}
        onSendCode={sendAuthCode}
      />
    </View>
  )
}

/* ── 子页：账户详情（已登录点「账号」进入；旧版弹层标题「账户」）──────────────────── */

/** 基准 `src/components/consume/panels.ts:215-223`：`1061342204@qq.com` → `1•••@qq.com` */
export const maskedEmail = (email: string): string => {
  const at = email.lastIndexOf('@')
  if (at <= 0) {
    return email === '' ? '' : '••••'
  }
  return `${email.slice(0, 1)}•••${email.slice(at)}`
}

/** 旧版账号 ID 展示成「0000 0001」：纯数字补齐到 8 位、每 4 位一组；非纯数字原样显示 */
export const formatAccountId = (raw: string): string => {
  if (!/^\d+$/.test(raw)) {
    return raw
  }
  const padded = raw.padStart(8, '0')
  return padded.replace(/(\d{4})(?=\d)/g, '$1 ')
}

export function SettingsProfilePage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const { t } = props
  const account = useAccountEntry()
  const email = account.email ?? ''
  // 基准 `AccountConsumePage.tsx:655-665` + `panels.ts:215 maskedEmail`：资料区与「绑定邮箱」都显示掩码邮箱
  const displayEmail = maskedEmail(email)
  const initial = email.length > 0 ? email.slice(0, 1).toUpperCase() : '—'

  return (
    <>
      {/* 资料区（基准 `:887-903`）：卡片包裹 56 圆头像 + 昵称（无昵称用邮箱）+ 掩码邮箱 */}
      <SettingsGroup>
      <View style={styles.profileHead}>
        <View style={[styles.profileAvatar, { backgroundColor: tokens.color.selectorFill }]}>
          <RNText style={[styles.profileAvatarText, { color: tokens.color.text }]}>{initial}</RNText>
        </View>
        <View style={styles.profileHeadText}>
          <RNText numberOfLines={1} style={[styles.profileName, { color: tokens.color.text }]}>
            {displayEmail}
          </RNText>
          <RNText numberOfLines={1} style={[styles.profileSub, { color: tokens.color.textMuted }]}>
            {displayEmail}
          </RNText>
        </View>
      </View>
      </SettingsGroup>

      {/* 三行（基准 `:906-934`）：账号 ID / 绑定邮箱 / 登录方式，右值后都带 › */}
      <SettingsGroup>
        <SettingsRow
          testID={testId('settings', 'profileAccountId')}
          label={t('accountConsumeAccountId')}
          value={account.accountId === null ? '—' : formatAccountId(account.accountId)}
          chevron
        />
        <SettingsRow
          testID={testId('settings', 'profileEmail')}
          label={t('accountConsumeBindEmail')}
          value={displayEmail}
          dividerBefore
          chevron
        />
        <SettingsRow
          testID={testId('settings', 'profileMethod')}
          label={t('accountConsumeLoginMethod')}
          value={t('accountConsumeLoginMethodEmail')}
          dividerBefore
          chevron
        />
      </SettingsGroup>

      {/* 「我的邀请」（基准 `:953-972`）：只挂在「账号」页，资料与三行之下、退出登录之上；未登录不渲染 */}
      {account.signedIn === true ? <AccountInviteSection t={t} signedIn={account.signedIn} /> : null}

      {account.noticeKey === null ? null : (
        <RNText
          testID={testId('settings', 'accountNotice')}
          selectable
          style={[styles.rowDetail, { color: tokens.color.warning, paddingHorizontal: metrics.space.lg, paddingVertical: metrics.space.sm }]}
        >
          {t(account.noticeKey)}
        </RNText>
      )}

      {/* 退出登录：整宽白卡、红字居中（旧版基准 dp[32,672][328,724]） */}
      <Pressable
        testID={testId('settings', 'accountLogout')}
        accessibilityRole="button"
        disabled={account.busy}
        onPress={() => {
          /*
           * 退出登录二次确认。原来这里直接 `Alert.alert(...)` —— react-native-web 的 `Alert` 是空实现
           * （`class Alert { static alert() {} }`），Web 构建上点「退出登录」什么都不发生、回调永不触发。
           * 收口到 `showAlert`（`src/shell/appAlert.tsx`）：DOM 宿主自绘弹层、原生仍是系统 Alert，
           * 两边都回「按了哪一颗」的稳定 key，只有 `logout` 才真的退出（取消 / 点遮罩都不退）。
           */
          void showAlert({
            title: t('auth.profile.logout'),
            message: '退出后本机会清除登录状态与账号缓存，其它设备不受影响。',
            buttons: [
              { key: 'cancel', text: t('cancel'), style: 'cancel' },
              { key: 'logout', text: t('auth.profile.logout'), style: 'destructive' },
            ],
          }).then((choice) => {
            if (choice === 'logout') {
              account.onLogout()
            }
          })
        }}
        style={({ pressed }) => [styles.logoutCard, isLiquidGlass ? { overflow: 'hidden', backgroundColor: pressed ? (tokens.scheme === 'dark' ? 'rgba(239, 68, 68, 0.16)' : 'rgba(239, 68, 68, 0.09)') : (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.76)'), borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.scheme === 'dark' ? 'rgba(255, 110, 110, 0.24)' : 'rgba(239, 68, 68, 0.16)', opacity: account.busy ? 0.5 : 1 } : { overflow: 'hidden', backgroundColor: pressed ? tokens.color.interactiveHover : tokens.color.bgElevated, opacity: account.busy ? 0.5 : 1 }]}
      >
        <RNText style={[styles.logoutText, { color: tokens.color.danger }]}>{t('auth.profile.logout')}</RNText>
      </Pressable>
    </>
  )
}

/* ── 子页：外观 ───────────────────────────────────────────────────────────── */

const UI_THEME_OPTIONS: readonly {
  readonly uiTheme: UiTheme
  readonly labelKey: string
  readonly testIdSuffix: string
}[] = [
  { uiTheme: 'liquid-glass', labelKey: 'settingsUiThemeLiquidGlassOption', testIdSuffix: 'uiThemeLiquidGlass' },
  { uiTheme: 'classic', labelKey: 'settingsUiThemeClassicOption', testIdSuffix: 'uiThemeClassic' },
]

const THEME_OPTIONS: readonly {
  readonly pref: ThemePreference
  readonly labelKey: string
  readonly testIdSuffix: string
  readonly Icon: IconRenderer
}[] = [
  { pref: 'light', labelKey: 'avatarMenuSettingsDialogThemeSelectLightOption', testIdSuffix: 'themeCardLight', Icon: IconLightOutline16 },
  { pref: 'dark', labelKey: 'avatarMenuSettingsDialogThemeSelectDarkOption', testIdSuffix: 'themeCardDark', Icon: IconDarkOutline16 },
  { pref: 'system', labelKey: 'avatarMenuSettingsDialogThemeSelectSystemOption', testIdSuffix: 'themeCardSystem', Icon: IconFollowsystemOutline16 },
]

/**
 * 六个偏好的档位表：**文案与档位逐字照抄旧版**（旧版 `SettingsDialog.tsx` 里的
 * `LocaleSetting` / `TtsVoiceSetting` / `thinkingDisplayOptions` / `enterKeyModeOptions` /
 * `readingFontSizeOptions` / `readingFontWeightOptions` / `readingLineHeightOptions`），
 * 文案真源是 `src/i18n/{zh,en}.ts` 的同名 key —— 自己写一遍「海星」「特大」就等于造第二份文案。
 */
const LOCALE_OPTIONS: readonly { readonly value: Locale; readonly labelKey: string; readonly lang: string }[] = [
  { value: 'zh-CN', labelKey: 'settingsLocaleZhCN', lang: 'zh-CN' },
  { value: 'en-US', labelKey: 'settingsLocaleEnUS', lang: 'en' },
]

const VOICE_OPTIONS: readonly { readonly value: TtsVoice; readonly labelKey: string }[] = [
  { value: 'stella', labelKey: 'settingsTtsVoiceStella' },
  { value: 'tide', labelKey: 'settingsTtsVoiceTide' },
]

const THINKING_OPTIONS: readonly { readonly value: ThinkingDisplay; readonly labelKey: string }[] = [
  { value: 'collapsed', labelKey: 'settingDialogThinkingDisplayCollapsed' },
  { value: 'expanded', labelKey: 'settingDialogThinkingDisplayExpanded' },
  { value: 'hidden', labelKey: 'settingDialogThinkingDisplayHidden' },
]

const ENTER_KEY_OPTIONS: readonly { readonly value: EnterKeyMode; readonly labelKey: string }[] = [
  { value: 'enter-send', labelKey: 'settingDialogEnterKeySend' },
  { value: 'modifier-send', labelKey: 'settingDialogEnterKeyModifierSend' },
  { value: 'button-only', labelKey: 'settingDialogEnterKeyButtonOnly' },
]

/** 手机原生软键盘无 Ctrl / ⌘ / Shift 组合键，只展示适配触屏键盘的两档（默认换行）。 */
const MOBILE_ENTER_KEY_OPTIONS: readonly { readonly value: EnterKeyMode; readonly labelKey: string }[] = [
  { value: 'button-only', labelKey: 'settingDialogEnterKeyMobileNewline' },
  { value: 'enter-send', labelKey: 'settingDialogEnterKeyMobileSend' },
]

/**
 * 字号六档 —— **顺序即滑块档位顺序**（`readingFontSizes`，`src/services/settings.ts:31`）：
 * 特小 / 小 / 标准 / 大 / 特大 / 超大。迁移时「特小 / 超大」两档的文案 key 丢了，实现就顺手删了两档，
 * 于是滑块变成了四档下拉（#92）。档位是产品的，不是实现方便与否的问题。
 */
const READING_SIZE_OPTIONS: readonly { readonly value: ReadingFontSize; readonly labelKey: string }[] = [
  { value: 'xsmall', labelKey: 'settingDialogReadingSizeXSmall' },
  { value: 'small', labelKey: 'settingDialogReadingSizeSmall' },
  { value: 'standard', labelKey: 'settingDialogReadingSizeStandard' },
  { value: 'large', labelKey: 'settingDialogReadingSizeLarge' },
  { value: 'xlarge', labelKey: 'settingDialogReadingSizeXLarge' },
  { value: 'xxlarge', labelKey: 'settingDialogReadingSizeXXLarge' },
]

const READING_WEIGHT_OPTIONS: readonly { readonly value: ReadingFontWeight; readonly labelKey: string }[] = [
  { value: 'regular', labelKey: 'settingDialogReadingWeightRegular' },
  { value: 'medium', labelKey: 'settingDialogReadingWeightMedium' },
  { value: 'bold', labelKey: 'settingDialogReadingWeightBold' },
]

const READING_LINE_OPTIONS: readonly { readonly value: ReadingLineHeight; readonly labelKey: string }[] = [
  { value: 'compact', labelKey: 'settingDialogReadingLineCompact' },
  { value: 'standard', labelKey: 'settingDialogReadingLineStandard' },
  { value: 'relaxed', labelKey: 'settingDialogReadingLineRelaxed' },
]

/**
 * 字号面板 —— 旧版 `SettingsDialog.tsx:1922-2030` 的 `.sizePanel` 逐块照搬
 * （`Settings.module.css:1751-1900`）：标题行 + 恢复默认、两口气泡的**即时预览**、六档滑块、
 * 作用范围说明。迁移时这一整块被换成了「四档下拉」：档位少特小/超大两档，预览与恢复默认都没了，
 * 滑块也没了（#92）。产品里它本来就是一个滑块，不是下拉。
 *
 * 预览用的是 `tokens.type.*`（`useTokens()` 已经把阅读设置算进去了，见 `withReading`），
 * 所以拖滑块、换字重、换行高，气泡上的字当场变 —— 与旧版 `.sizePreview { font: var(--dsw-font-markdown-base) }` 同一件事。
 */
/** 液态玻璃宽透镜滑块几何（复刻 liquidglass.onemorethink.dev/docs/slider RangeSlider + physics.ts PRESS omega=16, zeta=0.6） */
const LENS_THUMB_W = 54
const LENS_THUMB_H = 34
const REST_THUMB_W = 34
const REST_THUMB_H = 22
const REST_SCALE_X = REST_THUMB_W / LENS_THUMB_W
const REST_SCALE_Y = REST_THUMB_H / LENS_THUMB_H
const LENS_PRESS_SPRING = { stiffness: 256, damping: 19.2, mass: 1 } as const
const THUMB_SNAP_SPRING = { stiffness: 360, damping: 26, mass: 0.8 } as const

const clampUnit = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

const ReadingSizePanel = (props: {
  readonly t: (key: string) => string
  readonly value: ReadingFontSize
  readonly onChange: (value: ReadingFontSize) => void
}): ReactNode => {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const domHost = isDomHost()
  const reducedMotion = useReducedMotion() === true
  const { t } = props
  const value = props.value
  const onChange = props.onChange
  const steps = READING_SIZE_OPTIONS.length - 1
  const index = Math.max(
    0,
    READING_SIZE_OPTIONS.findIndex((option) => option.value === value),
  )
  const isDefault = value === 'standard'
  const valueText = READING_SIZE_OPTIONS[index] === undefined ? '' : t(READING_SIZE_OPTIONS[index].labelKey)

  const trackRef = useRef<ComponentRef<typeof View> | null>(null)
  const isDraggingRef = useRef(false)
  const valueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  const reducedMotionRef = useRef(reducedMotion)

  useEffect(() => {
    valueRef.current = value
    onChangeRef.current = onChange
    reducedMotionRef.current = reducedMotion
  }, [onChange, reducedMotion, value])

  // 原生 UI 线程驱动：全程零 React setState / 零 Yoga 宽高重排 / 零 JS 捕获桥接
  const trackWidthSV = useSharedValue(0)
  const thumbRatioSV = useSharedValue(index / steps)
  const pressSV = useSharedValue(0)
  const stretchSV = useSharedValue(0)
  const draggingSV = useSharedValue(0)
  const grabOffsetSV = useSharedValue(0)
  const reducedMotionSV = useSharedValue(reducedMotion ? 1 : 0)

  useEffect(() => {
    reducedMotionSV.value = reducedMotion ? 1 : 0
  }, [reducedMotion, reducedMotionSV])

  useEffect(() => {
    if (!isDraggingRef.current) {
      const targetRatio = index / steps
      thumbRatioSV.value = reducedMotion ? targetRatio : withSpring(targetRatio, THUMB_SNAP_SPRING)
    }
  }, [index, reducedMotion, steps, thumbRatioSV])

  const notifyDragStart = useCallback(() => {
    isDraggingRef.current = true
  }, [])

  const previewSlotWhileDragging = useCallback(
    (ratio: number) => {
      const clamped = clampUnit(ratio)
      const snappedIndex = Math.round(clamped * steps)
      const next = READING_SIZE_OPTIONS[snappedIndex]
      if (next !== undefined && next.value !== valueRef.current) {
        valueRef.current = next.value
        onChangeRef.current(next.value)
      }
    },
    [steps],
  )

  const commitSlotAtRatio = useCallback(
    (ratio: number) => {
      isDraggingRef.current = false
      const clamped = clampUnit(ratio)
      const snappedIndex = Math.round(clamped * steps)
      const snappedRatio = snappedIndex / steps
      thumbRatioSV.value = reducedMotionRef.current
        ? snappedRatio
        : withSpring(snappedRatio, THUMB_SNAP_SPRING)
      const next = READING_SIZE_OPTIONS[snappedIndex]
      if (next !== undefined && next.value !== valueRef.current) {
        valueRef.current = next.value
        onChangeRef.current(next.value)
      }
    },
    [steps, thumbRatioSV],
  )

  const restHalfWidth = isLiquidGlass ? REST_THUMB_W / 2 : SIZE_THUMB / 2

  const sliderGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .minPointers(1)
      .maxPointers(1)
      .activeOffsetX([-3, 3])
      .failOffsetY([-10, 10])
      .onBegin((e) => {
        'worklet'
        const w = trackWidthSV.value
        if (w <= 0) return
        const span = Math.max(1, w - 2 * restHalfWidth)
        const cx = restHalfWidth + thumbRatioSV.value * span
        if (Math.abs(e.x - cx) <= 28) {
          grabOffsetSV.value = e.x - cx
          pressSV.value = reducedMotionSV.value ? 1 : withSpring(1, LENS_PRESS_SPRING)
        } else {
          grabOffsetSV.value = 0
        }
      })
      .onStart((e) => {
        'worklet'
        draggingSV.value = 1
        pressSV.value = reducedMotionSV.value ? 1 : withSpring(1, LENS_PRESS_SPRING)
        runOnJS(notifyDragStart)()
        const w = trackWidthSV.value
        if (w <= 0) return
        const span = Math.max(1, w - 2 * restHalfWidth)
        const next = Math.min(1, Math.max(0, (e.x - grabOffsetSV.value - restHalfWidth) / span))
        thumbRatioSV.value = next
        runOnJS(previewSlotWhileDragging)(next)
      })
      .onUpdate((e) => {
        'worklet'
        const w = trackWidthSV.value
        if (w <= 0) return
        const span = Math.max(1, w - 2 * restHalfWidth)
        const next = Math.min(1, Math.max(0, (e.x - grabOffsetSV.value - restHalfWidth) / span))
        thumbRatioSV.value = next
        if (!reducedMotionSV.value) {
          stretchSV.value = Math.min(0.075, Math.abs(e.velocityX) * 0.000045)
        }
        runOnJS(previewSlotWhileDragging)(next)
      })
      .onFinalize(() => {
        'worklet'
        const wasDragging = draggingSV.value === 1
        draggingSV.value = 0
        grabOffsetSV.value = 0
        const immediate = reducedMotionSV.value === 1
        pressSV.value = immediate ? 0 : withSpring(0, LENS_PRESS_SPRING)
        stretchSV.value = immediate ? 0 : withSpring(0, LENS_PRESS_SPRING)
        if (wasDragging) {
          runOnJS(commitSlotAtRatio)(thumbRatioSV.value)
        }
      })

    const tap = Gesture.Tap()
      .maxDuration(350)
      .maxDistance(10)
      .onEnd((e, success) => {
        'worklet'
        const immediate = reducedMotionSV.value === 1
        pressSV.value = immediate ? 0 : withSpring(0, LENS_PRESS_SPRING)
        stretchSV.value = immediate ? 0 : withSpring(0, LENS_PRESS_SPRING)
        if (!success) return
        const w = trackWidthSV.value
        if (w <= 0) return
        const span = Math.max(1, w - 2 * restHalfWidth)
        const target = Math.min(1, Math.max(0, (e.x - restHalfWidth) / span))
        runOnJS(commitSlotAtRatio)(target)
      })

    return Gesture.Exclusive(pan, tap)
  }, [
    commitSlotAtRatio,
    draggingSV,
    grabOffsetSV,
    notifyDragStart,
    pressSV,
    previewSlotWhileDragging,
    reducedMotionSV,
    restHalfWidth,
    stretchSV,
    thumbRatioSV,
    trackWidthSV,
  ])

  const trackAnimStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scaleY: 1 + 0.14 * pressSV.value }],
    }
  }, [pressSV])

  const fillAnimStyle = useAnimatedStyle(() => {
    'worklet'
    const w = trackWidthSV.value
    const r = thumbRatioSV.value
    if (w <= 0 || r <= 0.001) {
      return { opacity: 0, transform: [{ translateX: -9999 }] }
    }
    const pc = pressSV.value < 0 ? 0 : pressSV.value > 1 ? 1 : pressSV.value
    const lensHx = REST_THUMB_W / 2 + (LENS_THUMB_W / 2 - REST_THUMB_W / 2) * pc
    const inset = lensHx * (1 - 0.44 * pc)
    const cx = inset + r * Math.max(0, w - 2 * inset)
    const fillEnd = Math.min(w, Math.max(11, cx + r * r * (w - cx) * pc))
    return {
      opacity: 1,
      transform: [{ translateX: fillEnd - w }],
    }
  }, [pressSV, thumbRatioSV, trackWidthSV])

  const liquidThumbAnimStyle = useAnimatedStyle(() => {
    'worklet'
    const w = trackWidthSV.value
    const r = thumbRatioSV.value
    const p = pressSV.value
    const pc = p < 0 ? 0 : p > 1 ? 1 : p
    const s = stretchSV.value
    const lensHx = REST_THUMB_W / 2 + (LENS_THUMB_W / 2 - REST_THUMB_W / 2) * pc
    const inset = lensHx * (1 - 0.44 * pc)
    const cx = w <= 0 ? 0 : inset + r * Math.max(0, w - 2 * inset)
    const baseScaleX = REST_SCALE_X + (1 - REST_SCALE_X) * p
    const baseScaleY = REST_SCALE_Y + (1 - REST_SCALE_Y) * p
    const scaleX = baseScaleX * (1 + s)
    const scaleY = baseScaleY * (1 - s * 0.45)
    return {
      opacity: w <= 0 ? 0 : 1,
      transform: [
        { translateX: cx - LENS_THUMB_W / 2 },
        { scaleX },
        { scaleY },
      ],
    }
  }, [pressSV, stretchSV, thumbRatioSV, trackWidthSV])

  const frostPillAnimStyle = useAnimatedStyle(() => {
    'worklet'
    // restFrost = 1 -> 按住时褪去白霜，化为清透折射液态玻璃透镜，直接透出底层轨道与刻度
    return {
      opacity: Math.max(0, 1 - 0.98 * pressSV.value),
    }
  }, [pressSV])

  const lensOpticsAnimStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      opacity: Math.min(1, Math.max(0, pressSV.value)),
    }
  }, [pressSV])

  const classicThumbAnimStyle = useAnimatedStyle(() => {
    'worklet'
    const w = trackWidthSV.value
    const half = SIZE_THUMB / 2
    const cx = w <= 0 ? 0 : half + thumbRatioSV.value * Math.max(0, w - SIZE_THUMB)
    return {
      opacity: w <= 0 ? 0 : 1,
      transform: [{ translateX: cx - half }],
    }
  }, [thumbRatioSV, trackWidthSV])

  const webLensBackdrop = domHost && isLiquidGlass
    ? ({
        backdropFilter: 'blur(2px) saturate(140%) contrast(106%)',
        WebkitBackdropFilter: 'blur(2px) saturate(140%) contrast(106%)',
      } as const)
    : null

  return (
    <View testID={testId('settings', 'readingFontSize')} style={styles.sizePanel}>
      <View style={styles.sizeHeading}>
        <RNText style={[styles.sizeHeadingText, { color: tokens.color.text }]}>
          {t('settingDialogReadingFontSize')}
        </RNText>
        <Pressable
          testID={testId('settings', 'readingFontSizeReset')}
          accessibilityRole="button"
          accessibilityState={{ disabled: isDefault }}
          disabled={isDefault}
          onPress={() => {
            onChange('standard')
          }}
          style={styles.sizeReset}
        >
          <IconRefreshOutline16 size={14} color={isDefault ? tokens.color.textMuted : (isLiquidGlass ? tokens.color.text : tokens.color.brandText)} />
          <RNText style={[styles.sizeResetText, { color: isDefault ? tokens.color.groupTitle : (isLiquidGlass ? tokens.color.text : tokens.color.brandText) }]}>
            {t('settingDialogReadingReset')}
          </RNText>
        </Pressable>
      </View>

      <View style={styles.sizePreview}>
        <View
          style={[
            styles.sizePreviewBubble,
            styles.sizePreviewMine,
            isLiquidGlass
              ? [
                  {
                    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.115)' : 'rgba(0, 0, 0, 0.058)',
                  },
                  liquidGlassRimStyle(isDark, 'control'),
                ]
              : { backgroundColor: tokens.color.accent },
          ]}
        >
          <RNText
            style={[
              tokens.type.body,
              { color: isLiquidGlass ? tokens.color.text : tokens.color.onAccent },
            ]}
          >
            {t('settingDialogReadingSample')}
          </RNText>
        </View>
        <View
          style={[
            styles.sizePreviewBubble,
            isLiquidGlass
              ? [
                  {
                    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.052)' : 'rgba(255, 255, 255, 0.90)',
                  },
                  liquidGlassRimStyle(isDark, 'card'),
                ]
              : { backgroundColor: tokens.color.interactiveHover },
          ]}
        >
          <RNText style={[tokens.type.body, { color: tokens.color.text }]}>
            {t('settingDialogReadingSampleReply')}
          </RNText>
        </View>
      </View>

      <View style={styles.sizeControl}>
        <RNText style={[styles.sizeControlEnd, { color: tokens.color.textSecondary }]}>
          {t('settingDialogReadingSizeSmall')}
        </RNText>
        <GestureDetector gesture={sliderGesture}>
          <View
            collapsable={false}
            testID={testId('settings', 'readingFontSizeSlider')}
            accessibilityRole="adjustable"
            accessibilityLabel={t('settingDialogReadingFontSize')}
            accessibilityValue={{ min: 0, max: steps, now: index, text: valueText }}
            aria-valuemin={0}
            aria-valuemax={steps}
            aria-valuenow={index}
            aria-valuetext={valueText}
            onAccessibilityAction={(event) => {
              const action = event.nativeEvent.actionName
              if (action === 'increment' && index < steps) {
                onChange(READING_SIZE_OPTIONS[index + 1].value)
              }
              if (action === 'decrement' && index > 0) {
                onChange(READING_SIZE_OPTIONS[index - 1].value)
              }
            }}
            accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
            ref={trackRef}
            onLayout={(event) => {
              const layoutW = event.nativeEvent.layout.width
              if (layoutW > 0) {
                trackWidthSV.value = layoutW
              }
            }}
            style={styles.sizeTrack}
          >
            {/* 六档无障碍/测试命中槽置于底层（pointerEvents="none" 避免截断原生 GestureDetector 触控链路） */}
            <View pointerEvents="none" style={styles.sizeHitRow}>
              {READING_SIZE_OPTIONS.map((option) => (
                <Pressable
                  key={option.value}
                  testID={testId('settings', `readingFontSizeStep${option.value}`)}
                  accessibilityRole="button"
                  accessibilityLabel={t(option.labelKey)}
                  accessibilityState={{ selected: option.value === value }}
                  onPress={() => {
                    onChange(option.value)
                  }}
                  style={styles.sizeHit}
                />
              ))}
            </View>
            <Animated.View
              pointerEvents="none"
              style={[
                styles.sizeTicks,
                {
                  height: isLiquidGlass ? 11 : 10,
                  overflow: 'hidden',
                  backgroundColor: isLiquidGlass
                    ? (isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.08)')
                    : tokens.color.interactiveHover,
                },
                isLiquidGlass ? trackAnimStyle : null,
              ]}
            >
              {isLiquidGlass ? (
                <Animated.View
                  pointerEvents="none"
                  style={[
                    {
                      position: 'absolute',
                      left: 0,
                      right: 0,
                      top: 0,
                      bottom: 0,
                      borderRadius: 999,
                      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.74)' : 'rgba(24, 24, 27, 0.62)',
                    },
                    fillAnimStyle,
                  ]}
                />
              ) : null}
              {READING_SIZE_OPTIONS.map((option) => (
                <View
                  key={option.value}
                  style={[
                    styles.sizeTick,
                    {
                      backgroundColor: isLiquidGlass
                        ? (isDark ? 'rgba(255, 255, 255, 0.34)' : 'rgba(0, 0, 0, 0.24)')
                        : tokens.color.textMuted,
                    },
                  ]}
                />
              ))}
            </Animated.View>
            {isLiquidGlass ? (
              <Animated.View
                pointerEvents="none"
                style={[
                  {
                    position: 'absolute',
                    left: 0,
                    top: (44 - LENS_THUMB_H) / 2,
                    width: LENS_THUMB_W,
                    height: LENS_THUMB_H,
                    borderRadius: LENS_THUMB_H / 2,
                    overflow: 'hidden',
                    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(255, 255, 255, 0.16)',
                    borderWidth: 1.2,
                    borderColor: isDark ? 'rgba(255, 255, 255, 0.48)' : 'rgba(0, 0, 0, 0.10)',
                    boxShadow: domHost
                      ? (isDark
                          ? `0 6px 18px rgba(0, 0, 0, 0.40), ${liquidGlassInsetRimShadow(true, 'active')}`
                          : `0 5px 14px rgba(0, 0, 0, 0.14), ${liquidGlassInsetRimShadow(false, 'active')}`)
                      : liquidGlassInsetRimShadow(isDark, 'active'),
                  },
                  webLensBackdrop,
                  liquidThumbAnimStyle,
                ]}
              >
                {/* 按住展开时显现的透镜边缘高光弧与底部焦散反光（中心清透无遮挡，真实透出底层轨道与刻度点） */}
                <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, lensOpticsAnimStyle]}>
                  <View
                    style={{
                      position: 'absolute',
                      top: 2,
                      left: 8,
                      right: 8,
                      height: 5,
                      borderRadius: 999,
                      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(255, 255, 255, 0.78)',
                    }}
                  />
                  <View
                    style={{
                      position: 'absolute',
                      bottom: 2,
                      left: 10,
                      right: 10,
                      height: 3,
                      borderRadius: 999,
                      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(255, 255, 255, 0.56)',
                    }}
                  />
                </Animated.View>
                {/* 常态平坦珍珠白胶囊（restFrost = 1）：静止为纯净珍珠白胶囊，按住时平滑消融为清透折射玻璃 */}
                <Animated.View
                  pointerEvents="none"
                  style={[
                    StyleSheet.absoluteFill,
                    {
                      borderRadius: LENS_THUMB_H / 2,
                      backgroundColor: isDark ? '#F4F5F7' : '#FFFFFF',
                    },
                    frostPillAnimStyle,
                  ]}
                />
              </Animated.View>
            ) : (
              <Animated.View
                pointerEvents="none"
                style={[styles.sizeThumb, { left: 0 }, classicThumbAnimStyle]}
              />
            )}
          </View>
        </GestureDetector>
        <RNText style={[styles.sizeControlEndBig, { color: tokens.color.textSecondary }]}>
          {t('settingDialogReadingSizeLarge')}
        </RNText>
      </View>

      <RNText style={[styles.sizeHint, { color: tokens.color.groupTitle }]}>
        {t('settingDialogReadingGroupLabel')}
      </RNText>
    </View>
  )
}

/** 经典主题滑块圆钮直径（旧版 `::-webkit-slider-thumb` 30×30） */
const SIZE_THUMB = 30

/**
 * 「外观 → 默认背景」——逐块对齐基准 2.0.2 `git show 92b87a24:src/components/settings/ChatBackgroundField.tsx`：
 *
 *   · **位置**：基准把它挂在外观页（`SettingsDialog.tsx` 的 `page === 'appearance'` 分支：
 *     `ThemeSetting` + `ChatBackgroundField` + `ReadingSettings`），所以这里留在外观页不动；
 *     「数据管理页」是 1.x（`823a141`）的位置，不是 2.0.2 的。
 *   · **命名与语义**：基准这一单自己把「聊天背景」改名成「默认背景」，并把语义收窄成
 *     「新会话 / 没有单独设置过的会话用它」（`ChatBackgroundField.tsx` 顶部注释「本单改名」），
 *     所以标题 / 说明 / 按会话语义三样都**照基准保留**，不回退成 1.x 的写法。
 *   · **能力**：Web 仍走现有 IndexedDB；原生由活动工作区提供同一张默认背景的读写能力。
 *   · **清除保留就地二次确认**（基准同一处 `confirming` 状态：说明位换成
 *     `settingsChatBackgroundClearConfirm`，两颗按钮换成「取消 / 确定」），不新增二级页。
 */
const ChatBackgroundField = ({ t }: { readonly t: (key: string) => string }): ReactNode => {
  const tokens = useTokens()
  const { url, workspace, web, writable } = useDefaultChatBackground()
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [status, setStatus] = useState<{ readonly key: string; readonly error?: boolean } | null>(null)

  const current = useRef({ workspace, writable })
  current.current = { workspace, writable }
  useEffect(() => {
    setConfirming(false)
    setStatus(null)
  }, [workspace])

  const upload = async (): Promise<void> => {
    if (!writable) return
    setBusy(true)
    setStatus(null)
    setConfirming(false)
    try {
      const picked = await pickBackgroundImage(web)
      if (picked === null) return // cancellation is not an error
      await applyChatBackground(picked, workspace, () => current.current.workspace === workspace && current.current.writable)
      if (current.current.workspace === workspace) setStatus({ key: 'settingsChatBackgroundSaved' })
    } catch {
      if (current.current.workspace === workspace) setStatus({ key: 'settingsChatBackgroundFailed', error: true })
    } finally {
      setBusy(false)
    }
  }

  const clear = async (): Promise<void> => {
    if (!writable) return
    setBusy(true)
    try {
      await removeChatBackground(workspace, () => current.current.workspace === workspace && current.current.writable)
      if (current.current.workspace === workspace) setStatus({ key: 'settingsChatBackgroundCleared' })
    } catch {
      if (current.current.workspace === workspace) setStatus({ key: 'settingsChatBackgroundFailed', error: true })
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  const hint = confirming
    ? t('settingsChatBackgroundClearConfirm')
    : status === null
      ? t('settingsChatBackgroundDescription')
      : t(status.key)

  return (
    <View style={styles.block}>
      <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>{t('settingsChatBackground')}</RNText>
      <SectionNote inset={false}>{hint}</SectionNote>
      <View style={styles.backgroundActions}>
        {/* 有图才画缩略图，且在按钮行里、按钮左侧（基准 `.backgroundAction` 的第一个子节点，44×44 / 圆角 10）；
            没图不占位 */}
        {url === null ? null : (
          <Image
            testID={testId('settings', 'backgroundPreview')}
            accessibilityRole="image"
            accessibilityLabel={t('settingsChatBackground')}
            source={{ uri: url }}
            resizeMode="cover"
            style={styles.backgroundPreview}
          />
        )}
        {confirming ? (
          <>
            <Button
              testID={testId('settings', 'backgroundCancel')}
              label={t('cancel')}
              variant="secondary"
              size="m"
              disabled={busy}
              onPress={() => {
                setConfirming(false)
              }}
            />
            <Button
              testID={testId('settings', 'backgroundConfirm')}
              label={t('confirm')}
              variant="danger"
              size="m"
              disabled={busy || !writable}
              onPress={() => void clear()}
            />
          </>
        ) : (
          <>
            <Button
              testID={testId('settings', 'backgroundUpload')}
              label={t('settingsChatBackgroundUpload')}
              variant="secondary"
              size="m"
              disabled={busy || !writable}
              onPress={() => void upload()}
            />
            <Button
              testID={testId('settings', 'backgroundClear')}
              label={t('settingsChatBackgroundClear')}
              variant="secondary"
              size="m"
              // 没有背景图时清除无意义（基准 `disabled={busy || !url}`）
              disabled={busy || !writable || url === null}
              onPress={() => {
                setStatus(null)
                setConfirming(true)
              }}
            />
          </>
        )}
      </View>
    </View>
  )
}

export function SettingsAppearancePage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const selectedCardSheen = useGlassControlSheen(tokens.scheme === 'dark', 'tinted')
  const { t } = props
  const prefs = usePreferenceSettings()
  const view = props.view
  const themeRow = view.preferenceRows.find((row) => row.id === 'theme') ?? null
  const currentTheme: ThemePreference | null =
    themeRow === null
      ? null
      : themeRow.valueKey === 'settings.preference.theme.light'
        ? 'light'
        : themeRow.valueKey === 'settings.preference.theme.dark'
          ? 'dark'
          : 'system'

  const optionCardColors = (selected: boolean) =>
    isLiquidGlass
      ? {
          position: 'relative' as const,
          overflow: 'hidden' as const,
          borderRadius: 18,
          backgroundColor: selected
            ? (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.082)')
            : (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.055)' : 'rgba(0, 0, 0, 0.035)'),
          ...liquidGlassRimStyle(tokens.scheme === 'dark', selected ? 'active' : 'control'),
        }
      : {
          backgroundColor: selected ? tokens.color.selectorFill : tokens.color.bgElevated,
          borderColor: selected ? tokens.color.selectorFill : tokens.color.border,
        }

  return (
    <SettingsGroup last>
      {/* 主题：界面视觉主题（默认经典 / 液态玻璃）+ 色板档位（浅色 / 深色 / 跟随系统） */}
      <View style={styles.blockTop}>
        <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>
          {t('avatarMenuSettingsDialogThemeItemLabel')}
        </RNText>
      </View>
      <View style={[styles.themeGrid, { marginBottom: 12 }]}>
        {UI_THEME_OPTIONS.map((option) => {
          const selected = prefs.uiTheme === option.uiTheme
          const isGlassCard = option.uiTheme === 'liquid-glass'
          return (
            <Pressable
              key={option.uiTheme}
              testID={testId('settings', option.testIdSuffix)}
              accessibilityRole="radio"
              unstable_pressDelay={55}
              accessibilityState={{ checked: selected }}
              aria-checked={selected}
              onPress={() => prefs.setUiTheme(option.uiTheme)}
              style={({ pressed }) => [
                styles.themeOption,
                {
                  ...optionCardColors(selected),
                  opacity: pressed ? 0.85 : 1,
                  transform: isLiquidGlass ? [{ scale: pressed ? 0.98 : 1 }] : undefined,
                },
              ]}
            >
              {isLiquidGlass && selected ? selectedCardSheen : null}
              <View
                pointerEvents="none"
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: isGlassCard ? 12 : 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: isLiquidGlass
                    ? (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.06)')
                    : tokens.color.inputFill,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: isLiquidGlass
                    ? (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.18)' : 'rgba(0, 0, 0, 0.10)')
                    : tokens.color.border,
                }}
              >
                <View
                  style={{
                    width: isGlassCard ? 10 : 12,
                    height: isGlassCard ? 10 : 8,
                    borderRadius: isGlassCard ? 5 : 2,
                    backgroundColor: isLiquidGlass
                      ? (selected ? tokens.color.text : tokens.color.textMuted)
                      : (selected ? tokens.color.accent : tokens.color.textMuted),
                    opacity: selected ? 0.92 : 0.65,
                  }}
                />
              </View>
              <RNText
                numberOfLines={1}
                style={[
                  styles.themeOptionLabel,
                  {
                    color: tokens.color.text,
                    fontWeight: isLiquidGlass && selected ? '600' : '500',
                  },
                ]}
              >
                {t(option.labelKey)}
              </RNText>
            </Pressable>
          )
        })}
      </View>
      <View style={styles.themeGrid}>
        {THEME_OPTIONS.map((option) => {
          const selected = currentTheme === option.pref
          const Icon = option.Icon
          return (
            <Pressable
              key={option.pref}
              testID={testId('settings', option.testIdSuffix)}
              accessibilityRole="radio"
              unstable_pressDelay={55}
              accessibilityState={{ checked: selected }}
              aria-checked={selected}
              onPress={() => props.onSelectTheme(option.pref)}
              style={({ pressed }) => [
                styles.themeOption,
                option.pref === 'system' ? styles.themeOptionWide : null,
                {
                  ...optionCardColors(selected),
                  opacity: pressed ? 0.85 : 1,
                  transform: isLiquidGlass ? [{ scale: pressed ? 0.98 : 1 }] : undefined,
                },
              ]}
            >
              {isLiquidGlass && selected ? selectedCardSheen : null}
              <Icon
                size={20}
                color={tokens.color.text}
              />
              <RNText
                numberOfLines={1}
                style={[
                  styles.themeOptionLabel,
                  {
                    color: tokens.color.text,
                    fontWeight: isLiquidGlass && selected ? '600' : '500',
                  },
                ]}
              >
                {t(option.labelKey)}
              </RNText>
            </Pressable>
          )
        })}
      </View>

      <CardDivider inset={0} />

      {/* 默认背景 */}
      <ChatBackgroundField t={t} />

      <CardDivider inset={0} />

      {/* 字体：字号滑块 + 字重/行高两个 Select。
          旧版 `SettingsDialog.tsx:1922-2030` 的 `ReadingSettings`：字号是**六档滑块**
          （特小/小/标准/大/特大/超大，`reading.css` 六块 token 一一对应），字重三档、行高三档是 Select。
          三档都用 `usePreferenceSettings`，写进共享设置 store（落盘）+ `readingPreference`
          （驱动 `useTokens` 的消息区字号），所以选完立刻生效、且刷新后保持。 */}
      <View style={styles.block}>
        <RNText style={[styles.blockSubtitle, { color: tokens.color.groupTitle }]}>{t('settingsRowFont')}</RNText>
      </View>
      <ReadingSizePanel t={t} value={prefs.readingFontSize} onChange={prefs.setReadingFontSize} />
      <SettingsRow
        testID={testId('settings', 'readingFontWeight')}
        dividerBefore
        label={t('settingDialogReadingFontWeight')}
        valueNode={
          <Select<ReadingFontWeight>
            testID={testId('settings', 'readingFontWeightSelect')}
            accessibilityLabel={t('settingDialogReadingFontWeight')}
            value={prefs.readingFontWeight}
            options={READING_WEIGHT_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
            onChange={prefs.setReadingFontWeight}
          />
        }
      />
      <SettingsRow
        testID={testId('settings', 'readingLineHeight')}
        dividerBefore
        label={t('settingDialogReadingLineHeight')}
        valueNode={
          <Select<ReadingLineHeight>
            testID={testId('settings', 'readingLineHeightSelect')}
            accessibilityLabel={t('settingDialogReadingLineHeight')}
            value={prefs.readingLineHeight}
            options={READING_LINE_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
            onChange={prefs.setReadingLineHeight}
          />
        }
      />
    </SettingsGroup>
  )
}

/* ── 子页：通用 ───────────────────────────────────────────────────────────── */

export function SettingsGeneralPage(props: SettingsScreenProps): ReactNode {
  const { t } = props
  const prefs = usePreferenceSettings()

  return (
    <>
      <SettingsGroup>
        {/* 语言：旧版 `SettingsDialog.tsx:376-399` 的 `LocaleSetting` —— 两档 Select，
            写的是 `setLocale`，而 `root src/i18n` 的 `translateUntrusted()` 读的就是这份 `locale`
            （`src/i18n/index.ts:157`），所以选 English 界面**立刻**变英文，不需要重启。
            以前这里是「简体中文」只读胶囊 +「本版只有中文档」的注释 —— English 那档就是这么丢的。 */}
        <SettingsRow
          testID={testId('settings', 'generalLanguage')}
          label={t('settingsLocalePreference')}
          valueNode={
            <Select<Locale>
              testID={testId('settings', 'generalLanguageSelect')}
              accessibilityLabel={t('settingsLocalePreference')}
              value={prefs.locale}
              options={LOCALE_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey), lang: option.lang }))}
              onChange={prefs.setLocale}
            />
          }
        />

        {/* 思考过程：旧版 `ThinkingDisplaySetting` —— 三档（折叠 / 展开 / 不显示）+ 同一句说明。
            之前那句「内核里没有这份偏好」是错的：偏好就在共享 store 的 `thinkingDisplay` 里。 */}
        <SettingsRow
          testID={testId('settings', 'generalThinking')}
          dividerBefore
          label={t('settingDialogThinkingDisplayLabel')}
          detail={t('settingDialogThinkingDisplayDescription')}
          stacked
          valueNode={
            <Select<ThinkingDisplay>
              testID={testId('settings', 'generalThinkingSelect')}
              accessibilityLabel={t('settingDialogThinkingDisplayLabel')}
              value={prefs.thinkingDisplay}
              options={THINKING_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
              onChange={prefs.setThinkingDisplay}
            />
          }
        />

        {/* 回车键行为：桌面三档，手机原生仅展示适配软键盘的两档（默认回车换行） */}
        <SettingsRow
          testID={testId('settings', 'generalEnter')}
          dividerBefore
          label={t('settingDialogEnterKeyMode')}
          detail={t(isNativeRuntime() ? 'settingDialogEnterKeyModeMobileDescription' : 'settingDialogEnterKeyModeDescription')}
          stacked
          valueNode={
            <Select<EnterKeyMode>
              testID={testId('settings', 'generalEnterSelect')}
              accessibilityLabel={t('settingDialogEnterKeyMode')}
              value={isNativeRuntime() && prefs.enterKeyMode === 'modifier-send' ? 'button-only' : prefs.enterKeyMode}
              options={(isNativeRuntime() ? MOBILE_ENTER_KEY_OPTIONS : ENTER_KEY_OPTIONS).map((option) => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
              onChange={prefs.setEnterKeyMode}
            />
          }
        />
      </SettingsGroup>

      {/*
       * 页尾那个「应用更新」组已删除（#144 验收第 6 条）。
       *
       * 基准「通用」页只有三行（`SettingsDialog.tsx:475-483`：语言 / 思考过程 / 回车键行为），
       * 页尾**没有**第二组；基准的应用更新是独立的一页（`SettingsDialog.tsx:496-503`
       * 的 `page === 'update'`，内容为 `AppUpdateField` / `AppVersionField`）。
       * 当前这一组在同一页里既当组标题、又当字段标题（`settingDialogAppUpdate` 出现两次），
       * 且字段本身没接线时只剩一个空卡片，属未经授权新增，按基准删掉。
       */}
    </>
  )
}

/* ── 子页：语音 ───────────────────────────────────────────────────────────── */

export function SettingsVoicePage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const { t } = props
  const prefs = usePreferenceSettings()

  return (
    <SettingsGroup last>
      {/* 朗读音色：旧版 `SettingsDialog.tsx:441-462` 的 `TtsVoiceSetting` —— 两档
          （stella 海星（女声）/ tide 暗潮（男声）），写共享 store 的 `ttsVoice`。
          以前这行右值恒为空 +「本版未接入语音朗读引擎」——音色偏好本来就在 store 里，
          引擎未接入与「选哪个音色」是两件事，不该把选项一起删掉。 */}
      <SettingsRow
        testID={testId('settings', 'voiceName')}
        icon={renderRowIcon(IconMicOutline16, tokens)}
        label={t('settingsTtsVoice')}
        valueNode={
          <Select<TtsVoice>
            testID={testId('settings', 'voiceNameSelect')}
            accessibilityLabel={t('settingsTtsVoice')}
            value={prefs.ttsVoice}
            options={VOICE_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
            onChange={prefs.setTtsVoice}
          />
        }
      />
    </SettingsGroup>
  )
}

/* ── 子页：应用更新 ───────────────────────────────────────────────────────── */

/**
 * 「应用更新」二级页（基准 `SettingsDialog.tsx:496-503` 的 `page === 'update'`）。
 *
 * 基准形状：**独立二级页**，一张卡里按 `isAndroidUpdate()` 二选一 ——
 *   · Android（APK）→ `AppUpdateField`：版本号 + 「检查更新」；
 *   · 其他平台（含 Web）→ `AppVersionField`：**只显示版本号，不渲染检查更新**
 *     （网页版永远是最新构建，给个检查按钮只会换来「查到了但装不了」）。
 *
 * `AppUpdateField` 与 `AppVersionField` 在本仓库合成了一个组件
 * （`@jingluo/ui-native/update`）：`onCheck` 不传 = 不渲染按钮，正好是 `AppVersionField` 的形态。
 * 所以这里只差一条 —— 非 Android 不传 `onCheck`。
 *
 * 检查更新的数据（`appUpdate`）由装配层给；没接线时**不画假按钮**，字段下如实写一句原因。
 */

/**
 * 「应用更新」这一格该说什么：读**端口自报的能力**，不猜平台、不写死「更新已停用」。
 *
 * 能力真源是装配容器的 `adapterCapabilities.appUpdate`（逐项来自各实现的 `capability()`，
 * 见 `apps/mobile/src/shell/composeRoot.ts` 的 `PlatformCapabilityReport`）。三档语义
 * （`packages/contracts/src/capability.ts`）在这里的落法：
 *   · `available` → 有真入口才给按钮。本页拿不到可点的检查入口时如实说"入口没接到本页"，
 *     **不**画一颗点不动的「检查更新」；
 *   · `degraded`  → 能调但保证变弱，`detail` 有义务展示（`degraded` 不是"静默可接受"）；
 *   · `blocked`   → 必须写「不可用 + 原因」。
 * 拿不到容器（独立挂载 / 装配未完成）= **未知**，返回 null 让调用方落回既有文案 ——
 * 不把"不知道"讲死成"不支持"。
 */
const useAppUpdateCapability = (): Capability | null => {
  const container = ((): RootContainer | null => {
    try {
      return useShellRuntime().container
    } catch {
      // 没有 `ShellRuntimeProvider`：这一屏拿不到能力事实，按"未知"处理（不是 blocked）。
      return null
    }
  })()
  if (container === null) {
    return null
  }
  const capabilities = container.adapterCapabilities as { readonly appUpdate?: Capability } | undefined
  return capabilities?.appUpdate ?? null
}

/**
 * 没有可点的「检查更新」时那一句（`SettingsUpdatePage` 的 `updateNotWired` 块）。
 *
 * 返回 `null` = 能力未知，由调用方落回「缺少 appUpdate 端口」的既有文案（那是 current 真实状态）。
 * 其余三档各说各的：blocked 说原因，degraded 说弱在哪，available 说入口没接到本页。
 *
 * A2-Settings：这三档原先是中文字面量，英文界面会露中文；现在全部走 `src/i18n`。
 * 端口给的 `detail` 可能为空 —— 空的时候用不带 `{detail}` 的那条，避免出现
 * 「检查更新不可用：」这种只有冒号的句子。
 */
const appUpdateCapabilityNote = (
  capability: Capability | null,
  t: (key: string, params?: Readonly<Record<string, string | number>>) => string
): string | null => {
  if (capability === null) {
    return null
  }
  const detail = capability.detail.trim()
  if (capability.status === 'blocked') {
    return detail === '' ? t('settingsUpdateBlocked') : t('settingsUpdateBlockedDetail', { detail })
  }
  if (capability.status === 'degraded') {
    return detail === '' ? t('settingsUpdateDegraded') : t('settingsUpdateDegradedDetail', { detail })
  }
  return detail === '' ? t('settingsUpdateNoEntry') : t('settingsUpdateNoEntryDetail', { detail })
}

export function SettingsUpdatePage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const { t } = props
  /**
   * 端口自报的能力（`blocked` 必须显示原因、`degraded` 必须展示 detail）。
   * 与 `props.appUpdate` 是两件事：前者是"这台机器能不能做这件事"，后者是"这一屏有没有可点的入口"。
   */
  const appUpdateCapability = useAppUpdateCapability()
  /** 只有 Android 才可能有「检查更新」；其余平台一律只读版本（基准 isAndroidUpdate() 的两档） */
  const update = isAndroidUpdate() ? props.appUpdate ?? null : null

  return (
    <SettingsGroup last>
      {isAndroidUpdate() ? (
        <View testID={testId('settings', 'updateField')}>
          <AppUpdateField
            label={t('settingDialogAppUpdate')}
            versionLabel={t('updateDialogLabelCurrent')}
            version={readInstalledVersion()}
            checkLabel={t('settingDialogAppUpdateCheck')}
            onCheck={update === null ? null : update.onCheck}
            busy={update === null ? false : update.busy}
            dialog={update === null ? null : buildUpdateDialogProps(update, t)}
          />
        </View>
      ) : (
        /**
         * 网页 / iOS 档 = 基准 `AppUpdateField.tsx:124-137` 的 `AppVersionField`：一行里左边「应用更新」+
         * 一句「网页版始终是最新版本…」，右边只放版本号（灰字 12/18）；**没有**「当前版本」前缀，
         * 也没有把那句说明拆成行下的第二个单元格（上一版画成两行，还多出一段「当前版本 x」）。
         */
        <View testID={testId('settings', 'updateField')} style={styles.versionRow}>
          <View style={styles.versionText}>
            <RNText style={[styles.versionLabel, { color: tokens.color.text }]}>{t('settingDialogAppUpdate')}</RNText>
            <RNText testID={testId('settings', 'updateWebHint')} selectable style={[styles.versionHint, { color: tokens.color.groupTitle }]}>
              {t('settingDialogAppUpdateWebHint')}
            </RNText>
          </View>
          <RNText selectable style={[styles.versionHint, { color: tokens.color.groupTitle }]}>
            {readInstalledVersion()}
          </RNText>
        </View>
      )}
      {update === null && isAndroidUpdate() ? (
        <View testID={testId('settings', 'updateNotWired')} style={styles.cell}>
          <AppText variant="caption" tone="muted" selectable>
            {appUpdateCapabilityNote(appUpdateCapability, t)
              ?? '本版未接入更新服务（缺少 appUpdate 端口），暂不能检查更新'}
          </AppText>
        </View>
      ) : null}
    </SettingsGroup>
  )
}

/* ── 子页：反馈与日志（+ 存储状态；导入 / 导出已并入「聊天记录与备份」）────────────────────────────────────────────────────────── */

/**
 * 数据管理里那几颗「导入 / 导出 / 反馈」按钮的统一说明：能力没接，按钮置灰但说清原因。
 *
 * #125：原来是中文常量（`DATA_ACTION_HINT = '本版未接入该通道，暂不可用'`），英文界面下
 * 读屏提示仍是中文；现在只留 key，取词跟着 `locale` 走。
 */
const DATA_ACTION_HINT = 'settingsDataActionUnavailable' as const

const ARCHIVE_IMPORT_MODES = ['merge', 'skip', 'replace'] as const
const ARCHIVE_IMPORT_MODE_TEST_IDS: Record<ImportMode, string> = {
  merge: testId('settings', 'importModeMerge'),
  skip: testId('settings', 'importModeSkip'),
  replace: testId('settings', 'importModeReplace'),
}
const ENGLISH_IMPORT_MODE_LABEL: Record<ImportMode, string> = {
  merge: 'Merge matching chats',
  skip: 'Skip existing chats',
  replace: 'Replace matching chats',
}

function ArchiveImportModeDialog({ chinese, title, onSelect }: {
  readonly chinese: boolean
  readonly title: string
  readonly onSelect: (mode: ImportMode | null) => void
}): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const labels = chinese ? IMPORT_MODE_LABEL : ENGLISH_IMPORT_MODE_LABEL
  const cancel = () => onSelect(null)

  return (
    <View
      onAccessibilityEscape={cancel}
      testID={testId('settings', 'importModeDialog')}
      style={[
        { width: '100%', maxWidth: 440, maxHeight: '100%', alignSelf: 'center', overflow: 'hidden' },
        isLiquidGlass
          ? {
              backgroundColor: 'transparent',
              borderWidth: 0,
              borderRadius: 28,
              ...elevationStyle({
                color: isDark ? '#000000' : '#0f172a',
                offsetHeight: 12,
                radius: 30,
                opacity: isDark ? 0.42 : 0.13,
                elevation: 0,
              }),
            }
          : {
              backgroundColor: tokens.color.bgElevated,
              borderWidth: 1,
              borderColor: tokens.color.borderInverted,
              borderRadius: 22,
            },
      ]}
    >
      {isLiquidGlass ? (
        <GlassSurface
          variant="dialog"
          material="regular"
          surfaceScope="modal-window"
          radius={28}
          style={StyleSheet.absoluteFill}
          pointerEvents="none"
        />
      ) : null}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, gap: 12 }}>
        <AppText variant="bodyStrong" accessibilityRole="header">{title}</AppText>
        <AppText variant="caption" tone="secondary">
          {chinese ? '这个备份包里的会话与本机已有会话冲突时怎么处理？' : 'What should happen when a chat in this backup already exists on this device?'}
        </AppText>
        {ARCHIVE_IMPORT_MODES.map((mode) => (
          <Button key={mode} testID={ARCHIVE_IMPORT_MODE_TEST_IDS[mode]} label={labels[mode]} variant="secondary" size="l" fullWidth onPress={() => onSelect(mode)} />
        ))}
        <Button testID={testId('settings', 'importModeCancel')} label={chinese ? '取消' : 'Cancel'} variant="secondary" size="l" fullWidth onPress={cancel} />
      </ScrollView>
    </View>
  )
}

const formatLegacyBackupSize = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }
  if (bytes < 1024) {
    return `${Math.floor(bytes)} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function SettingsDataPage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const { view, t } = props
  /**
   * 导入 / 导出这四颗按钮以前是硬编码 `disabled` —— 能力早就装好了（`features.history`），
   * 只是没人接线，所以整块「点不动」。现在经 `useDataManagement` 走真实链路：
   * 选文件 → 解压 → inspect → plan → commit（写入带 data-protection 保护点）。
   */
  /** 「从链接导入」统一输入框：自动识别 DeepSeek 导出 ZIP 直链与官方分享链接（只在原生端渲染） */
  const [linkText, setLinkText] = useState('')
  const [sharePage, setSharePage] = useState<string | null>(null)
  const shareClearRef = useRef<() => void>(() => {})
  const shareBusyRef = useRef(false)
  const sharePageRef = useRef<string | null>(null)
  const data = useDataManagement({
    onLinkImported: () => setLinkText(''),
    onShareLink: ({ page }) => {
      if (shareBusyRef.current || sharePageRef.current !== null) return
      shareClearRef.current()
      setSharePage(page)
    },
  })
  const share = useShareImport({
    otherBusy: data.busy,
    // 成功后清空输入并刷新会话条数；失败保留链接便于用户修改重试
    onImported: () => {
      setLinkText('')
      data.refreshSessions()
    },
  })
  shareClearRef.current = share.clearStatus
  shareBusyRef.current = share.busy
  sharePageRef.current = sharePage
  const runtime = useShellRuntime()
  const legacyRecovery = runtime.legacyRecovery ?? null
  const [legacyBackups, setLegacyBackups] = useState<
    readonly { readonly name: string; readonly sizeBytes: number; readonly mtimeMs: number }[]
  >([])
  const [legacyActionBusy, setLegacyActionBusy] = useState(false)
  const [legacyActionBanner, setLegacyActionBanner] = useState<{
    readonly tone: 'ok' | 'error' | 'busy'
    readonly text: string
  } | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    if (legacyRecovery === null) {
      setLegacyBackups([])
      return
    }
    let cancelled = false
    void legacyRecovery
      .listLegacyAutoBackups()
      .then((items) => {
        if (!cancelled) {
          setLegacyBackups(items)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLegacyBackups([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [legacyRecovery])
  const anyImportBusy = data.busy || share.busy || sharePage !== null || legacyActionBusy
  const latestLegacyBackup = legacyBackups[0]
  const handleRetryPrimaryRecovery = useCallback(() => {
    if (legacyRecovery === null || anyImportBusy) {
      return
    }
    setLegacyActionBusy(true)
    setLegacyActionBanner(null)
    void legacyRecovery
      .retryPrimaryRecovery()
      .catch((error: unknown) => {
        if (mountedRef.current) {
          const message = error instanceof Error ? error.message : String(error)
          setLegacyActionBanner({ tone: 'error', text: message })
        }
      })
      .finally(() => {
        if (mountedRef.current) {
          setLegacyActionBusy(false)
        }
      })
  }, [anyImportBusy, legacyRecovery])
  const handleExportLegacyBackup = useCallback(() => {
    if (legacyRecovery === null || latestLegacyBackup === undefined || anyImportBusy) {
      return
    }
    setLegacyActionBusy(true)
    setLegacyActionBanner({ tone: 'busy', text: t('legacyAutoBackupExportBusy') })
    void legacyRecovery
      .exportLegacyAutoBackup(latestLegacyBackup.name)
      .then((exported) => {
        if (!mountedRef.current) {
          return
        }
        setLegacyActionBanner({
          tone: 'ok',
          text: exported.shared
            ? t('legacyAutoBackupExportDoneShared', { fileName: exported.fileName })
            : t('legacyAutoBackupExportDoneCached', { fileName: exported.fileName }),
        })
      })
      .catch((error: unknown) => {
        if (mountedRef.current) {
          const message = error instanceof Error ? error.message : String(error)
          setLegacyActionBanner({
            tone: 'error',
            text: t('historyExportFailed', { message }),
          })
        }
      })
      .finally(() => {
        if (mountedRef.current) {
          setLegacyActionBusy(false)
        }
      })
  }, [anyImportBusy, latestLegacyBackup, legacyRecovery, t])
  /** 「数据备份与恢复」六项的端口（F15）；容器没装好就是 null，那六行如实画「读不到」 */
  const dataBackupSurface = useMemo(() => readDataBackupSurface(runtime.container), [runtime.container])
  const chinese = useSettings((state) => state.locale === 'zh-CN')
  useGlassModalBackdropEffect(isLiquidGlass && data.importStage !== null)
  const banner =
    legacyActionBanner ??
    data.status ??
    (share.status === null
      ? null
      : { tone: share.status.error ? ('error' as const) : ('ok' as const), text: t(share.status.key) })
  const writeProgress = data.importStage === 'write' ? data.importWriteProgress : null
  const stageProgress =
    data.importStage === 'write'
      ? (data.importStageProgress ?? data.importWriteProgress)
      : data.importStage === 'download' || data.importStage === 'unzip'
        ? (data.importStageProgress ?? null)
        : null
  const committing =
    data.importStage === 'write' &&
    ((writeProgress !== null && writeProgress.total > 0 && writeProgress.processed >= writeProgress.total) ||
      (data.importStageProgress != null && data.importStageProgress.total > 0 && data.importStageProgress.processed >= data.importStageProgress.total))
  const percent = stageProgress !== null && stageProgress.total > 0
    ? (data.importStage === 'write'
        ? Math.min(99, Math.max(0, Math.floor((stageProgress.processed * 100) / stageProgress.total)))
        : Math.min(100, Math.max(0, Math.floor((stageProgress.processed * 100) / stageProgress.total))))
    : null
  const importModeTitle = chinese ? '选择导入方式' : 'Choose how to import'
  const importLabels = chinese
    ? { read: '等待选择文件或读取 ZIP', download: '正在下载 ZIP', unzip: '正在解压 ZIP', validate: '正在校验导入内容', write: '正在写入会话和附件' }
    : { read: 'Selecting or reading ZIP', download: 'Downloading ZIP', unzip: 'Extracting ZIP', validate: 'Validating import', write: 'Saving chats and attachments' }

  return (
    <>
      {data.importStage === null ? null : (
        <Modal
          transparent
          visible
          aria-label={data.importStage === 'chooseMode' ? importModeTitle : importLabels[data.importStage]}
          onRequestClose={() => {
            if (data.importStage === 'chooseMode') data.selectImportMode(null)
          }}
        >
          <View accessibilityViewIsModal style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: isLiquidGlass ? tokens.color.overlay : 'rgba(0,0,0,0.55)' }}>
            {data.importStage === 'chooseMode' ? (
              <ArchiveImportModeDialog chinese={chinese} title={importModeTitle} onSelect={data.selectImportMode} />
            ) : (
              <View
                style={[
                  { padding: 24, gap: 12, overflow: 'hidden' },
                  isLiquidGlass
                    ? {
                        backgroundColor: 'transparent',
                        borderWidth: 0,
                        borderRadius: 28,
                        ...elevationStyle({
                          color: isDark ? '#000000' : '#0f172a',
                          offsetHeight: 12,
                          radius: 30,
                          opacity: isDark ? 0.42 : 0.13,
                          elevation: 0,
                        }),
                      }
                    : {
                        backgroundColor: tokens.color.bgElevated,
                        borderWidth: 1,
                        borderColor: tokens.color.borderInverted,
                        borderRadius: 22,
                      },
                ]}
              >
                {isLiquidGlass ? (
                  <GlassSurface
                    variant="dialog"
                    material="regular"
                    surfaceScope="modal-window"
                    radius={28}
                    style={StyleSheet.absoluteFill}
                    pointerEvents="none"
                  />
                ) : null}
                <RNText accessibilityLiveRegion="polite" style={{ color: tokens.color.text, fontSize: 16, fontWeight: '600' }}>
                  {committing ? (chinese ? '正在提交导入结果' : 'Committing import') : importLabels[data.importStage]}
                  {percent === null ? '' : ` · ${percent}%`}
                </RNText>
                {percent === null ? null : (
                  <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: percent }}
                    style={{ height: 6, borderRadius: 3, backgroundColor: tokens.color.selectorFill }}>
                    <View style={{ width: `${percent}%`, height: 6, borderRadius: 3, backgroundColor: isLiquidGlass ? tokens.color.text : tokens.color.accent }} />
                  </View>
                )}
              </View>
            )}
          </View>
        </Modal>
      )}
      {banner === null ? null : (
        <View
          testID={testId('settings', 'dataActionStatus')}
          accessibilityLiveRegion="polite"
          style={[
            styles.dataStatus,
            {
              backgroundColor:
                banner.tone === 'ok' || banner.tone === 'busy'
                  ? tokens.color.selectorFill
                  : tokens.color.dangerBg,
            },
          ]}
        >
          <RNText
            selectable
            style={[
              styles.note,
              { color: banner.tone === 'error' ? tokens.color.danger : tokens.color.text },
            ]}
          >
            {banner.text}
          </RNText>
        </View>
      )}
      {/* 存储被阻止 / 版本过新：标题 + 说明 + 「数据没有丢失」。诊断信息，放在数据页最上面 */}
      {view.storage.block === null ? null : (
        <SettingsGroup>
          <View testID={testId('settings', 'storageBlockHint')} style={styles.cell}>
            <AppText variant="bodyStrong" tone="danger" selectable>
              {t(view.storage.block.titleKey)}
            </AppText>
            <AppText variant="caption" tone="danger" selectable>
              {t(view.storage.block.bodyKey)}
            </AppText>
            <AppText variant="caption" tone="ok" selectable>
              {t(view.storage.block.dataNotLostKey)}
            </AppText>
          </View>
        </SettingsGroup>
      )}

      {legacyRecovery?.isolatedWorkspace === true ? (
        <SettingsGroup>
          <View testID={testId('settings', 'isolatedRecoveryNotice')} style={styles.block}>
            <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>
              {t('isolatedRecoveryTitle')}
            </RNText>
            <RNText style={[styles.note, { color: tokens.color.groupTitle }]}>
              {t('isolatedRecoveryDescription')}
            </RNText>
            <View style={styles.actionsRow}>
              <Button
                testID={testId('settings', 'retryPrimaryRecoveryButton')}
                label={t('isolatedRecoveryRetryAction')}
                busy={legacyActionBusy}
                busyLabel={t('settingsDataBusy')}
                variant="primary"
                size="l"
                disabled={anyImportBusy}
                onPress={handleRetryPrimaryRecovery}
              />
            </View>
          </View>
        </SettingsGroup>
      ) : null}

      {/*
       * 「额度与卡密」整组已删除（#144 验收第 2 条）。
       *
       * 基准「数据管理」页没有这一行 —— 它是 OursServicesDialog 的入口，在基准属于
       * 「账户与消费」那一侧（SettingsDialog.tsx:396-452 的数据管理页逐条可数）。
       * 本文件原注释说「Issue #72 把它放回旧版位置」，但旧版位置不是这里，属错位恢复。
       *
       * ⚠ 只报告、不动那一屏：/ours-services 路由与 OursServicesScreen.tsx 仍在，
       * 现在设置里没有任何入口指向它（是否整个下线由主线决定，不在本单处理）。
       */}
      <SettingsGroup>
        <View style={styles.importLead}>
          <View style={styles.importHeading}>
            <View
              style={[
                styles.importBadge,
                isLiquidGlass
                  ? [
                      {
                        backgroundColor: isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)',
                      },
                      liquidGlassRimStyle(isDark, 'control'),
                    ]
                  : { backgroundColor: tokens.color.selectorFill },
              ]}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <IconDataOutline16 color={isLiquidGlass ? tokens.color.text : tokens.color.brandText} />
            </View>
            <View style={styles.importIntro}>
              <AppText variant="bodyStrong" accessibilityRole="header">{t('historyImport')}</AppText>
              <AppText variant="caption" tone="secondary">{t('historyImportDescription')}</AppText>
            </View>
          </View>
          <Button
            testID={testId('settings', 'importZipButton')}
            label={t('historyImportChooseZip')}
            busy={data.busy}
            busyLabel={t('settingsDataBusy')}
            variant="primary"
            size="l"
            fullWidth
            disabled={!data.ready || anyImportBusy}
            accessibilityHint={data.ready ? undefined : t(DATA_ACTION_HINT)}
            onPress={data.importFromFile}
          />
          {!isNativeRuntime() && (
            <AppText variant="caption" tone="secondary">{t('historyImportUrlWebHint')}</AppText>
          )}
        </View>

        {/*
         * 「从链接导入」「导入分享会话」两块：**原生端才渲染**（平台门禁，不是 disabled）。
         *
         * 基准 `SettingsDialog.tsx:1632`：`{native ? <ImportHistoryUrl …/> : null}`，
         * 其中 `native = canImportFromUrl()`（:398-401）。网页端读分享接口被 CORS 挡、
         * 链接导入全靠原生 HTTP，所以网页端**连行都不渲染**，也不给「网页端不支持」的提示。
         *
         * 上一轮只按「Web 不渲染」把整块删掉，连带把原生端的能力一起删了 —— 本文件是
         * 跨平台组件，基准里 native / web 只分叉这一处。现在按基准恢复成门禁。
         */}
        {isNativeRuntime() ? (
          <>
            <CardDivider inset={0} />
            {/* 从链接导入：统一入口自动识别导出包 ZIP 直链与 chat.deepseek.com/share/… 官方分享链接 */}
            <View style={styles.block}>
              <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>{t('historyImportFromUrl')}</RNText>
              <RNText style={[styles.note, { color: tokens.color.groupTitle }]}>
                {t('historyImportUrlDescription')}
              </RNText>
              <TextInput
                testID={testId('settings', 'importLinkInput')}
                value={linkText}
                onChangeText={(text) => {
                  setLinkText(text)
                  share.clearStatus()
                  if (data.status?.tone === 'error') data.clearStatus()
                }}
                editable={!anyImportBusy}
                accessibilityLabel={t('historyImportFromUrl')}
                placeholder="https://…/*.zip / https://chat.deepseek.com/share/…"
                placeholderTextColor={tokens.color.labelCaption}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                returnKeyType="go"
                onSubmitEditing={() => {
                  if (!data.ready || anyImportBusy || linkText.trim().length === 0) return
                  share.clearStatus()
                  data.importFromLink(linkText)
                }}
                style={[
                  styles.linkInput,
                  isLiquidGlass
                    ? [
                        {
                          color: tokens.color.text,
                          borderRadius: 16,
                          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.062)' : 'rgba(0, 0, 0, 0.042)',
                        },
                        liquidGlassRimStyle(isDark, 'field'),
                      ]
                    : { color: tokens.color.text, borderColor: tokens.color.border },
                ]}
              />
              <View style={styles.actionsRow}>
                <Button
                  testID={testId('settings', 'importLinkButton')}
                  label={share.busy ? t('shareLoading') : data.busy ? t('settingsDataBusy') : t('historyImportUrlStart')}
                  variant="secondary"
                  size="l"
                  disabled={!data.ready || anyImportBusy || linkText.trim().length === 0}
                  accessibilityHint={data.ready ? undefined : t(DATA_ACTION_HINT)}
                  onPress={() => {
                    share.clearStatus()
                    data.importFromLink(linkText)
                  }}
                />
              </View>
              {sharePage === null ? null : (
                <ShareBrowserDialog
                  page={sharePage}
                  t={t}
                  stage={share.busy ? share.stage : null}
                  onClose={() => {
                    if (!share.busy) setSharePage(null)
                  }}
                  onRead={(response) => {
                    data.clearStatus()
                    share.submit(sharePage, response, () => setSharePage(null))
                  }}
                />
              )}
            </View>
          </>
        ) : null}
        <CardDivider inset={0} />
        {/*
          导出所有历史对话（旧版 `SettingsDialog.tsx:1826-1900` 的 `ExportHistory`）：
            · 说明位**二选一**（旧版 `CellText`：`status` 优先于 `description`）——
              没有会话时写 `historyExportEmptyNoSessions`「当前没有可导出的对话」，
              有会话时写 `historyExportDescription`「包含所有历史对话及本地图片原件；…」；
            · `下载` 在没有会话时**置灰**（旧版 `disabled={disabled || progress !== null || empty}`），
              导出中换成「导出中…」。以前这里把「当前没有可导出的对话」写成常驻说明、
              按钮恒亮，空态等于没有禁用。
        */}
        <View style={styles.block}>
          <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>{t('exportAllLabel')}</RNText>
          <RNText style={[styles.note, { color: tokens.color.groupTitle }]}>
            {data.sessionCount === 0 ? t('historyExportEmptyNoSessions') : t('historyExportDescription')}
          </RNText>
          <View style={styles.actionsRow}>
            <Button
              testID={testId('settings', 'exportAllButton')}
              label={data.busy ? t('historyExporting') : t('exportAllDownload')}
              variant="secondary"
              size="l"
              disabled={!data.ready || anyImportBusy || data.sessionCount === 0}
              accessibilityHint={data.ready ? undefined : t(DATA_ACTION_HINT)}
              onPress={data.exportAll}
            />
          </View>
        </View>

        {isNativeRuntime() && latestLegacyBackup !== undefined ? (
          <>
            <CardDivider inset={0} />
            <View style={styles.block}>
              <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>
                {t('legacyAutoBackupExportLabel')}
              </RNText>
              <RNText style={[styles.note, { color: tokens.color.groupTitle }]}>
                {t('legacyAutoBackupExportDescription', {
                  size: formatLegacyBackupSize(latestLegacyBackup.sizeBytes),
                })}
              </RNText>
              <View style={styles.actionsRow}>
                <Button
                  testID={testId('settings', 'exportLegacyBackupButton')}
                  label={
                    legacyActionBusy
                      ? t('legacyAutoBackupExportBusy')
                      : t('legacyAutoBackupExportAction')
                  }
                  variant="secondary"
                  size="l"
                  disabled={anyImportBusy}
                  onPress={handleExportLegacyBackup}
                />
              </View>
            </View>
          </>
        ) : null}

        {/* 「反馈与日志」整块按用户要求删除：数据管理页不再出现反馈 / 日志入口。
            弹层组件与「关于 → 帮助与反馈」入口保留，不受这里影响。 */}
      </SettingsGroup>

      {/*
       * 数据备份与恢复（#144 验收第 2 条）—— 基准 BackupField（BackupField.tsx:334-492）
       * 的六行：自动备份 / 最近一次备份 / 当前状态 / 备份占用空间 / 立即备份 / 恢复备份。
       *
       * 这里原来只有一行「打开数据保护」按钮 —— 那是本仓库自己的 F15 屏入口，基准没有这一行；
       * 基准这一块就是六行直接摆在数据管理页上。六行的标签、testid、控件形态都照基准，
       * 数据走 container.features.dataProtection（F15 的 status / points / backup / restorePoint）。
       * 接不上的项（自动备份开关）在组件里逐行注明阻塞，不摆假控件。
       */}
      <SettingsGroup last title={t('backupSectionTitle')} testID={itemTestId('settings', 'block', 'dataProtection')}>
        <DataBackupFields surface={dataBackupSurface} />
      </SettingsGroup>

      {/* 反馈 / 日志自检弹层已随「反馈与日志」整块移出本页（「关于 → 帮助与反馈」仍保留）。 */}

    </>
  )
}

/* ── 子页：公告栏 ─────────────────────────────────────────────────────────── */

export function SettingsAnnouncePage(_props: SettingsScreenProps): ReactNode {
  const announcements = useAnnouncements()
  /** 当前语言：只用来挑公告栏的界面标签表（订阅式，切语言当场生效） */
  const locale = useSettings((state) => state.locale)
  /**
   * #125：列表标签以前走组件默认值 `ANNOUNCEMENT_LABELS_ZH`，`一键已读` 也写死成中文字面量 ——
   * 英文界面里「展开全文 / 收起 / 已读 / 一键已读 / 3 天前」全是中文。现在按 `locale` 整份传。
   *
   * 公告的**标题与正文**是产品方指定的中文内容（`services/announcements/mock.ts`，基准
   * `zh.ts:303` 同口径），不进本表、也不翻译 —— 这里只翻界面标签。
   */
  const labels = locale === 'zh-CN' ? ANNOUNCEMENT_LABELS_ZH : ANNOUNCEMENT_LABELS_EN

  return (
    <SettingsGroup last>
      <AnnouncementList
        items={announcements.items ?? []}
        labels={labels}
        onMarkRead={announcements.markRead}
        testID={testId('settings', 'announceList')}
      />
      <View style={styles.markAllRow}>
        <Button
          testID={testId('settings', 'announceMarkAll')}
          label={labels.markAllRead}
          variant="secondary"
          size="m"
          disabled={announcements.unread <= 0}
          onPress={announcements.markAllRead}
        />
      </View>
    </SettingsGroup>
  )
}

/** 供路由页复用的度量（页面自己画内容时可对齐卡片边距） */
export const SETTINGS_PAGE_PADDING_H = SETTINGS_CONTENT_PADDING_H

const styles = StyleSheet.create({
  group: {
    flexShrink: 0,
    marginBottom: GROUP_GAP,
  },
  groupTitle: {
    marginLeft: GROUP_TITLE_INSET,
    marginBottom: GROUP_TITLE_GAP,
    fontSize: GROUP_TITLE_FONT_SIZE,
    lineHeight: GROUP_TITLE_LINE_HEIGHT,
    fontWeight: '500',
    letterSpacing: GROUP_TITLE_FONT_SIZE * 0.02,
  },
  card: {
    flexShrink: 0,
    /**
     * 必须用 `padding` 这个 shorthand 覆盖 `SectionCard` 内置的 `padding: presentation.cardPadding`：
     * 只写 `paddingHorizontal` 时 react-native-web 仍按 16 落盘（实测行盒 x 停在 40 而不是 24）。
     * 值取自基准 `Settings.module.css` `.card { padding: 0 16px }`：卡内左右各缩 16，图标/文字不贴卡片边。
     */
    padding: CARD_PADDING_H,
    overflow: 'hidden',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  /** 行上沿的叠层分隔线：脱离文档流，所以带线的行与不带线的行同高（56） */
  dividerOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: ROW_MIN_HEIGHT,
    paddingVertical: 6,
  },
  /** 可点行的外层：分隔线叠层与行内容同在其中，让分隔线那一像素也在点击区里 */
  rowTouch: {
    flexShrink: 0,
    marginHorizontal: -CARD_PADDING_H,
    paddingHorizontal: CARD_PADDING_H,
  },
  rowWithDetail: {
    paddingVertical: metrics.space.md,
    alignItems: 'flex-start',
  },
  rowIcon: {
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: ICON_SIZE,
    height: ICON_SIZE,
    marginRight: ICON_GAP,
  },
  rowMain: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: 'column',
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 22,
  },
  rowLabel: {
    flexShrink: 1,
    maxWidth: '65%',
    fontSize: metrics.type.body.fontSize,
    lineHeight: 22,
  },
  rowValue: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    marginLeft: metrics.space.gap,
    fontSize: metrics.type.table.fontSize,
    lineHeight: 20,
    textAlign: 'right',
  },
  /** stacked 行的右值块：另起一行、整行贴右、上留 8（基准 .stackedCell .cellActions） */
  rowValueBlock: {
    flexBasis: '100%',
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 8,
  },
  rowValueSlot: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  rowSpacer: {
    flexGrow: 1,
    flexShrink: 1,
  },
  rowDetail: {
    marginTop: metrics.space.xs,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
  },
  chevron: {
    marginLeft: CHEVRON_GAP,
  },
  /* 说明文字：基准 `.description` = 12–13px / 行高 18 / label-tertiary(129,133,140)（#143）；
     颜色在调用点取 `tokens.color.groupTitle`（同值），只改设置页，不动全局 `textMuted` token */
  note: {
    marginTop: metrics.space.xs,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 18,
    /* 窄屏长说明在自己的列里换行，不顶出卡片右边界 */
    flexShrink: 1,
  },
  banner: {
    gap: metrics.space.sm,
    paddingVertical: metrics.space.sm,
  },
  cell: {
    flexShrink: 0,
    paddingVertical: metrics.space.md,
    gap: 4,
  },
  cellNote: {
    paddingBottom: metrics.space.md,
  },
  cellActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 8,
  },
  cellActionsBlock: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    paddingVertical: metrics.space.md,
    gap: 8,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 8,
    marginTop: metrics.space.sm,
  },
  /** 默认背景的动作行（基准窄屏 `.backgroundAction`：独占一行 / margin-top 12 / 右对齐 / gap 8） */
  backgroundActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 8,
    marginTop: 12,
  },
  /** 默认背景的缩略图（基准 `.backgroundPreview`：44×44 / 圆角 10 / cover 居中）：有图才渲染，没有不占位 */
  backgroundPreview: {
    width: 44,
    height: 44,
    flexShrink: 0,
    borderRadius: 10,
    backgroundColor: 'transparent',
  },
  block: {
    paddingVertical: metrics.space.tight,
    gap: 6,
  },
  importLead: {
    paddingVertical: metrics.space.md,
    gap: metrics.space.md,
  },
  importHeading: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: metrics.space.gap,
  },
  importBadge: {
    width: metrics.control.height.l,
    height: metrics.control.height.l,
    borderRadius: metrics.radius.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  importIntro: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  blockTop: {
    paddingTop: metrics.space.md,
  },
  blockTitle: {
    fontSize: metrics.type.body.fontSize,
    lineHeight: 22,
  },
  /* 基准 `.cardLabel`：12px / 16 / 500 / label-tertiary（「字体」小标题） */
  blockSubtitle: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
  },
  themeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: THEME_OPTION_GAP,
    paddingTop: metrics.space.gap,
    paddingBottom: metrics.space.tight,
  },
  themeOption: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 112,
    height: THEME_OPTION_HEIGHT,
    borderWidth: 1,
    borderRadius: THEME_OPTION_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  themeOptionWide: {
    flexBasis: '100%',
    minWidth: '100%',
  },
  themeOptionLabel: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 22,
    textAlign: 'center',
  },
  fontRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 40,
  },
  inlineAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: metrics.space.sm,
    height: 38,
  },
  inlineActionLabel: {
    fontSize: metrics.type.table.fontSize,
    lineHeight: 20,
  },
  noteBox: {
    marginTop: metrics.space.sm,
    padding: metrics.space.tight,
    borderRadius: 12,
  },
  noteBoxText: {
    fontSize: metrics.type.body.fontSize,
    lineHeight: 26,
  },
  pillRowRight: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: metrics.space.half,
  },
  dataStatus: {
    marginHorizontal: metrics.space.lg,
    marginBottom: metrics.space.md,
    paddingHorizontal: metrics.space.md,
    paddingVertical: metrics.space.gap,
    borderRadius: 12,
  },
  linkInput: {
    marginTop: metrics.space.gap,
    height: 44,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: metrics.space.md,
    fontSize: metrics.type.ui.fontSize,
  },
  profileHead: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: metrics.space.lg,
    paddingTop: metrics.space.xs,
    paddingBottom: metrics.space.roomy,
    gap: 14,
  },
  profileAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileAvatarText: {
    fontSize: 22,
    lineHeight: 28,
    fontWeight: '600',
  },
  profileHeadText: {
    flex: 1,
    minWidth: 0,
  },
  profileName: {
    fontSize: 17,
    lineHeight: 24,
    fontWeight: '600',
  },
  profileSub: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 20,
  },
  logoutCard: {
    marginTop: metrics.space.lg,
    height: 52,
    borderRadius: CARD_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoutText: {
    fontSize: metrics.type.body.fontSize,
    lineHeight: 22,
    fontWeight: '500',
  },
  unreadSlot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginLeft: metrics.space.gap,
  },
  /**
   * 未读数字。不能复用 `rowValue`：那个样式 `flexGrow: 1` + 右对齐，会把数字撑到槽的最右端，
   * 红点就被留在左边、和数字分家。旧版是「● 2」紧挨着一起靠右，数字只占自己的宽度。
   */
  unreadCount: {
    fontSize: metrics.type.table.fontSize,
    lineHeight: 20,
  },
  socialSlot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  markAllRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    paddingTop: metrics.space.lg,
    paddingBottom: metrics.space.lg,
  },
  /* 基准 `.cell.row`（min-height 60 / padding 12 0 / gap 8）+ `.text`（gap 4 / padding-right 48） */
  versionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 60,
    paddingVertical: 12,
    gap: 8,
  },
  versionText: { flexGrow: 1, flexShrink: 1, minWidth: 0, flexDirection: 'column', gap: 4, paddingRight: 48 },
  versionLabel: { fontSize: 14, lineHeight: 22 },
  versionHint: { fontSize: 12, lineHeight: 18 },
  /* 字号面板：旧版 `.sizePanel` / `.sizeHeading` / `.sizeReset` / `.sizePreview` / `.sizeControl` /
     `.sizeTrack` / `.sizeTicks` / `.sizeHint`（`Settings.module.css:1751-1900`）的 RN 版 */
  sizePanel: { paddingTop: 10, paddingBottom: 8 },
  sizeHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sizeHeadingText: { fontSize: 16, lineHeight: 22 },
  sizeReset: { flexDirection: 'row', alignItems: 'center', paddingTop: 8, paddingBottom: 8, paddingLeft: 8 },
  sizeResetText: { marginLeft: 4, fontSize: 13, lineHeight: 18 },
  sizePreview: { marginTop: 10, marginBottom: 16, alignItems: 'flex-start', gap: 10 },
  sizePreviewBubble: {
    maxWidth: '100%',
    paddingTop: 8,
    paddingBottom: 8,
    paddingLeft: 14,
    paddingRight: 14,
    borderRadius: 15,
  },
  sizePreviewMine: { alignSelf: 'flex-end' },
  sizeControl: { flexDirection: 'row', alignItems: 'center' },
  sizeControlEnd: { fontSize: 12, lineHeight: 18 },
  sizeControlEndBig: { fontSize: 18, lineHeight: 24, fontWeight: '700' },
  sizeTrack: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    height: 44,
    marginLeft: 10,
    marginRight: 10,
    justifyContent: 'center',
  },
  sizeTicks: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 10,
    paddingLeft: 3,
    paddingRight: 3,
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sizeTick: { width: 5, height: 5, borderRadius: 2.5 },
  sizeHitRow: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, flexDirection: 'row' },
  sizeHit: { flexGrow: 1, flexBasis: 0 },
  /* 圆钮：旧版 `::-webkit-slider-thumb` 30×30 白底 + 1px 浅边 + 0 2px 7px 阴影 */
  sizeThumb: {
    position: 'absolute',
    top: 7,
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: 'rgba(0, 0, 0, 0.12)',
    ...elevationStyle({ color: '#000000', offsetHeight: 2, radius: 4, opacity: 0.16, elevation: 2 }),
  },
  sizeHint: { marginTop: 10, fontSize: 12, lineHeight: 18 },
})
