import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react'
import { Modal, Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native'
import { useTokens } from '@jingluo/ui-native'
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

export function ClassicComposerModelPicker({ port, chinese = true, initialCatalog, onCatalog, openRequest, channelKey, now }: {
  readonly port: NonNullable<ChatDrawerPorts['composerModels']>
  readonly chinese?: boolean
  readonly initialCatalog?: ComposerModelCatalog | null
  readonly onCatalog?: (catalog: ComposerModelCatalog) => void
  readonly openRequest?: number
  readonly channelKey?: string
  readonly now?: () => number
}) {
  const tokens = useTokens()
  const { width, height } = useWindowDimensions()
  const anchor = useRef<ComponentRef<typeof Pressable> | null>(null)
  const modalRoot = useRef<ComponentRef<typeof View>>(null)
  const [expanded, setExpanded] = useState(false)
  const [position, setPosition] = useState<{ left: number; bottom: number; maxHeight: number } | null>(null)
  const menuWidth = Math.min(280, width - 32)
  const [snapshot, setSnapshot] = useState<{ port: typeof port; catalog: ComposerModelCatalog } | null>(null)
  const catalog = (snapshot?.port === port ? snapshot.catalog : null) ?? initialCatalog ?? null
  const iconColor = expanded ? tokens.color.brandText : tokens.color.text
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const close = () => {
    setExpanded(false)
  }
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
      return {
        left: Math.max(16, Math.min(x + (anchorWidth - menuWidth) / 2, rootWidth - menuWidth - 16)),
        bottom: Math.max(0, rootHeight - y + 8),
        maxHeight: Math.min(260, Math.max(0, y - 24)),
      }
    },
    [height, menuWidth, width],
  )
  const applyMenuPosition = useCallback(
    (next: { left: number; bottom: number; maxHeight: number } | null) => {
      if (next === null) return
      setPosition((prev) =>
        prev && prev.left === next.left && prev.bottom === next.bottom && prev.maxHeight === next.maxHeight ? prev : next,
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

  return (
    <View style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <Pressable collapsable={false} ref={(button) => {
        anchor.current = button
        if (usesWebChatRenderer()) setWebAriaExpanded(button, expanded)
      }} accessibilityRole="button" accessibilityLabel="选择模型" accessibilityState={{ expanded }} hitSlop={5} onPress={open}
        style={({ pressed }) => ({ backgroundColor: expanded ? tokens.color.ghostActiveFill : pressed ? tokens.color.interactiveHover : 'transparent', borderRadius: tokens.radius.capsule, width: 34, height: 34, justifyContent: 'center', alignItems: 'center' })}>
        <Svg width={18} height={18} viewBox="0 0 24 24" fill="none">
          <Path d="M12 3l9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5" stroke={iconColor} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
        </Svg>
      </Pressable>
      <Modal transparent statusBarTranslucent navigationBarTranslucent visible={expanded} onShow={positionMenu} onRequestClose={close}>
        <View ref={modalRoot} collapsable={false} onLayout={positionMenu} style={{ flex: 1 }}>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭模型菜单" onPress={close} style={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 }} />
          {position === null ? null : <View accessibilityViewIsModal testID={COMPOSER_MODEL_PICKER_IDS.menu} style={{ position: 'absolute', left: position.left, bottom: position.bottom, width: menuWidth, maxHeight: position.maxHeight, backgroundColor: tokens.color.bg, borderRadius: 18, borderWidth: 1, borderColor: tokens.color.border, ...tokens.shadow.popover }}>
            <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0 }} contentContainerStyle={{ padding: 6 }}>
              {loading ? (
                <Text accessibilityLiveRegion="polite" style={{ color: tokens.color.textSecondary, padding: 12 }}>
                  {catalog ? (chinese ? '正在刷新模型…' : 'Refreshing models…') : (chinese ? '正在加载模型…' : 'Loading models…')}
                </Text>
              ) : null}
              {failed || catalog?.retryable === true ? (
                <Pressable accessibilityRole="button" onPress={() => readCatalog(true)} style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 14 }}>
                  <Text accessibilityLiveRegion="polite" style={{ color: tokens.color.brandText }}>{chinese ? '无法读取模型，重试' : 'Could not load models. Retry'}</Text>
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
                  <Pressable key={model} accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled}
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
                    }} style={({ pressed }) => ({
                      minHeight: 44,
                      paddingHorizontal: 12,
                      borderRadius: 12,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      backgroundColor: selected ? tokens.color.ghostActiveFill
                        : pressed ? tokens.color.interactiveHover : undefined,
                    })}>
                    <Text numberOfLines={1} style={{ flex: 1, color: tokens.color.text, fontSize: 14, fontWeight: selected ? '600' : '400' }}>
                      {details?.displayName?.trim() || model}
                    </Text>
                    {multiplier === undefined ? null : (
                      <Text style={{ color: selected ? tokens.color.brandText : tokens.color.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'] }}>
                        {`×${multiplier}`}
                      </Text>
                    )}
                    <View testID={selected ? COMPOSER_MODEL_PICKER_IDS.selected : undefined} style={{ width: 16, alignItems: 'center' }}>
                      {selected ? <IconCheckOutline16 size={14} color={tokens.color.brandText} /> : null}
                    </View>
                  </Pressable>
                )
              })}
            </ScrollView>
          </View>}
        </View>
      </Modal>
    </View>
  )
}
