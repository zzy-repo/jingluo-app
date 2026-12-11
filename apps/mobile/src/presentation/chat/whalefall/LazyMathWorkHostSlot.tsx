import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { Platform } from 'react-native'
import { RichHostPoolManager } from '@whalefall/renderer/core'
import { GraphicsWorkHost } from '@whalefall/renderer/native'

import { createMermaidStage } from './math-mermaid/mermaid-stage.js'
import { setNormalChatGraphicsRuntime } from './math-mermaid/normal-chat-graphics-runtime.js'
import { isWhaleFallRendererEnabled } from './rendererFeatureFlag.js'

let cachedSlotComponent: ComponentType | null = null

/**
 * 冷启动保护包装组件（护栏 2）：
 * - 在 `InteractionManager.runAfterInteractions()` 之后再异步加载 `<MathWorkHostSlot />`
 *   并延迟初始化共享图形工作宿主，不阻塞应用入口首屏渲染与可交互响应；
 * - 为 `GraphicsWorkHost` 分配独立的 `RichHostPoolManager({ maxBackgroundHosts: 1, maxActiveViewers: 1 })`，
 *   防止任意气泡 `ContentSurface.dispose()` 调用全局池 `releaseByScope()` 时轮转 `sessionNonce` 误杀在途 Mermaid 租约；
 * - Web 平台直接静默返回 null。
 */
export function LazyMathWorkHostSlot(): ReactNode {
  const [SlotComponent, setSlotComponent] = useState<ComponentType | null>(() => cachedSlotComponent)
  const runtimeInitializedRef = useRef(false)

  useEffect(() => {
    if (Platform.OS === 'web' || !isWhaleFallRendererEnabled()) {
      return undefined
    }
    if (!runtimeInitializedRef.current) {
      runtimeInitializedRef.current = true
      const pool = new RichHostPoolManager({ maxBackgroundHosts: 1, maxActiveViewers: 1 })
      const host = new GraphicsWorkHost(pool)
      const stage = createMermaidStage(host)
      setNormalChatGraphicsRuntime(host, stage)
    }
    if (cachedSlotComponent !== null) {
      return undefined
    }
    let active = true
    let rafId: number | null = null
    let timerId: ReturnType<typeof setTimeout> | null = null
    rafId = requestAnimationFrame(() => {
      timerId = setTimeout(() => {
        if (!active) return
        void import('./math-mermaid/MathWorkHostSlot.js').then((mod) => {
          cachedSlotComponent = mod.MathWorkHostSlot as ComponentType
          if (active) {
            setSlotComponent(() => cachedSlotComponent)
          }
        })
      }, 120)
    })
    return () => {
      active = false
      if (rafId !== null) cancelAnimationFrame(rafId)
      if (timerId !== null) clearTimeout(timerId)
    }
  }, [])

  if (Platform.OS === 'web' || !isWhaleFallRendererEnabled() || SlotComponent === null) {
    return null
  }

  return <SlotComponent />
}
