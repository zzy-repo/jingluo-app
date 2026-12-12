import { useEffect, useRef, useState } from 'react'
import { Animated, Easing, Modal, StyleSheet, View, useWindowDimensions } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { WebView } from 'react-native-webview'
import { AppText, Button, GlassSurface, elevationStyle, testId, useGlassModalBackdropEffect, useTokens, useUiTheme } from '@jingluo/ui-native'

import { shareBrowserUserAgent } from './hostCapabilityAdapter.js'
import { canonicalSharePage, isAllowedShareNavigation, readShareBridge, SHARE_BROWSER_TIMEOUT, shareCaptureScript, shareReadScript } from './shareBrowserBridge.js'
import type { ShareFetchResponse } from './shareLinkImport.js'

const SHARE_BROWSER_USER_AGENT = shareBrowserUserAgent()

interface Props {
  readonly page: string
  readonly t: (key: string) => string
  readonly stage: 'validate' | 'write' | null
  readonly onClose: () => void
  readonly onRead: (response: ShareFetchResponse) => void
}
let nextAttempt = 0

export const ShareBrowserDialog = ({ page, t, stage, onClose, onRead }: Props) => {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  useGlassModalBackdropEffect(isLiquidGlass)
  const { height: windowHeight } = useWindowDimensions()
  const web = useRef<WebView<unknown>>(null)
  const active = useRef(false)
  const loaded = useRef(false)
  const attempt = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [ready, setReady] = useState(false)
  const [reading, setReading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [httpStatus, setHttpStatus] = useState<number | null>(null)
  const invalidate = () => {
    attempt.current = null
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }
  useEffect(() => {
    active.current = true
    return () => { active.current = false; invalidate() }
  }, [])
  const close = () => { active.current = false; invalidate(); onClose() }
  const fail = () => { invalidate(); setReading(false); setFailed(true); loaded.current = false; setReady(false) }
  const reloadPage = () => {
    if (reading || stage !== null) return
    invalidate()
    loaded.current = false
    setReady(false)
    setFailed(false)
    setHttpStatus(null)
    web.current?.reload()
  }
  const progress = useRef(new Animated.Value(0)).current
  const loading = !failed && (!ready || reading || stage !== null)
  useEffect(() => {
    if (ready || failed) return
    const deadline = setTimeout(() => { loaded.current = false; setFailed(true) }, SHARE_BROWSER_TIMEOUT)
    return () => clearTimeout(deadline)
  }, [ready, failed])
  const stageLabel = t(failed ? 'shareFetchFailed' : httpStatus === 429 ? 'shareRateLimited' : stage === 'write' ? 'shareProgressWrite' : stage === 'validate' ? 'shareProgressValidate' : reading ? 'shareProgressRead' : !ready ? 'shareProgressOpen' : 'shareBrowserDescription')
  useEffect(() => {
    if (!loading) return
    const animation = Animated.loop(Animated.timing(progress, { toValue: 1, duration: 1000, easing: Easing.linear, useNativeDriver: true, isInteraction: false }))
    animation.start()
    return () => { animation.stop(); progress.setValue(0) }
  }, [loading, progress])
  const webViewHeight = Math.max(240, Math.min(420, Math.round(windowHeight * 0.48)))
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <SafeAreaView accessibilityViewIsModal style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 16, backgroundColor: tokens.color.overlay }}>
        <View
          style={[
            { width: '100%', maxWidth: 460, padding: 16, gap: 12, overflow: 'hidden' },
            isLiquidGlass
              ? {
                  borderRadius: 28,
                  backgroundColor: 'transparent',
                  borderWidth: 0,
                  ...elevationStyle({
                    color: isDark ? '#000000' : '#0f172a',
                    offsetHeight: 12,
                    radius: 30,
                    opacity: isDark ? 0.42 : 0.13,
                    elevation: 0,
                  }),
                }
              : { borderRadius: 20, backgroundColor: tokens.color.bg },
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
        <View accessibilityLiveRegion="polite"><AppText>{stageLabel}</AppText></View>
        {loading && <View accessibilityRole="progressbar" accessibilityLabel={stageLabel} style={{ height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: tokens.color.selectorFill }}>
          <Animated.View style={{ width: '36%', height: 6, borderRadius: 3, backgroundColor: tokens.color.text, transform: [{ translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [-150, 460] }) }] }} />
        </View>}
        {/* 可见同源页面视图：便于用户确认分享内容正常加载（如需页面验证可由用户本人操作），确认后再读取导入。 */}
        <View style={{ height: webViewHeight, borderRadius: 12, overflow: 'hidden', borderWidth: 1, borderColor: tokens.color.borderSoft, backgroundColor: tokens.color.bg }}>
        <WebView
          ref={web}
          source={{ uri: page }}
          {...(SHARE_BROWSER_USER_AGENT === undefined ? {} : { userAgent: SHARE_BROWSER_USER_AGENT })}
          injectedJavaScriptBeforeContentLoaded={shareCaptureScript(page)}
          originWhitelist={['https://*']}
          onShouldStartLoadWithRequest={(request) => {
            if (request.isTopFrame === false) return true
            if (isAllowedShareNavigation(request.url, page)) return true
            return false
          }}
          javaScriptEnabled
          domStorageEnabled
          sharedCookiesEnabled
          thirdPartyCookiesEnabled={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          setSupportMultipleWindows={false}
          onLoadStart={(event) => {
            if (canonicalSharePage(event.nativeEvent.url) === page) {
              setFailed(false)
              setHttpStatus(null)
            }
          }}
          onNavigationStateChange={(state) => {
            const onSharePage = canonicalSharePage(state.url) === page
            if (onSharePage && !state.loading) {
              loaded.current = true
              setReady(true)
              setFailed(false)
            } else if (!onSharePage) {
              // 同源 SPA 跳离当前分享页时立即复位 ready/loaded，若正在读取则立刻结算失败不挂死 31s（INV-09）。
              loaded.current = false
              setReady(false)
              if (reading) {
                fail()
              }
            }
          }}
          onLoadEnd={(event) => {
            const onSharePage = canonicalSharePage(event.nativeEvent.url) === page
            loaded.current = onSharePage
            setReady(onSharePage)
            if (onSharePage) setFailed(false)
          }}
          onHttpError={(event) => {
            const errUrl = event.nativeEvent.url
            if (typeof errUrl === 'string' && errUrl !== '' && canonicalSharePage(errUrl) !== page && ready) {
              return
            }
            if (event.nativeEvent.statusCode >= 400) {
              setHttpStatus(event.nativeEvent.statusCode)
            }
          }}
          onError={(event) => {
            // 仅主文档导航出错时 fail；已被放行的第三方子帧失败不应毁掉已就绪的主分享页（INV-09）。
            const failingUrl = (event.nativeEvent as { url?: unknown } | undefined)?.url
            if (typeof failingUrl === 'string' && failingUrl !== '' && canonicalSharePage(failingUrl) !== page && ready) {
              return
            }
            fail()
          }}
          onMessage={(event) => {
            const id = attempt.current
            if (!active.current || !loaded.current || id === null) return
            const response = readShareBridge(event.nativeEvent.data, event.nativeEvent.url, page, id)
            if (response === null) return
            active.current = false
            invalidate()
            onRead(response)
          }}
        />
        </View>
        {stage === null && <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
          <Button testID={testId('settings', 'shareBrowserCancel')} label={t('cancel')} variant="secondary" onPress={close} />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button testID={testId('settings', 'shareBrowserRetry')} label={t('retry')} variant="secondary" disabled={reading} onPress={reloadPage} />
            <Button testID={testId('settings', 'shareBrowserConfirm')} label={t(reading ? 'shareLoading' : 'shareBrowserConfirm')} disabled={!ready || reading} onPress={() => {
              if (!active.current || !loaded.current || attempt.current !== null || web.current === null) return
              // Correlation for a single UI attempt; not authentication of scripts on the trusted DeepSeek origin.
              const id = `${Date.now()}-${++nextAttempt}-${Math.random().toString(36).slice(2)}`
              attempt.current = id
              setFailed(false)
              setReading(true)
              timer.current = setTimeout(fail, SHARE_BROWSER_TIMEOUT + 1000)
              web.current.injectJavaScript(shareReadScript(page, id))
            }} />
          </View>
        </View>}
        </View>
      </SafeAreaView>
    </Modal>
  )
}
