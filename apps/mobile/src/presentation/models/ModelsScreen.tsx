// WhaleFall UI V1: historical CSS coordinates in comments are provenance, not the new visual contract.
/**
 * ModelsScreen：服务配置（对照旧版 `src/components/settings/ApiConfigFields.tsx`），只做渲染。
 *
 * 旧版的形态是「渠道三选一 + 下面直接展开这一渠道的字段」，不是三行手风琴列表：用户先看到
 * 「内置服务 / DeepSeek 官方服务 / 第三方服务」三张卡，选中的那张下方就是它的表单。
 * 这里按同一顺序与同一信息层级还原：服务商卡片 → 展开的字段（地址 / 模型 / Key）→ 底部确认。
 *
 * 三条结构上的保证（不是「渲染了但禁用」）：
 *   1. **内置服务没有 Key 区**：`subPage.showKeySection === false` 时渲染的是托管 Key 状态块，
 *      而 `CredentialFields`（唯一包含 Key 输入框的组件）只在 `showKeySection` 为真时才被挂载 ——
 *      内置服务那一支里它根本不在组件树中；
 *   2. **协议不让用户二选一**：本文件没有任何「选择协议」的控件，只在服务商卡片下面显示
 *      `protocol.labelKey` 这一句结论（外加一句次要的「协议自动识别」说明）；
 *   3. **对齐四态各有可做的事**：对齐中不可操作、已对齐给尾号 + 重新对齐、失败给一行次要红字 + 重试、
 *      未登录给登录提示。
 *
 * 端口未接线（`alignWired` / `probeWired` 为 false）时，按钮 disabled 并如实显示「未接线」——
 * 绝不伪造「已对齐 / 已探测」的成功态。
 */
import { Fragment, type ReactNode } from 'react'
import { getApiOrigin } from '@jingluo/app-config'
import { presentation } from '@jingluo/design-tokens/presentation'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import type { SourceRowId } from '../../../../../src/features/models/index.js'
import {
  AppText,
  contentColumnStyle,
  IconChevronDownOutline14,
  IconCheckOutline16,
  liquidGlassRimStyle,
  pickTokens,
  testId,
  useGlassControlSheen,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'

import { useSettingsSheetScrollBinding } from '@jingluo/ui-native/settings'
import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import { MODELS_IDS, modelsRowId } from './modelsTestIds.js'
import { canConfirmSubPage, managedKeyPanelOf, type ModelsHint, type ModelsScreenView } from './modelsViewModel.js'

/** 静态度量（间距 / 圆角与配色无关，两种外观下相同） */
const metrics = pickTokens('light')

/** 选中卡片的底色：与设置页同一套（token 里没有「选中底色」这一档） */

export interface ModelsScreenProps {
  readonly view: ModelsScreenView
  /** i18n 取值函数：文案真源在 `src/i18n/fragments/w14-03.ts`，组件里不出现中文句子 */
  readonly t: (key: string, params?: Readonly<Record<string, string | number>>) => string
  readonly onOpenRow: (row: SourceRowId) => void
  readonly onBack: () => void
  readonly onEditDraft: (row: SourceRowId, patch: { baseUrl?: string; model?: string; apiKey?: string }) => void
  readonly onRetryAlign: () => void
  readonly onRealign: () => void
  /** 托管 Key 网关是否接线 */
  readonly alignWired: boolean
  /** 协议探测通道是否接线 */
  readonly probeWired: boolean
  /** 连通性测试通道是否接线（#68）：未接线时按钮 disabled，并如实说明 */
  readonly testWired: boolean
  /** 点「测试」：带鉴权头发一次 `GET {base}{paths.models}` */
  readonly onTestConnectivity: () => void
  /** 点「刷新」：重新拉模型候选（#69） */
  readonly onRefreshCandidates: () => void
  /** 点「确认」：落库（来源 + Key）；未提供则退化为只收起表单 */
  readonly onConfirm?: () => void
  /** 确认的结果提示（已保存 / 未保存的原因）；null = 没有 */
  readonly confirmNote?: string | null
  /** 确认进行中（按钮不可重复点） */
  readonly confirming?: boolean
  /**
   * #161 点「内置服务」那一行（基准「行即动作」，`AccountConsumePage.tsx:393-411`）。
   * 未登录 → 路由层弹 toast + 跳「账户与消费 → 账号」并记下登录后续领；已登录 → 领取 / 直接选中。
   * 本组件不判断登录态、不渲染任何登录卡片或常驻提示。未提供时退回普通展开（`onOpenRow`）。
   */
  readonly onBuiltinRow?: () => void
  /** #161 领取失败后的「重试」 */
  readonly onRetryClaim?: () => void
}

/** 轻提示 → 一句话（拼装只在这里，界面其余地方不自己造句） */
const hintTextOf = (hint: ModelsHint, t: (key: string) => string, alignWired: boolean): string => {
  switch (hint.kind) {
    case 'aligning':
      return t('models.managedKeyAligningHint')
    case 'aligned':
      return hint.tailText === null ? t('models.managedKeyAligned') : `${t('models.managedKeyAligned')} ${hint.tailText}`
    case 'retry-needed':
      /**
       * MD-2：未接线（网关根本没装配）与「领取失败」是两件事，说法必须不同。
       * 以前一律拼 `` `models.managedKeyRetry` · ${hint.reason} ``，把内部端点名 / HTTP 码摆给用户看，
       * 而 `models.alignUnwired` 这句人话零消费者。现在按接线与否分档。
       */
      return alignWired ? `${t('models.managedKeyRetry')} · ${hint.reason}` : t('models.alignUnwired')
    case 'signed-out':
      /**
       * #145 / #161：未登录不在本页产出任何提示文字 —— 点内置行由路由层弹 toast 并跳到
       * 「账户与消费 → 账号」页（基准 `AccountConsumePage.tsx:368-375`）。
       */
      return ''
    case 'probing':
      return t('models.protocolProbing')
    case 'protocol-detected':
      // #146 第 4 处：基准没有「已识别为 OpenAI 兼容」这行副标题 —— 这一支不产出提示文字
      return ''
    case 'protocol-changed':
      return t('models.protocolChanged')
    default:
      return ''
  }
}

/** 表单输入行：标签 + 输入框（输入框样式走 tokens，脚本靠 `fieldXxx` 这组既有 testID 定位） */
const fieldSurfaceOf = (tokens: ReturnType<typeof useTokens>, isLiquidGlass: boolean) =>
  isLiquidGlass
    ? {
        backgroundColor: tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.062)' : 'rgba(0, 0, 0, 0.042)',
        ...liquidGlassRimStyle(tokens.scheme === 'dark', 'field'),
      }
    : {
        borderColor: 'transparent',
        backgroundColor: tokens.color.inputFill,
      }

const Field = (props: {
  readonly label: string
  readonly value: string
  readonly placeholder?: string
  readonly secure?: boolean
  readonly testID: string
  readonly onChangeText: (value: string) => void
}): ReactNode => {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  return (
    <View style={styles.field}>
      <AppText variant="caption" tone="secondary">
        {props.label}
      </AppText>
      <TextInput
        testID={props.testID}
        value={props.value}
        placeholder={props.placeholder}
        placeholderTextColor={tokens.color.textMuted}
        autoCapitalize="none"
        secureTextEntry={props.secure === true}
        accessibilityLabel={props.label}
        onChangeText={props.onChangeText}
        onBlur={() => {
          const trimmed = props.value.trim()
          if (trimmed !== props.value) {
            props.onChangeText(trimmed)
          }
        }}
        style={[
          styles.input,
          {
            minHeight: tokens.control.inputMinHeight,
            borderRadius: metrics.radius.pill,
            ...fieldSurfaceOf(tokens, isLiquidGlass),
            color: tokens.color.text,
            fontSize: tokens.type.body.fontSize,
            lineHeight: tokens.type.body.lineHeight,
          },
        ]}
      />
    </View>
  )
}


/**
 * 连通性测试（#68）：与 Legacy `ConnectionTestField` 同一形态 —— 一行标签 + 一颗「测试」按钮 +
 * 结论就地常驻（不是一闪而过的 toast）。七档结论的句子全部来自 i18n，本组件的职责只有两件：
 * 把 `textKey` 取出来、把占位符交给 i18n（`{status}` / `{count}` / `{models}` / `{message}`）。
 */
const ConnectivityTest = (props: {
  readonly view: ModelsScreenView
  readonly testWired: boolean
  readonly t: ModelsScreenProps['t']
  readonly onTest: () => void
}): ReactNode => {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const testSheen = useGlassControlSheen(isDark, 'clear')
  const connectivity = props.view.connectivity
  const disabled = connectivity.isTesting || !props.testWired
  return (
    <View style={styles.field}>
      <AppText testID={MODELS_IDS.testLabel} variant="caption" tone="secondary">
        {props.t('models.testLabel')}
      </AppText>
      <Pressable
        testID={MODELS_IDS.testButton}
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={props.onTest}
        style={({ pressed }) => [
          styles.wideAction,
          {
            borderRadius: metrics.radius.pill,
            overflow: 'hidden',
            ...(isLiquidGlass
              ? {
                  backgroundColor: pressed && !disabled
                    ? (isDark ? 'rgba(255, 255, 255, 0.135)' : 'rgba(0, 0, 0, 0.082)')
                    : (isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)'),
                  ...liquidGlassRimStyle(isDark, 'control'),
                }
              : {
                  borderColor: 'transparent',
                  backgroundColor: tokens.color.inputFill,
                }),
            opacity: disabled ? 0.45 : 1,
          },
        ]}
      >
        {isLiquidGlass ? testSheen : null}
        <AppText variant="bodyStrong">{props.t(connectivity.actionKey)}</AppText>
      </Pressable>
      {connectivity.textKey === null ? null : (
        <AppText
          testID={MODELS_IDS.testResult}
          variant="caption"
          tone={connectivity.phase === 'done' && connectivity.textKey === 'models.testOk' ? 'secondary' : 'danger'}
          selectable
        >
          {props.t(connectivity.textKey, connectivity.textParams ?? undefined)}
        </AppText>
      )}
    </View>
  )
}

/**
 * 内置 / 官方渠道的**只读**模型行（#69，Legacy `BuiltInModelField` / #339）。
 *
 * 刻意不用输入框：它不是可编辑字段，只是把生效值摆出来（用户改不了，`select` 会拒写）。
 * 说明文字逐字沿用 Legacy：「只读；本渠道无需填写」。
 */
/**
 * 官方行的服务地址（#146 第 1 处）：**目录真源**，不是文案 —— 与 `src/services/api/providers.ts`
 * 的 `defaults.baseUrl`（`deepseek` 条目）同源，两者都取 `@jingluo/app-config` 的 `getApiOrigin()`
 * （值最终来自 `config/endpoints.json`，换公开 API 地址只改注入点，不在界面里抄字面量）。
 * 只读展示，用户改不了（`select` 会拒写，与 `ReadOnlyModelField` 同口径）。
 */
const OFFICIAL_BASE_URL = getApiOrigin()

const ReadOnlyModelField = (props: {
  readonly model: string | null
  readonly t: ModelsScreenProps['t']
  readonly testID: string
}): ReactNode => (
  <View style={styles.field}>
    <View style={styles.statusRow}>
      <View style={styles.readOnlyText}>
        <AppText variant="caption" tone="secondary">
          {props.t('models.fieldModel')}
        </AppText>
        <AppText testID={MODELS_IDS.builtInModelHint} variant="caption" tone="muted">
          {props.t('models.modelBuiltInHint')}
        </AppText>
      </View>
      <AppText testID={props.testID} variant="mono" selectable>
        {props.model ?? ''}
      </AppText>
    </View>
  </View>
)

/**
 * 用户自己维护的凭证字段（唯一包含 Key 输入框的组件）。
 * **只有 `showKeySection === true` 的行才会挂载它** —— 内置服务行结构上没有 Key 区。
 *
 * 行与字段的对应按目录事实（`userFields`）来：第三方行有地址 / 模型，官方行只有 Key
 * （地址与模型是内置值，用下面的只读行回显）。
 */
const CredentialFields = (props: {
  readonly row: SourceRowId
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
  readonly view: ModelsScreenView
  readonly testWired: boolean
  readonly t: ModelsScreenProps['t']
  readonly onEditDraft: ModelsScreenProps['onEditDraft']
  readonly onTestConnectivity: () => void
  readonly onRefreshCandidates: () => void
}): ReactNode => {
  const isThirdParty = props.row === 'thirdparty'
  return (
    <View style={styles.fields}>
      {isThirdParty ? (
        <Field
          testID={MODELS_IDS.fieldBaseUrl}
          label={props.t('models.fieldBaseUrl')}
          placeholder={props.t('settingsBaseUrlPlaceholder')}
          value={props.baseUrl}
          onChangeText={(value) => props.onEditDraft(props.row, { baseUrl: value })}
        />
      ) : null}
      <Field
        testID={MODELS_IDS.fieldApiKey}
        label={props.t('models.fieldApiKey')}
        placeholder={props.t('models.fieldApiKeyPlaceholder')}
        value={props.apiKey}
        secure
        onChangeText={(value) => props.onEditDraft(props.row, { apiKey: value })}
      />
      {isThirdParty ? null : (
        /*
          #146：基准的官方行**有**「服务地址」这一整行（位置在 API Key **之后**：基准 `ApiConfigFields.tsx:140-144` 先渲染行清单 `fields:['apiKey']`，再渲染 `BuiltInBaseUrlField`） —— 地址是内置值（目录真源
          `src/services/api/providers.ts:204` 的 `defaults.baseUrl`），不可编辑，右侧跟一句
          「地址固定，无需填写」。以前这里 `: null` 把整行吞掉了。
        */
        <View style={styles.field}>
          <View style={styles.statusRow}>
            <View style={styles.readOnlyText}>
              <AppText variant="caption" tone="secondary">
                {props.t('models.fieldBaseUrl')}
              </AppText>
              <AppText variant="caption" tone="muted">
                {props.t('models.fieldBaseUrlFixed')}
              </AppText>
            </View>
            <AppText testID={MODELS_IDS.fieldBaseUrl} variant="mono" selectable>
              {OFFICIAL_BASE_URL}
            </AppText>
          </View>
        </View>
      )}
      {isThirdParty ? (
        <Field
          testID={MODELS_IDS.fieldModel}
          label={props.t('models.fieldModel')}
          placeholder={props.t('settingsModelPlaceholder')}
          value={props.model}
          onChangeText={(value) => props.onEditDraft(props.row, { model: value })}
        />
      ) : (
        <ReadOnlyModelField
          model={props.view.builtInModel}
          t={props.t}
          testID={MODELS_IDS.builtInModelValue}
        />
      )}
      <ConnectivityTest
        view={props.view}
        testWired={props.testWired}
        t={props.t}
        onTest={props.onTestConnectivity}
      />
    </View>
  )
}

/** 内置服务的托管 Key 状态块：只有状态 + 尾号 + 动作，没有任何输入框 */
/**
 * 内置服务的面板（#146 第 3 处）。
 *
 * 基准原文是**一整句**：「内置服务的 Key 由服务端下发，本机无需填写；每次启动会与服务端自动对齐。」
 * 以前这里被拆成字段表（只读模型行 /「由服务下发」/「未登录」状态行 / 尾号 / 对齐重试），
 * 基准没有这些项。登录态也不再写在这个面板里：基准是**行即动作**（#161：未登录点内置行 = toast +
 * 跳「账户与消费 → 账号」页，由路由层做；本面板只在已登录领取时显示「领取中…」/ 失败原因 + 重试）。
 */
const ManagedKeyBlock = (props: {
  readonly view: ModelsScreenView
  readonly t: ModelsScreenProps['t']
  readonly alignWired: boolean
  readonly onRetryAlign: () => void
  readonly onRealign: () => void
  readonly onRetryClaim?: () => void
}): ReactNode => {
  const tokens = useTokens()
  const claim = props.view.claim
  /**
   * MD-1：托管 Key 的**对齐**状态（`AlignmentView` → 四档）。与上面 #161 的「行内领取」(`claim`)
   * 是两个独立状态机：`claim` 只管「点这一行时有没有在领 / 领失败没有」，对齐只管账号托管 Key
   * 的现状。此前这里只接了 `claim`，于是对齐失败后界面上**没有任何可点的重试入口**。
   */
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const pillSurface = isLiquidGlass
    ? {
        overflow: 'hidden' as const,
        backgroundColor: tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)',
        ...liquidGlassRimStyle(tokens.scheme === 'dark', 'control'),
      }
    : { borderColor: 'transparent', backgroundColor: tokens.color.inputFill }
  const panel = managedKeyPanelOf(props.view.alignment, props.alignWired)
  return (
    <View testID={MODELS_IDS.managedKeyBlock} style={styles.fields}>
      <AppText variant="body" tone="secondary">
        {props.t('models.rowBuiltinDesc')}
      </AppText>
      {/* #161 基准 `sourceAccordionView.ts:164-197`：领取中一句状态；失败给原因 + 「重试」 */}
      {claim.phase === 'claiming' ? (
        <AppText testID={MODELS_IDS.builtinClaiming} variant="caption" tone="secondary">
          {props.t('settingsSourceStatusClaiming')}
        </AppText>
      ) : null}
      {claim.phase === 'failed' ? (
        <Fragment>
          <AppText testID={MODELS_IDS.builtinClaimError} variant="caption" tone="danger" selectable>
            {props.t('settingsManagedKeyClaimFailed', { message: claim.reason })}
          </AppText>
          {props.onRetryClaim === undefined ? null : (
            <Pressable
              testID={MODELS_IDS.builtinClaimRetry}
              accessibilityRole="button"
              onPress={props.onRetryClaim}
              style={[styles.pill, { alignSelf: 'flex-start', borderRadius: metrics.radius.pill, ...pillSurface }]}
            >
              <AppText variant="bodyStrong">{props.t('settingsSourceRetry')}</AppText>
            </Pressable>
          )}
        </Fragment>
      ) : null}

      {/* MD-1：对齐中 —— 只说进度，不给可点动作（自动重试期间重复点等于多打一次 `/api/v1/keys`） */}
      {panel.kind === 'aligning' ? (
        <AppText testID={MODELS_IDS.managedKeyStatus} variant="caption" tone="secondary">
          {props.t('models.managedKeyAligningHint')}
        </AppText>
      ) : null}

      {/* MD-1：已对齐 —— 尾号（唯一允许回显的片段）+ 「再对齐一次」 */}
      {panel.kind === 'aligned' ? (
        <Fragment>
          <AppText testID={MODELS_IDS.managedKeyStatus} variant="caption" tone="secondary">
            {props.t('models.managedKeyAligned')}
          </AppText>
          {panel.tailText === null ? null : (
            <AppText testID={MODELS_IDS.managedKeyTail} variant="caption" tone="secondary" selectable>
              {panel.tailText}
            </AppText>
          )}
          <Pressable
            testID={MODELS_IDS.managedKeyRetry}
            accessibilityRole="button"
            onPress={props.onRealign}
            style={[styles.pill, { alignSelf: 'flex-start', borderRadius: metrics.radius.pill, ...pillSurface }]}
          >
            <AppText variant="bodyStrong">{props.t('models.managedKeyRetryAction')}</AppText>
          </Pressable>
        </Fragment>
      ) : null}

      {/* MD-1：重试后仍失败 —— 一行红字原因 + **可点的重试按钮**（领域契约「可见且可重试」） */}
      {panel.kind === 'needs-retry' ? (
        <Fragment>
          <AppText testID={MODELS_IDS.managedKeyStatus} variant="caption" tone="danger" selectable>
            {`${props.t('models.managedKeyRetry')} · ${panel.reason}`}
          </AppText>
          <Pressable
            testID={MODELS_IDS.managedKeyRetry}
            accessibilityRole="button"
            onPress={props.onRetryAlign}
            style={[styles.pill, { alignSelf: 'flex-start', borderRadius: metrics.radius.pill, ...pillSurface }]}
          >
            <AppText variant="bodyStrong">{props.t('models.managedKeyRetryAction')}</AppText>
          </Pressable>
        </Fragment>
      ) : null}

      {/* MD-2：未接线 —— 说人话（复用 `models.alignUnwired`），不把内部 reason 串摆给用户 */}
      {panel.kind === 'unwired' ? (
        <AppText testID={MODELS_IDS.managedKeyStatus} variant="caption" tone="secondary" selectable>
          {props.t('models.alignUnwired')}
        </AppText>
      ) : null}

      {/* 接线层挂上来的提示（如 401 被服务端拒绝）：有就如实显示 */}
      {props.view.alignment.notice === null ? null : (
        <AppText testID={MODELS_IDS.managedKeyNotice} variant="caption" tone="secondary" selectable>
          {props.view.alignment.notice}
        </AppText>
      )}
    </View>
  )
}

const ModelsSheetScrollView = (props: { readonly children: ReactNode }): ReactNode => {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const sheetScroll = useSettingsSheetScrollBinding()
  const scrollBg = isLiquidGlass ? 'transparent' : tokens.color.sidebarFill
  return (
    <ScrollView
      testID={MODELS_IDS.screen}
      style={sheetScroll.fitContent ? { flexGrow: 0, flexShrink: 1, backgroundColor: scrollBg } : { flex: 1, backgroundColor: scrollBg }}
      scrollEnabled={sheetScroll.scrollEnabled}
      overScrollMode={sheetScroll.overScrollMode}
      bounces={sheetScroll.bounces}
      nestedScrollEnabled
      scrollEventThrottle={sheetScroll.scrollEventThrottle}
      onLayout={sheetScroll.onLayout}
      onContentSizeChange={sheetScroll.onContentSizeChange}
      onScroll={sheetScroll.onScroll}
      contentContainerStyle={[styles.container, contentColumnStyle]}
      keyboardShouldPersistTaps="handled"
    >
      {props.children}
    </ScrollView>
  )
}

export const ModelsScreen = (props: ModelsScreenProps): ReactNode => {
  const { view, t } = props
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const saveSheen = useGlassControlSheen(isDark, 'tinted')
  const sub = view.subPage
  const hint = view.hint === null ? null : hintTextOf(view.hint, t, props.alignWired) || null
  /** #161 领取中整行禁用（基准 `sourceAccordionView.ts:214-215`：防重复领取） */
  const claiming = view.claim.phase === 'claiming'
  const saveDisabled = props.confirming === true || !canConfirmSubPage(sub)

  return (
    <Fragment>
      {/* 本屏挂在 `(main)` 的透明蒙版栈里（`apps/mobile/app/(main)/_layout.tsx`），底色走
          `SettingsPageFrame` 的缺省归属 `transparent`：不铺不透明底，遮罩与背后的聊天页才露得出来（Issue #195）。 */}
      <SettingsPageFrame title={t('models.title')} onLocalBack={sub.visible ? props.onBack : undefined} backTestID={MODELS_IDS.back}>
        <ModelsSheetScrollView>
          <View testID={MODELS_IDS.rowList} style={[styles.cards, isLiquidGlass ? { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.94)', borderRadius: 24, overflow: 'hidden', ...liquidGlassRimStyle(isDark, 'card') } : { backgroundColor: tokens.color.bgElevated }]}>
            {view.rows.map((row, index) => (
              <Fragment key={row.id}>
                {index === 0 ? null : <View style={[styles.divider, { backgroundColor: tokens.color.borderSoft }]} />}
                <Pressable testID={modelsRowId(row.id)} accessibilityRole="button" unstable_pressDelay={55}
                  accessibilityState={{ expanded: sub.visible && sub.row === row.id, selected: row.isActive, disabled: row.id === 'builtin' && claiming }}
                  disabled={row.id === 'builtin' && claiming}
                  onPress={() => {
                    if (sub.visible && sub.row === row.id) {
                      props.onBack()
                      return
                    }
                    /**
                     * #161「行即动作」：内置行交给路由层（未登录 → toast + 跳账号页；已登录 → 领取 / 选中）。
                     * 本页不渲染登录卡、不渲染常驻提示。
                     */
                    if (row.id === 'builtin' && props.onBuiltinRow !== undefined) {
                      props.onBuiltinRow()
                      return
                    }
                    props.onOpenRow(row.id)
                  }}
                  style={({ pressed }) => [styles.card, row.id === 'builtin' && claiming ? { opacity: 0.55 } : null, pressed && { backgroundColor: tokens.color.interactiveHover }]}>
                  <Text style={[styles.rowTitle, { color: tokens.color.text }]}>{t(row.titleKey)}</Text>
                  <View style={styles.rowStatus}>
                    {row.isActive ? <IconCheckOutline16 size={14} color={tokens.color.text} /> : null}
                    <Text style={[styles.statusText, { color: row.isActive ? tokens.color.text : tokens.color.textSecondary }]}>
                      {t(row.id === 'builtin' && claiming ? 'settingsSourceStatusClaiming' : row.isActive ? 'models.rowCurrent' : row.isConfigured ? 'models.rowConfigured' : 'models.rowUnconfigured')}
                    </Text>
                  </View>
                  <View style={sub.visible && sub.row === row.id ? { transform: [{ rotate: '180deg' }] } : undefined}>
                    <IconChevronDownOutline14 size={16} color={tokens.color.textSecondary} />
                  </View>
                </Pressable>
        {/* 展开区：选中的那一支的字段。内置服务这一支里没有 Key 输入框（结构上不存在） */}
        {sub.visible && sub.row === row.id ? (
          <View
            testID={MODELS_IDS.subPage}
            style={styles.panel}
          >
            {/*
              #146 第 4 处：基准的第三方子页**没有**「已识别为 OpenAI 兼容」这行结论（也没有
              「可选模型 + 刷新」）——整块删掉。协议自动识别仍在背后跑（`probe` / `protocol` 状态不动），
              只是不再往界面吐这一行。
            */}

            {sub.showKeySection ? (
              <CredentialFields
                row={sub.row ?? 'thirdparty'}
                baseUrl={sub.draft === null ? '' : sub.draft.baseUrl}
                model={sub.draft === null ? '' : sub.draft.model}
                apiKey={sub.draft === null ? '' : sub.draft.apiKey}
                view={view}
                testWired={props.testWired}
                t={props.t}
                onEditDraft={props.onEditDraft}
                onTestConnectivity={props.onTestConnectivity}
                onRefreshCandidates={props.onRefreshCandidates}
              />
            ) : (
              <ManagedKeyBlock
                view={view}
                t={t}
                alignWired={props.alignWired}
                onRetryAlign={props.onRetryAlign}
                onRealign={props.onRealign}
                onRetryClaim={props.onRetryClaim}
              />
            )}

            {props.confirmNote === undefined || props.confirmNote === null ? null : (
              <AppText testID={testId('models', 'confirmNote')} variant="caption" tone="danger" selectable>
                {props.confirmNote}
              </AppText>
            )}
            {/* 底部确认：把当前行的地址 / 模型 / Key 写进来源配置（`onConfirm`）；聊天按它发送。
                #161：内置行是「行即动作」（领取成功即选中），基准没有确认按钮（`sourceAccordionView.ts:148`）。 */}
            {sub.row === 'builtin' && props.onBuiltinRow !== undefined ? null : (
            <Pressable
              testID={testId('models', 'save')}
              accessibilityRole="button"
              accessibilityState={{ disabled: saveDisabled }}
              disabled={saveDisabled}
              onPress={props.onConfirm ?? props.onBack}
              style={({ pressed }) => [
                styles.saveButton,
                isLiquidGlass
                  ? [
                      {
                        overflow: 'hidden',
                        borderRadius: metrics.radius.pill,
                        backgroundColor: pressed && !saveDisabled
                          ? (isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.132)')
                          : (isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.088)'),
                      },
                      liquidGlassRimStyle(isDark, 'active'),
                    ]
                  : { borderRadius: metrics.radius.pill, backgroundColor: tokens.color.accent, borderColor: tokens.color.accent },
                saveDisabled ? { opacity: 0.45 } : null,
              ]}
            >
              {isLiquidGlass ? saveSheen : null}
              <AppText variant="bodyStrong" tone={isLiquidGlass ? 'primary' : 'onAccent'}>
                {t('models.confirmUse')}
              </AppText>
            </Pressable>
            )}
          </View>
        ) : null}
              </Fragment>
            ))}
          </View>
          {hint === null || (!sub.visible && view.hint?.kind !== 'retry-needed') ? null : <AppText testID={MODELS_IDS.hint} variant="caption" tone="secondary" selectable>{hint}</AppText>}
        </ModelsSheetScrollView>
      </SettingsPageFrame>
    </Fragment>
  )
}

const styles = StyleSheet.create({
  container: { paddingHorizontal: presentation.sheetModelGutter, paddingBottom: metrics.space.xl, gap: 12 },
  cards: { borderRadius: presentation.cardRadius, overflow: 'hidden' },
  divider: { height: StyleSheet.hairlineWidth, marginHorizontal: metrics.space.lg },
  card: { minHeight: presentation.settingsRowHeight, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: metrics.space.lg, paddingVertical: metrics.space.gap },
  rowTitle: { flex: 1, fontSize: metrics.type.body.fontSize, lineHeight: 22 },
  rowStatus: { flex: 0.9, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, minWidth: 0 },
  statusText: { fontSize: metrics.type.table.fontSize, lineHeight: 20, flexShrink: 1 },
  panel: { gap: metrics.space.md, paddingHorizontal: metrics.space.xl, paddingBottom: metrics.space.lg },
  fields: { gap: metrics.space.sm },
  field: { gap: metrics.space.xxs },
  statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: metrics.space.sm },
  input: { minHeight: presentation.fieldHeight, borderWidth: 1, paddingHorizontal: metrics.space.md, paddingVertical: metrics.space.sm },
  /** 只读模型行的左侧两行字（标签 + 「只读；本渠道无需填写」） */
  readOnlyText: { flex: 1, gap: metrics.space.xxs, minWidth: 0 },
  /** 「刷新」候选的小药丸按钮与「测试」的整行按钮 */
  refreshRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: metrics.space.sm },
  pill: { alignItems: 'center', justifyContent: 'center', minHeight: 34, paddingHorizontal: metrics.space.md, borderWidth: 1 },
  candidateList: { gap: metrics.space.xxs },
  candidate: { minHeight: 36, justifyContent: 'center', paddingHorizontal: metrics.space.md },
  /** 连通性测试按钮：与 Legacy 一样占满整行（那颗「测试」是这一块的唯一动作） */
  wideAction: { alignItems: 'center', justifyContent: 'center', minHeight: 44, paddingHorizontal: metrics.space.lg, borderWidth: 1 },
  action: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: metrics.space.lg,
    borderWidth: 1,
  },
  saveButton: {
    alignSelf: 'flex-start',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: metrics.space.snug,
    borderWidth: 1,
  },
})
