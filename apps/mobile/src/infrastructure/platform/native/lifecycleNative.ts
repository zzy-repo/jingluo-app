/** Android LifecyclePort (AppState host -> createWebLifecyclePort) & render-process event drain. */
import { capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'
import type { AppVisibility, ConnectivityHint, LifecyclePort } from '../lifecyclePort.js'
import { createWebLifecyclePort, type LifecycleHost } from '../lifecyclePortWeb.js'

export const RENDER_PROCESS_REPORT_PORT = 'renderProcessGuard'
export type AppStateHandle = { currentState?(): unknown; addListener?(event: 'change', listener: (state: unknown) => void): unknown }
export const toAppVisibility = (state: unknown): AppVisibility => (state === 'active' ? 'foreground' : 'background')

export const removeNativeSubscription = (subscription: unknown): void => {
  if (typeof subscription === 'function') { subscription(); return }
  if (subscription !== null && typeof subscription === 'object') {
    const remove = (subscription as { remove?: unknown }).remove
    if (typeof remove === 'function') remove.call(subscription)
  }
}

export const appStateLifecycleHost = (
  appState: AppStateHandle | null,
  connectivity: () => ConnectivityHint = () => 'unknown'
): LifecycleHost | null => {
  if (appState === null || typeof appState.currentState !== 'function') return null
  let hasEventState = false
  let latestEventState: unknown = undefined
  return {
    visibility: () => toAppVisibility(hasEventState ? latestEventState : appState.currentState?.()),
    connectivity,
    subscribe: (onChange) => {
      const addListener = appState.addListener
      if (addListener === undefined) return () => {}
      const subscription = addListener.call(appState, 'change', (nextState?: unknown) => {
        hasEventState = nextState !== undefined
        latestEventState = nextState
        onChange()
      })
      return () => { hasEventState = false; latestEventState = undefined; removeNativeSubscription(subscription) }
    },
  }
}

export type NativeLifecycleOptions = {
  appState: AppStateHandle | null
  connectivity?: () => ConnectivityHint
  connectivityRefreshMs?: number
  onBackgroundSuspend?: () => void
  onForegroundResume?: () => void
}

const invokeHook = (hook: (() => void) | undefined): void => {
  try { hook?.() } catch { /* hooks must not break lifecycle dispatch */ }
}

export const createNativeLifecyclePort = (options: NativeLifecycleOptions): LifecyclePort => {
  const baseHost = appStateLifecycleHost(options.appState, options.connectivity)
  if (baseHost === null) return createWebLifecyclePort({ host: null })
  const { connectivityRefreshMs: refreshMs, onBackgroundSuspend, onForegroundResume } = options
  if (refreshMs === undefined && onBackgroundSuspend === undefined && onForegroundResume === undefined) {
    return createWebLifecyclePort({ host: baseHost })
  }
  return createWebLifecyclePort({
    host: {
      ...baseHost,
      subscribe(onChange) {
        let timer: ReturnType<typeof setInterval> | undefined
        let lastVisibility = baseHost.visibility()
        const syncTimer = (vis: AppVisibility) => {
          if (refreshMs === undefined) return
          if (vis === 'foreground') timer ??= setInterval(onChange, refreshMs)
          else if (timer !== undefined) { clearInterval(timer); timer = undefined }
        }
        const unsubscribe = baseHost.subscribe(() => {
          const next = baseHost.visibility()
          const changed = next !== lastVisibility
          lastVisibility = next
          syncTimer(next)
          if (changed) invokeHook(next === 'background' ? onBackgroundSuspend : onForegroundResume)
          if (changed || (onBackgroundSuspend === undefined && onForegroundResume === undefined)) onChange()
        })
        syncTimer(lastVisibility)
        return () => { if (timer !== undefined) clearInterval(timer); unsubscribe() }
      },
    },
  })
}

export const RENDER_PROCESS_EVENT_NAMES: readonly string[] = [
  'webview_render_process_crashed', 'webview_render_process_killed',
  'webview_render_process_gone_ignored', 'webview_render_process_rebuild_failed',
]

export type RenderProcessGuardModule = { renderProcessEvents?(): Promise<unknown>; clear?(): Promise<unknown> }
export type RenderProcessEvent = { readonly at: number; readonly event: string; readonly didCrash: boolean; readonly detail: string }
export type RenderProcessWatermark = { read(): number; write(value: number): void }
export type NativeRenderProcessReporterOptions = { module: RenderProcessGuardModule | null; watermark?: RenderProcessWatermark | null }
export type RenderProcessDrain = { readonly events: readonly RenderProcessEvent[]; readonly dropped: number }

export class RenderProcessReportError extends Error {
  readonly kind = 'unreadable' as const
  constructor(message: string) { super(message); this.name = 'RenderProcessReportError' }
}

const eventOf = (raw: unknown): RenderProcessEvent | null => {
  if (raw === null || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const at = typeof r.at === 'number' ? r.at : Number.NaN
  if (!Number.isFinite(at) || at <= 0) return null
  return { at, event: typeof r.event === 'string' && r.event !== '' ? r.event : 'unknown', didCrash: r.didCrash === true, detail: typeof r.detail === 'string' ? r.detail : '' }
}

export type NativeRenderProcessReporter = { capability(): Capability; drain(): Promise<RenderProcessDrain> }

export const createNativeRenderProcessReporter = (options: NativeRenderProcessReporterOptions): NativeRenderProcessReporter => {
  const { module, watermark = null } = options
  const capability = (): Capability =>
    module === null || typeof module.renderProcessEvents !== 'function'
      ? capabilityBlocked('missing-bridge', '没有注入渲染进程事件读取口（renderProcessEvents）：JS 侧看不到记录')
      : capabilityAvailable('渲染进程事件来自原生落盘（RenderProcessEventStore）')
  return {
    capability,
    async drain(): Promise<RenderProcessDrain> {
      requireCapability(RENDER_PROCESS_REPORT_PORT, capability())
      if (module === null || module.renderProcessEvents === undefined) throw new RenderProcessReportError('没有注入渲染进程事件读取口')
      const raw = await module.renderProcessEvents()
      const eventsField = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>).events : undefined
      if (!Array.isArray(eventsField)) throw new RenderProcessReportError('原生 renderProcessEvents() 没有回 { events: [...] }：无法解读')
      let dropped = 0
      const parsed: RenderProcessEvent[] = []
      for (const item of eventsField) {
        const event = eventOf(item)
        if (event === null) dropped += 1
        else parsed.push(event)
      }
      const seen = watermark === null ? 0 : watermark.read()
      const events = parsed.filter((event) => event.at > seen)
      if (events.length > 0 && watermark !== null) {
        const latest = events.reduce((max, event) => Math.max(max, event.at), seen)
        if (latest > seen) watermark.write(latest)
      }
      return { events, dropped }
    },
  }
}
