import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { WebView } from 'react-native-webview'
import { testId } from '@jingluo/ui-native'

import { getMathHostManager } from './math-host-manager.js'
import { injectLockedMathEngine } from './math-work-host.js'
import { isMathAssetsReady, preloadMathAssets } from './offline-assets-loader.js'
import { nativeSlotTestId, useNativeWebViewSlot, useSharedWorkerSlot } from './shared-worker-slot.js'
import { WEBVIEW_KIND } from './webview-budget.js'
import { useWebviewBudget } from './webview-budget-react.js'
import { dispatchMathReply } from './webview-event-port.mjs'

interface MathBatch {
  readonly id: number
  readonly widthPx: number
  readonly workerKind?: string
}

export interface MathWorkHostSlotProps {
  readonly host?: ReturnType<typeof getMathHostManager>
}

export function MathWorkHostSlot({ host = getMathHostManager() }: MathWorkHostSlotProps): ReactNode {
  const [batch, setBatch] = useState<MathBatch | null>(() => host.activeBatch() as MathBatch | null)
  const [assetsReady, setAssetsReady] = useState<boolean>(() => isMathAssetsReady())

  useEffect(() => {
    return host.subscribe(() => setBatch(host.activeBatch() as MathBatch | null))
  }, [host])

  useEffect(() => {
    if (batch === null || assetsReady) return undefined
    let active = true
    void preloadMathAssets()
      .then(() => {
        if (active) setAssetsReady(true)
      })
      .catch(() => {
        if (active) host.handleHostError('MATH_WORK_HOST_LOAD_ERROR', batch.id)
      })
    return () => {
      active = false
    }
  }, [batch, assetsReady, host])

  const document_ = useMemo(() => {
    if (batch === null || !assetsReady) return null
    return host.activeBatchDocument() as { readonly html: string } | null
  }, [batch, host, assetsReady])

  const html = useMemo(() => {
    if (document_ === null || batch === null) return null
    try {
      return batch.workerKind === 'mathjax-svg' ? document_.html : injectLockedMathEngine(document_.html)
    } catch {
      return null
    }
  }, [document_, batch])

  const webPlatform = Platform.OS === 'web'
  const eligible = !webPlatform && batch !== null && html !== null
  const ticket = useNativeWebViewSlot(eligible, 'worker', batch?.id)
  const legacy = useSharedWorkerSlot(eligible && Platform.OS !== 'android')
  const granted = ticket !== null || legacy

  useWebviewBudget(WEBVIEW_KIND.MATH_TYPESET_HOST, batch?.id, eligible && granted)

  useEffect(() => {
    if (granted && eligible && batch !== null) {
      host.markMounted(batch.id)
    }
  }, [host, batch, granted, eligible])

  if (webPlatform || batch === null || html === null || !granted) {
    return null
  }

  return (
    <View pointerEvents="none" style={styles.slot} testID={testId('chat', 'mathWorkHost')}>
      <WebView
        key={`math-host/${String(batch.id)}`}
        testID={ticket === null ? 'lab-math-work-host' : nativeSlotTestId('lab-math-work-host', ticket)}
        style={{ width: batch.widthPx, height: 480, opacity: 0.01 }}
        source={{ html, baseUrl: 'about:blank' }}
        originWhitelist={['about:blank']}
        javaScriptEnabled
        domStorageEnabled={false}
        allowFileAccess={false}
        allowUniversalAccessFromFileURLs={false}
        incognito
        cacheEnabled={false}
        mixedContentMode="never"
        onMessage={(event) => dispatchMathReply(host, event?.nativeEvent?.data, batch.id)}
        onError={() => host.handleHostError('MATH_WORK_HOST_LOAD_ERROR', batch.id)}
        onHttpError={() => host.handleHostError('MATH_WORK_HOST_HTTP_ERROR', batch.id)}
        onRenderProcessGone={() => host.handleHostError('MATH_WORK_HOST_RENDERER_GONE', batch.id)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  slot: {
    position: 'absolute',
    left: -2000,
    top: 0,
    width: 400,
    height: 500,
    overflow: 'visible',
  },
})
