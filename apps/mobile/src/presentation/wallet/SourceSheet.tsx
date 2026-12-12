/**
 * 「模型来源」底部 sheet（对照基准 `src/components/consume/SourceSheet.tsx`，Issue #727）。
 *
 * 四档选项一一映射到既有的 `ProviderKind`（内置 = `ours`、第三方 = `openai`、
 * DeepSeek 官方 = `deepseek`、Anthropic 兼容 = `anthropic`），点选即调 `setProviderKind()`，
 * 与设置里的渠道下拉读写的是同一个 store 字段。
 *
 * 安全：Key 原文只进 `setApiKey()`（本机存储）与请求头，**不进日志、不进渲染文本**
 * （输入框 secureTextEntry，保存后收起）。
 *
 * 端口语义：
 *   · `onClose`      —— 关掉 sheet（无论有没有完成配置）
 *   · `onConfigured` —— 选好并（需要的话）保存完成：由页面关掉 sheet 并跑一次连通性测试
 *   · `onNeedLogin`  —— 未登录点「内置服务」：先走登录（原型「未登录先弹登录框」行为）
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Animated, Easing, Modal, PanResponder, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'

import { Button, useGlassModalBackdropEffect, useTokens, useUiTheme } from '@jingluo/ui-native'
import {
  getBaseUrl,
  normalizeBaseUrl,
  setBaseUrl,
  setModel,
  setProviderKind,
  useApiConfig,
} from '../../../../../src/services/api/apiConfig.js'
import { getSpec, isUserField, type ProviderKind } from '../../../../../src/services/api/providers.js'
import { useSourceKeyForm } from './useSourceKeyForm.js'
import { WALLET_IDS } from '@jingluo/ui-native/testIDs'

/** sheet 里的四档（顺序即展示顺序）；`builtin` = 「内置服务」= ours 渠道 */
export type SourceKey = 'builtin' | 'third' | 'deepseek' | 'anthropic'

const SOURCE_KIND: Record<SourceKey, ProviderKind> = {
  builtin: 'ours',
  third: 'openai',
  deepseek: 'deepseek',
  anthropic: 'anthropic',
}

/** `ProviderKind` → sheet 选项（反向只在此处，不在页面里再写 if 链） */
export const sourceKeyOf = (kind: ProviderKind): SourceKey =>
  kind === 'ours'
    ? 'builtin'
    : kind === 'openai'
      ? 'third'
      : kind === 'anthropic'
        ? 'anthropic'
        : 'deepseek'

const SOURCE_LABEL: Record<SourceKey, string> = {
  builtin: 'accountConsumeSourceBuiltin',
  third: 'accountConsumeSourceThird',
  deepseek: 'accountConsumeSourceOfficial',
  anthropic: 'accountConsumeSourceAnthropic',
}

const SOURCE_ORDER: readonly SourceKey[] = ['builtin', 'third', 'deepseek', 'anthropic']

export type SourceSheetProps = {
  readonly visible: boolean
  readonly onClose: () => void
  /** 选好并（需要的话）保存完成：由页面关掉 sheet 并跑一次连通性测试 */
  readonly onConfigured: () => void
  /** 未登录点「内置服务」：先走登录 */
  readonly onNeedLogin: () => void
  /** i18n 取值函数（与 WalletScreen 同一个 `t`） */
  readonly t: (key: string) => string
  /**
   * 当前登录态（由路由层注入，与 presentation 层「不直接访问 service 层」约定一致）。
   * 未提供则视为未登录（防御性默认）。
   */
  readonly authenticated?: boolean
}

export const SourceSheet = ({ visible, onClose, onConfigured, onNeedLogin, t, authenticated = false }: SourceSheetProps) => {
  const tokens = useTokens()
  const kind = useApiConfig((state) => state.kind)
  const apiKey = useApiConfig((state) => state.apiKey)
  const [pick, setPick] = useState<SourceKey>(() => sourceKeyOf(kind))
  const [urlDraft, setUrlDraft] = useState(() => getBaseUrl())
  const [modelDraft, setModelDraft] = useState(() => useApiConfig.getState().model)
  const [errorKey, setErrorKey] = useState<string | null>(null)

  const form = useSourceKeyForm({
    onSaved: () => onConfigured(),
    onFailed: () => undefined,
  })

  const spec = getSpec(SOURCE_KIND[pick])
  const needsUrl = isUserField(spec, 'baseUrl')
  const needsModel = isUserField(spec, 'model')
  const showFields = pick !== 'builtin'

  const choose = (next: SourceKey) => {
    setErrorKey(null)
    setPick(next)
    setProviderKind(SOURCE_KIND[next])
    const baseUrl = getBaseUrl()
    if (baseUrl !== '') {
      setUrlDraft(baseUrl)
    }
    if (next === 'builtin') {
      if (!authenticated) {
        onClose()
        onNeedLogin()
        return
      }
      onConfigured()
    }
  }

  const save = () => {
    setErrorKey(null)
    if (needsUrl) {
      const normalized = normalizeBaseUrl(urlDraft)
      if (normalized === null) {
        setErrorKey('settingsBaseUrlInvalid')
        return
      }
      setBaseUrl(normalized)
    }
    if (needsModel && modelDraft.trim() === '') {
      setErrorKey('settingsModelInvalid')
      return
    }
    if (needsModel) {
      setModel(modelDraft.trim())
    }
    const typed = form.value.trim()
    if (typed === '') {
      if (apiKey !== '') {
        onConfigured()
        return
      }
      setErrorKey('accountConsumeSourceKeyInvalid')
      return
    }
    void form.submit()
  }

  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  useGlassModalBackdropEffect(visible)
  const styles = makeStyles(tokens, isLiquidGlass)
  const dragY = useRef(new Animated.Value(0)).current
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (visible) {
      dragY.setValue(0)
    }
  }, [dragY, visible])

  const sheetPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponderCapture: (_evt, gs) => gs.dy > 8 && gs.dy > Math.abs(gs.dx) * 1.28,
        onPanResponderGrant: () => {
          dragY.stopAnimation()
        },
        onPanResponderMove: (_evt, gs) => {
          dragY.setValue(gs.dy >= 0 ? gs.dy : -Math.min(12, Math.sqrt(-gs.dy) * 1.8))
        },
        onPanResponderRelease: (_evt, gs) => {
          if (gs.dy > 76 || (gs.dy > 24 && gs.vy > 0.65)) {
            Animated.timing(dragY, {
              toValue: 520,
              duration: 175,
              easing: Easing.bezier(0.32, 0, 0.67, 0),
              useNativeDriver: true,
            }).start(({ finished }) => {
              if (finished) onCloseRef.current()
            })
          } else {
            Animated.spring(dragY, {
              toValue: 0,
              damping: 25,
              stiffness: 290,
              mass: 0.82,
              useNativeDriver: true,
            }).start()
          }
        },
        onPanResponderTerminate: () => {
          Animated.spring(dragY, {
            toValue: 0,
            damping: 25,
            stiffness: 290,
            mass: 0.82,
            useNativeDriver: true,
          }).start()
        },
      }),
    [dragY],
  )

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <Pressable
        style={styles.mask}
        testID={WALLET_IDS.sourceMask}
        onPress={onClose}
      >
        <Animated.View
          {...sheetPanResponder.panHandlers}
          style={{ transform: [{ translateY: dragY }] }}
        >
        <Pressable
          style={styles.sheet}
          testID={WALLET_IDS.sourceSheet}
          onPress={(e) => e.stopPropagation()}
          accessible
          accessibilityRole="none"
          accessibilityLabel={t('accountConsumeGroupSource')}
        >
          <View style={styles.handle} />
          <Text style={[styles.sheetTitle, { color: tokens.color.text }]}>
            {t('accountConsumeGroupSource')}
          </Text>
          <View style={styles.rows}>
            {SOURCE_ORDER.map((key, index) => (
              <View key={key}>
                {index > 0 ? <View style={[styles.divider, { backgroundColor: tokens.color.border }]} /> : null}
                <Pressable
                  style={styles.row}
                  accessibilityRole="button"
                  accessibilityState={{ selected: pick === key }}
                  testID={WALLET_IDS[`source${key.charAt(0).toUpperCase()}${key.slice(1)}` as keyof typeof WALLET_IDS] as string}
                  onPress={() => choose(key)}
                >
                  <Text
                    style={[
                      styles.rowLabel,
                      { color: pick === key ? tokens.color.text : tokens.color.textSecondary },
                      pick === key && styles.rowLabelSelected,
                    ]}
                  >
                    {t(SOURCE_LABEL[key])}
                  </Text>
                  {pick === key ? (
                    <Text style={[styles.rowCheck, { color: tokens.color.accent }]}>
                      {t('confirm')}
                    </Text>
                  ) : null}
                </Pressable>
              </View>
            ))}
          </View>

          {showFields ? (
            <>
              {needsUrl ? (
                <>
                  <Text style={[styles.fieldLabel, { color: tokens.color.textSecondary }]}>
                    {t('settingsBaseUrlLabel')}
                  </Text>
                  <View style={[styles.fieldBox, isLiquidGlass ? { backgroundColor: tokens.scheme === 'dark' ? 'rgba(25, 28, 36, 0.88)' : 'rgba(248, 250, 255, 0.90)', borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.scheme === 'dark' ? 'rgba(216, 230, 255, 0.18)' : 'rgba(15, 23, 42, 0.09)' } : { borderColor: tokens.color.border, backgroundColor: tokens.color.bgElevated }]}>
                    <TextInput
                      style={[styles.fieldInput, { color: tokens.color.text }]}
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      accessibilityLabel={t('settingsBaseUrlLabel')}
                      placeholder={spec.defaults?.baseUrl ?? ''}
                      placeholderTextColor={tokens.color.textMuted}
                      value={urlDraft}
                      onChangeText={(v) => { setUrlDraft(v); setErrorKey(null) }}
                    />
                  </View>
                </>
              ) : null}
              {needsModel ? (
                <>
                  <Text style={[styles.fieldLabel, { color: tokens.color.textSecondary }]}>
                    {t('settingsModelLabel')}
                  </Text>
                  <View style={[styles.fieldBox, isLiquidGlass ? { backgroundColor: tokens.scheme === 'dark' ? 'rgba(25, 28, 36, 0.88)' : 'rgba(248, 250, 255, 0.90)', borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.scheme === 'dark' ? 'rgba(216, 230, 255, 0.18)' : 'rgba(15, 23, 42, 0.09)' } : { borderColor: tokens.color.border, backgroundColor: tokens.color.bgElevated }]}>
                    <TextInput
                      style={[styles.fieldInput, { color: tokens.color.text }]}
                      autoComplete="off"
                      spellCheck={false}
                      accessibilityLabel={t('settingsModelLabel')}
                      placeholder={spec.defaults?.model ?? ''}
                      placeholderTextColor={tokens.color.textMuted}
                      value={modelDraft}
                      onChangeText={(v) => { setModelDraft(v); setErrorKey(null) }}
                    />
                  </View>
                </>
              ) : null}
              <Text style={[styles.fieldLabel, { color: tokens.color.textSecondary }]}>
                {t('settingsApiKeyLabel')}
              </Text>
              <View style={[styles.fieldBox, isLiquidGlass ? { backgroundColor: tokens.scheme === 'dark' ? 'rgba(25, 28, 36, 0.88)' : 'rgba(248, 250, 255, 0.90)', borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.scheme === 'dark' ? 'rgba(216, 230, 255, 0.18)' : 'rgba(15, 23, 42, 0.09)' } : { borderColor: tokens.color.border, backgroundColor: tokens.color.bgElevated }]}>
                <TextInput
                  style={[styles.fieldInput, { color: tokens.color.text }]}
                  secureTextEntry
                  autoComplete="off"
                  spellCheck={false}
                  accessibilityLabel={t('settingsApiKeyLabel')}
                  placeholder={apiKey === '' ? 'sk-…' : '••••••••'}
                  placeholderTextColor={tokens.color.textMuted}
                  value={form.value}
                  onChangeText={(v) => { form.setValue(v); setErrorKey(null) }}
                />
              </View>
              {errorKey === null && form.error === null ? (
                <Text style={[styles.hint, { color: tokens.color.textMuted }]}>
                  {t('accountConsumeSourcePickHint')}
                </Text>
              ) : null}
              {errorKey !== null ? (
                <Text style={[styles.hint, { color: tokens.color.danger }]}>
                  {t(errorKey)}
                </Text>
              ) : null}
              {form.error !== null ? (
                <Text style={[styles.hint, { color: tokens.color.danger }]}>
                  {form.error}
                </Text>
              ) : null}
              <View style={styles.sheetActions} testID={WALLET_IDS.sourceSave}>
                <Button
                  testID={WALLET_IDS.sourceSave + '-btn'}
                  label={form.verifying ? t('apiKeyVerifying') : t('confirm')}
                  variant="primary"
                  size="l"
                  disabled={form.verifying}
                  onPress={save}
                />
              </View>
            </>
          ) : (
            <Text style={[styles.hint, { color: tokens.color.textMuted }]}>
              {t('accountConsumeSourcePickHint')}
            </Text>
          )}

          <View style={[styles.band, { backgroundColor: tokens.color.border }]} />
          <Pressable
            style={styles.cancelRow}
            testID={WALLET_IDS.sourceCancel}
            onPress={onClose}
          >
            <Text style={[styles.cancelText, { color: tokens.color.textSecondary }]}>
              {t('cancel')}
            </Text>
          </Pressable>
        </Pressable>
        </Animated.View>
      </Pressable>
    </Modal>
  )
}

type Tokens = ReturnType<typeof useTokens>

const makeStyles = (tokens: Tokens, isLiquidGlass: boolean) =>
  StyleSheet.create({
    mask: {
      flex: 1,
      backgroundColor: isLiquidGlass ? (tokens.scheme === 'dark' ? 'rgba(6, 9, 16, 0.48)' : 'rgba(15, 23, 42, 0.24)') : 'rgba(0,0,0,0.45)',
      justifyContent: 'flex-end',
    },
    sheet: isLiquidGlass
      ? {
          backgroundColor: tokens.scheme === 'dark' ? 'rgba(20, 23, 30, 0.90)' : 'rgba(246, 249, 255, 0.92)',
          borderTopLeftRadius: 26,
          borderTopRightRadius: 26,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderColor: tokens.scheme === 'dark' ? 'rgba(220, 234, 255, 0.22)' : 'rgba(255, 255, 255, 0.92)',
          paddingHorizontal: 16,
          paddingTop: 10,
          paddingBottom: 32,
        }
      : {
          backgroundColor: tokens.color.bg,
          borderTopLeftRadius: 16,
          borderTopRightRadius: 16,
          paddingHorizontal: 16,
          paddingTop: 8,
          paddingBottom: 32,
        },
    handle: {
      width: 38,
      height: 4,
      borderRadius: 2,
      backgroundColor: tokens.scheme === 'dark' ? 'rgba(226, 236, 255, 0.28)' : 'rgba(15, 23, 42, 0.16)',
      alignSelf: 'center',
      marginBottom: 16,
    },
    sheetTitle: {
      fontSize: 16,
      fontWeight: '600',
      marginBottom: 12,
    },
    rows: isLiquidGlass
      ? {
          borderRadius: 16,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: tokens.scheme === 'dark' ? 'rgba(216, 230, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)',
          backgroundColor: tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.74)',
          paddingHorizontal: 10,
          overflow: 'hidden',
          marginBottom: 16,
        }
      : {
          borderRadius: 10,
          overflow: 'hidden',
          marginBottom: 16,
        },
    row: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingVertical: 14,
      paddingHorizontal: 4,
    },
    rowLabel: {
      fontSize: 15,
    },
    rowLabelSelected: {
      fontWeight: '600',
    },
    rowCheck: {
      fontSize: 14,
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      marginLeft: 4,
    },
    fieldLabel: {
      fontSize: 13,
      marginBottom: 4,
      marginTop: 8,
    },
    fieldBox: {
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 8,
    },
    fieldInput: {
      fontSize: 15,
      minHeight: 24,
    },
    hint: {
      fontSize: 13,
      marginTop: 8,
    },
    sheetActions: {
      marginTop: 16,
    },
    band: {
      height: StyleSheet.hairlineWidth,
      marginVertical: 12,
    },
    cancelRow: {
      alignItems: 'center',
      paddingVertical: 12,
    },
    cancelText: {
      fontSize: 16,
    },
  })
