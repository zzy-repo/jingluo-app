import {
  GlassSurface,
  elevationStyle,
  isDomHost,
  liquidGlassRimStyle,
  useGlassAmbientBackdrop,
  useGlassControlSheen,
  useGlassPopoverPortal,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'
import { ClassicComposerModelPicker } from './ComposerModelPickerClassic.js'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentRef, type ReactNode } from 'react'
import { BackHandler, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native'
import Reanimated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'
import { IconCheckOutline16 } from '@jingluo/ui-native/icons'
import Svg, { Path } from 'react-native-svg'
import type { ChatDrawerPorts, ComposerModelCatalog } from './chatDrawerPorts.js'
import { subscribeToKeyboardLayoutChange, usesWebChatRenderer } from './chatPlatformAdapter.js'
import { COMPOSER_MODEL_PICKER_IDS } from '@jingluo/ui-native/testIDs'
import { setWebAriaExpanded } from './chatWebHostAdapter.js'
import {
  catalogChannelFingerprint,
  shouldReuseCatalogSnapshot,
  type ModelCatalogFetchRecord,
} from './modelPickerCache.js'

const POPOVER_UNFOLD_SPRING = {
  damping: 21,
  stiffness: 290,
  mass: 0.76,
} as const

const LENS_GLIDE_SPRING = {
  damping: 22,
  stiffness: 265,
  mass: 0.78,
} as const

interface RowRect {
  readonly y: number
  readonly height: number
}

export function ComposerModelPicker(props: Parameters<typeof ClassicComposerModelPicker>[0]) {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassComposerModelPicker {...props} /> : <ClassicComposerModelPicker {...props} />
}

function ModelGlassOptionRow(props: {
  readonly model: string
  readonly displayName: string
  readonly multiplier: number | undefined
  readonly selected: boolean
  readonly lensMeasured: boolean
  readonly disabled: boolean
  readonly isDark: boolean
  readonly textColor: string
  readonly secondaryColor: string
  readonly onLayout: (event: LayoutChangeEvent) => void
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion() === true
  const rowScale = useSharedValue(1)
  const rowAnimStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: rowScale.value }],
    }
  }, [rowScale])

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onLayout={props.onLayout}
      onPress={props.onPress}
      onPressIn={() => {
        rowScale.value = reducedMotion ? 0.98 : withSpring(1.02, tokens.motion.springPress)
      }}
      onPressOut={() => {
        rowScale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
      }}
    >
      {({ pressed }) => (
        <Reanimated.View
          style={[
            styles.optionRow,
            {
              backgroundColor:
                props.selected && !props.lensMeasured
                  ? (props.isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.92)')
                  : pressed && !props.selected
                    ? (props.isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.52)')
                    : 'transparent',
            },
            rowAnimStyle,
          ]}
        >
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              color: props.textColor,
              fontSize: 14.5,
              fontWeight: props.selected ? '600' : '500',
            }}
          >
            {props.displayName}
          </Text>
          {props.multiplier === undefined ? null : (
            <View
              style={[
                styles.multiplierPill,
                {
                  backgroundColor: props.selected
                    ? (props.isDark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.082)')
                    : (props.isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)'),
                },
                liquidGlassRimStyle(props.isDark, props.selected ? 'active' : 'control'),
              ]}
            >
              <Text
                style={{
                  color: props.selected ? props.textColor : props.secondaryColor,
                  fontSize: 11.5,
                  fontWeight: '600',
                  fontVariant: ['tabular-nums'],
                }}
              >
                {`×${props.multiplier}`}
              </Text>
            </View>
          )}
          <View testID={props.selected ? COMPOSER_MODEL_PICKER_IDS.selected : undefined} style={{ width: 18, alignItems: 'center' }}>
            {props.selected ? <IconCheckOutline16 size={15} color={props.textColor} /> : null}
          </View>
        </Reanimated.View>
      )}
    </Pressable>
  )
}

function LiquidGlassComposerModelPicker({ port, chinese = true, initialCatalog, onCatalog, openRequest, channelKey, now }: {
  readonly port: NonNullable<ChatDrawerPorts['composerModels']>
  readonly chinese?: boolean
  readonly initialCatalog?: ComposerModelCatalog | null
  readonly onCatalog?: (catalog: ComposerModelCatalog) => void
  readonly openRequest?: number
  readonly channelKey?: string
  readonly now?: () => number
}) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
  const popoverPortal = useGlassPopoverPortal()
  const ambientWash = useGlassAmbientBackdrop(isDark)
  const portalKey = useId()
  const { width, height } = useWindowDimensions()
  const isCompact = width < 390
  const orbSize = isCompact ? 38 : 40
  const anchor = useRef<ComponentRef<typeof Pressable> | null>(null)
  const modalRoot = useRef<ComponentRef<typeof View>>(null)
  const [expanded, setExpanded] = useState(false)
  const triggerSheen = useGlassControlSheen(isDark, expanded ? 'tinted' : 'clear')
  // 输入栏模型选择小浮层保持底层会话与输入框清晰锐利，不触发全屏背景模糊；同窗口挂载时直接启用 Tier 3 AGSL 透镜实时折射
  const [position, setPosition] = useState<{ left: number; bottom?: number; top?: number; maxHeight: number } | null>(null)
  const menuWidth = Math.min(286, width - 28)
  const [snapshot, setSnapshot] = useState<{ port: typeof port; catalog: ComposerModelCatalog } | null>(null)
  const catalog = (snapshot?.port === port ? snapshot.catalog : null) ?? initialCatalog ?? null
  const iconColor = tokens.color.text
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [rowLayouts, setRowLayouts] = useState<Record<string, RowRect>>({})

  const triggerScale = useSharedValue(1)
  const unfoldProgress = useSharedValue(0)
  const lensY = useSharedValue(0)
  const fromY = useSharedValue(0)
  const toY = useSharedValue(0)
  const lensH = useSharedValue(44)
  const lensVisible = useSharedValue(0)
  const lensInitRef = useRef(false)

  const close = useCallback(() => {
    setExpanded(false)
  }, [])

  useEffect(() => {
    if (expanded) {
      unfoldProgress.value = reducedMotion ? 1 : withSpring(1, POPOVER_UNFOLD_SPRING)
      triggerScale.value = reducedMotion ? 1 : withSpring(1.04, tokens.motion.springPress)
    } else {
      unfoldProgress.value = reducedMotion ? 0 : withTiming(0, { duration: 140 })
      triggerScale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
      lensInitRef.current = false
    }
  }, [expanded, reducedMotion, tokens.motion.springPress, triggerScale, unfoldProgress])

  useEffect(() => {
    if (!expanded || Platform.OS !== 'android') return undefined
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      close()
      return true
    })
    return () => sub.remove()
  }, [close, expanded])

  const activeModel = catalog?.current ?? null
  const activeRowRect = activeModel !== null ? rowLayouts[activeModel] : undefined
  const lensMeasured = activeRowRect !== undefined && activeRowRect.height > 0

  useEffect(() => {
    if (activeRowRect === undefined || activeRowRect.height <= 0) {
      return
    }
    if (!lensInitRef.current || reducedMotion) {
      lensInitRef.current = true
      fromY.value = activeRowRect.y
      toY.value = activeRowRect.y
      lensY.value = activeRowRect.y
      lensH.value = activeRowRect.height
      lensVisible.value = 1
      return
    }
    fromY.value = lensY.value
    toY.value = activeRowRect.y
    lensVisible.value = 1
    lensY.value = withSpring(activeRowRect.y, LENS_GLIDE_SPRING)
    lensH.value = withSpring(activeRowRect.height, LENS_GLIDE_SPRING)
  }, [activeRowRect, fromY, lensH, lensVisible, lensY, reducedMotion, toY])

  const triggerAnimatedStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: triggerScale.value }],
    }
  }, [triggerScale])

  const popoverUnfoldStyle = useAnimatedStyle(() => {
    'worklet'
    const p = unfoldProgress.value
    return {
      opacity: Math.min(1, Math.max(0, p)),
      transform: [
        { translateY: (1 - p) * 16 },
        { scale: 0.85 + 0.15 * p },
      ],
    }
  }, [unfoldProgress])

  const slidingLensStyle = useAnimatedStyle(() => {
    'worklet'
    const span = Math.abs(toY.value - fromY.value)
    const rawP = span > 1 ? Math.abs(lensY.value - fromY.value) / span : 1
    const p = Math.min(1, Math.max(0, rawP))
    const midBell = 4 * p * (1 - p)
    return {
      opacity: lensVisible.value,
      height: lensH.value,
      transform: [
        { translateY: lensY.value },
        { scaleX: 1 - midBell * 0.015 },
        { scaleY: 1 + midBell * 0.06 },
      ],
    }
  }, [fromY, lensH, lensVisible, lensY, toY])

  const [loading, setLoading] = useState(false)
  const revision = useRef(0)
  const openedRequest = useRef(openRequest)
  const lastViewport = useRef({ width, height })
  const lastSuccessRef = useRef<ModelCatalogFetchRecord | null>(null)
  const readNow = now ?? Date.now
  const currentFingerprint = catalogChannelFingerprint(catalog, channelKey)
  useEffect(() => {
    if (lastViewport.current.width === width && lastViewport.current.height === height) return
    lastViewport.current = { width, height }
    setPosition(null)
  }, [width, height])
  const readCatalog = useCallback((refresh = false) => {
    const request = ++revision.current
    setFailed(false)
    setLoading(true)
    const fail = () => {
      if (request === revision.current) {
        lastSuccessRef.current = null
        setFailed(true)
      }
    }
    void port.read({
      refresh,
      onCached: (cached) => { if (request === revision.current) setSnapshot({ port, catalog: cached }) },
    }).then((next) => {
      if (request !== revision.current) return
      if (next.status === 'failed') {
        lastSuccessRef.current = null
        setFailed(true)
      } else {
        lastSuccessRef.current = {
          portIdentity: port,
          fingerprint: catalogChannelFingerprint(next, channelKey),
          fetchedAtMs: readNow(),
          catalog: next,
        }
        setSnapshot({ port, catalog: next })
      }
      onCatalog?.(next)
    }, fail).finally(() => { if (request === revision.current) setLoading(false) })
  }, [port, onCatalog, channelKey, readNow])
  const computeMenuPosition = useCallback(
    (anchorX: number, anchorY: number, anchorWidth: number, rootX = 0, rootY = 0, rootWidth = width, rootHeight = height) => {
      if (rootHeight <= 0 || anchorWidth <= 0) return null
      const x = anchorX - rootX
      const y = anchorY - rootY
      const buttonHeight = 38
      const spaceAbove = y - 24
      const spaceBelow = rootHeight - (y + buttonHeight) - 24
      const left = Math.max(14, Math.min(x + (anchorWidth - menuWidth) / 2, rootWidth - menuWidth - 14))
      if (spaceAbove < 180 && spaceBelow > spaceAbove) {
        return {
          left,
          top: Math.max(0, y + buttonHeight + 10),
          maxHeight: Math.min(272, Math.max(0, spaceBelow)),
        }
      }
      return {
        left,
        bottom: Math.max(0, rootHeight - y + 10),
        maxHeight: Math.min(272, Math.max(0, spaceAbove)),
      }
    },
    [height, menuWidth, width],
  )
  const applyMenuPosition = useCallback(
    (next: { left: number; bottom?: number; top?: number; maxHeight: number } | null) => {
      if (next === null) return
      setPosition((prev) =>
        prev && prev.left === next.left && prev.bottom === next.bottom && prev.top === next.top && prev.maxHeight === next.maxHeight ? prev : next,
      )
    },
    [],
  )
  const open = useCallback(() => {
    const button = anchor.current
    let openedSync = false
    if (button && typeof button.measureInWindow === 'function') {
      button.measureInWindow((anchorX, anchorY, anchorWidth) => {
        applyMenuPosition(computeMenuPosition(anchorX, anchorY, anchorWidth))
        openedSync = true
        setExpanded(true)
      })
    }
    if (!openedSync) {
      setExpanded(true)
    }
  }, [applyMenuPosition, computeMenuPosition])
  useEffect(() => {
    if (!expanded) return undefined
    if (shouldReuseCatalogSnapshot({
      lastSuccess: lastSuccessRef.current,
      portIdentity: port,
      currentFingerprint,
      failed,
      nowMs: readNow(),
    })) {
      return undefined
    }
    readCatalog()
    return undefined
  }, [expanded, readCatalog, port, currentFingerprint, failed, readNow])
  useEffect(() => {
    if (openedRequest.current === openRequest) return
    openedRequest.current = openRequest
    if (openRequest !== undefined) open()
  }, [open, openRequest])
  useEffect(() => () => { revision.current += 1 }, [port])
  const positionMenu = useCallback(() => {
    const root = modalRoot.current
    const button = anchor.current
    if (!root || !button) return
    root.measureInWindow((rootX, rootY, rootWidth, rootHeight) => {
      button.measureInWindow((anchorX, anchorY, anchorWidth) => {
        if (modalRoot.current !== root || anchor.current !== button) return
        applyMenuPosition(computeMenuPosition(anchorX, anchorY, anchorWidth, rootX, rootY, rootWidth, rootHeight))
      })
    })
  }, [applyMenuPosition, computeMenuPosition])
  useEffect(() => {
    if (expanded) positionMenu()
  }, [expanded, height, positionMenu])

  useEffect(() => {
    if (!expanded) return
    let frame: number | undefined
    const afterKeyboardLayout = () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(positionMenu)
    }
    const unsubscribe = subscribeToKeyboardLayoutChange(afterKeyboardLayout)
    return () => {
      unsubscribe()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [expanded, positionMenu])

  const useSameWindowGlass = popoverPortal !== null
  const domPopoverShadow = isDomHost()
    ? ({
        boxShadow: isDark
          ? '0 16px 40px rgba(0, 0, 0, 0.48)'
          : '0 14px 36px rgba(0, 0, 0, 0.11), 0 2px 8px rgba(0, 0, 0, 0.04)',
      } as const)
    : null

  const popoverOverlayContent = useMemo(() => {
    if (!expanded) return null
    return (
      <View ref={modalRoot} collapsable={false} onLayout={positionMenu} style={StyleSheet.absoluteFill}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭模型菜单"
          onPress={close}
          style={StyleSheet.absoluteFill}
        />
        {position === null ? null : (
          <Reanimated.View
            style={[
              {
                position: 'absolute',
                left: position.left,
                ...(position.top !== undefined ? { top: position.top } : { bottom: position.bottom }),
                width: menuWidth,
                maxHeight: position.maxHeight,
                borderRadius: 24,
              },
              useSameWindowGlass
                ? elevationStyle({
                    color: isDark ? 'rgba(0, 0, 0, 0.58)' : 'rgba(15, 23, 42, 0.16)',
                    offsetHeight: 12,
                    radius: 30,
                    opacity: isDark ? 0.42 : 0.13,
                    elevation: 0,
                  })
                : null,
              domPopoverShadow,
              popoverUnfoldStyle,
            ]}
          >
            <GlassSurface
              variant="popup"
              material="regular"
              surfaceScope={useSameWindowGlass ? 'same-window' : 'modal-window'}
              radius={24}
              tintColor={isDark ? 'rgba(34, 34, 34, 0.88)' : 'rgba(250, 250, 250, 0.88)'}
              fallbackBackgroundColor={isDark ? 'rgba(34, 34, 34, 0.94)' : 'rgba(250, 250, 250, 0.94)'}
              borderColor={isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.07)'}
              testID={COMPOSER_MODEL_PICKER_IDS.menu}
              style={{ maxHeight: position.maxHeight }}
            >
              {/* 冷调冰晶极光层，单一外轮廓描边确保在纯白与流光背景下均零双圈错位 */}
              <View pointerEvents="none" style={StyleSheet.absoluteFill}>
                {ambientWash}
              </View>
              <View accessibilityViewIsModal style={{ maxHeight: position.maxHeight, backgroundColor: 'transparent' }}>
                <ScrollView
                  keyboardShouldPersistTaps="handled"
                  overScrollMode="never"
                  bounces={false}
                  showsVerticalScrollIndicator={false}
                  style={{ flexGrow: 0, backgroundColor: 'transparent' }}
                  contentContainerStyle={{ padding: 7, position: 'relative' }}
                >
                  {/* 液态水滴选中透镜：随切换在选项间弹性滑行并呈现弯月面高光放大质感 */}
                  {lensMeasured ? (
                    <Reanimated.View
                      pointerEvents="none"
                      style={[
                        styles.slidingLens,
                        slidingLensStyle,
                      ]}
                    >
                      <GlassSurface
                        variant="control"
                        material="clear"
                        surfaceScope="nested"
                        interactive
                        radius={15}
                        tintColor={isDark ? 'rgba(255, 255, 255, 0.115)' : 'rgba(0, 0, 0, 0.058)'}
                        fallbackBackgroundColor={isDark ? 'rgba(255, 255, 255, 0.115)' : 'rgba(0, 0, 0, 0.058)'}
                        bordered
                        style={StyleSheet.absoluteFill}
                      />
                    </Reanimated.View>
                  ) : null}

                  {loading ? (
                    <Text accessibilityLiveRegion="polite" style={{ color: tokens.color.textSecondary, padding: 12 }}>
                      {catalog ? (chinese ? '正在刷新模型…' : 'Refreshing models…') : (chinese ? '正在加载模型…' : 'Loading models…')}
                    </Text>
                  ) : null}
                  {failed || catalog?.retryable === true ? (
                    <Pressable accessibilityRole="button" onPress={() => readCatalog(true)} style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 14 }}>
                      <Text accessibilityLiveRegion="polite" style={{ color: tokens.color.text, fontWeight: '500' }}>{chinese ? '无法读取模型，重试' : 'Could not load models. Retry'}</Text>
                    </Pressable>
                  ) : null}
                  {catalog?.currentUnavailable ? (
                    <Text accessibilityLiveRegion="polite" style={{ color: tokens.color.textSecondary, padding: 12 }}>
                      {chinese ? `当前模型 ${catalog.current} 已不可用` : `Current model ${catalog.current} is unavailable`}
                    </Text>
                  ) : null}
                  {!loading && !failed && catalog && catalog.options.length === 0 ? (
                    <Text accessibilityLiveRegion="polite" style={{ color: tokens.color.textSecondary, padding: 12 }}>
                      {catalog.status === 'unconfigured'
                        ? (chinese ? '暂时无法读取模型目录' : 'Model directory unavailable')
                        : (chinese ? '没有可用模型' : 'No models available')}
                    </Text>
                  ) : null}
                  {catalog?.options.map((model) => {
                    const details = catalog.modelDetails?.get(model)
                    const multiplier = model === catalog.billingBaselineModel ? 1 : catalog.billingMultipliers?.get(model)
                    const selected = model === catalog.current
                    const disabled = saving || (!catalog.choose && !selected)
                    return (
                      <ModelGlassOptionRow
                        key={model}
                        model={model}
                        displayName={details?.displayName?.trim() || model}
                        multiplier={multiplier}
                        selected={selected}
                        lensMeasured={lensMeasured}
                        disabled={disabled}
                        isDark={isDark}
                        textColor={tokens.color.text}
                        secondaryColor={tokens.color.textSecondary}
                        onLayout={(event) => {
                          const { y, height: rowH } = event.nativeEvent.layout
                          setRowLayouts((prev) => {
                            const cur = prev[model]
                            if (cur !== undefined && cur.y === y && cur.height === rowH) return prev
                            return { ...prev, [model]: { y, height: rowH } }
                          })
                        }}
                        onPress={() => {
                          if (model === catalog.current) { close(); return }
                          if (!catalog.choose) return
                          setSaving(true)
                          void catalog.choose(model).then((saved) => {
                            if (!saved) { setFailed(true); return }
                            revision.current += 1
                            setLoading(false)
                            const next = { ...catalog, current: model, currentUnavailable: false }
                            if (lastSuccessRef.current !== null && lastSuccessRef.current.portIdentity === port) {
                              lastSuccessRef.current = { ...lastSuccessRef.current, catalog: next }
                            }
                            setSnapshot({ port, catalog: next })
                            onCatalog?.(next)
                            close()
                          }, () => setFailed(true)).finally(() => setSaving(false))
                        }}
                      />
                    )
                  })}
                </ScrollView>
              </View>
            </GlassSurface>
          </Reanimated.View>
        )}
      </View>
    )
  }, [
    ambientWash,
    catalog,
    chinese,
    close,
    domPopoverShadow,
    expanded,
    failed,
    isDark,
    lensMeasured,
    loading,
    menuWidth,
    onCatalog,
    popoverUnfoldStyle,
    port,
    position,
    positionMenu,
    readCatalog,
    saving,
    slidingLensStyle,
    tokens.color.text,
    tokens.color.textSecondary,
    useSameWindowGlass,
  ])

  useEffect(() => {
    if (popoverPortal === null) return undefined
    popoverPortal.setLayer(portalKey, popoverOverlayContent)
    return () => {
      popoverPortal.setLayer(portalKey, null)
    }
  }, [popoverOverlayContent, popoverPortal, portalKey])

  return (
    <View style={{ width: orbSize, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <Pressable
        collapsable={false}
        ref={(button) => {
          anchor.current = button
          if (usesWebChatRenderer()) setWebAriaExpanded(button, expanded)
        }}
        accessibilityRole="button"
        accessibilityLabel="选择模型"
        accessibilityState={{ expanded }}
        hitSlop={6}
        onPress={() => {
          if (expanded) close()
          else open()
        }}
        onPressIn={() => {
          triggerScale.value = reducedMotion ? 0.95 : withSpring(0.95, tokens.motion.springPress)
        }}
        onPressOut={() => {
          triggerScale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
        }}
      >
        {({ pressed }) => (
          <Reanimated.View
            style={[
              styles.triggerOrb,
              {
                width: orbSize,
                height: orbSize,
                borderRadius: orbSize / 2,
                backgroundColor: expanded || pressed
                  ? (isDark ? 'rgba(255, 255, 255, 0.165)' : 'rgba(0, 0, 0, 0.092)')
                  : (isDark ? 'rgba(255, 255, 255, 0.072)' : 'rgba(0, 0, 0, 0.045)'),
              },
              liquidGlassRimStyle(isDark, expanded ? 'active' : 'control'),
              triggerAnimatedStyle,
            ]}
          >
            {triggerSheen}
            <Svg width={18} height={18} viewBox="0 0 24 24" fill="none">
              <Path d="M12 3l9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5" stroke={iconColor} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
            </Svg>
          </Reanimated.View>
        )}
      </Pressable>
      {!useSameWindowGlass && expanded ? (
        <Modal transparent statusBarTranslucent navigationBarTranslucent visible onShow={positionMenu} onRequestClose={close}>
          {popoverOverlayContent}
        </Modal>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  triggerOrb: {
    position: 'relative',
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    alignItems: 'center',
  },

  slidingLens: {
    position: 'absolute',
    left: 7,
    right: 7,
    top: 0,
    borderRadius: 16,
  },
  optionRow: {
    minHeight: 46,
    paddingHorizontal: 13,
    borderRadius: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  multiplierPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
})
