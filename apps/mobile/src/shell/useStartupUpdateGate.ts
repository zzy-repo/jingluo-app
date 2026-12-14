/**
 * 启动更新门禁的 React 挂载点：冷启动跑一次 `checkStartupUpdateGate`，把结果交给根布局。
 *
 * 为什么是 hook 而不是塞进 `_layout` 的某个 effect：根布局已经很长（启动四态 + 救急页），
 * 门禁的「什么时候问、问不到怎么办」单独放这里，根布局只读返回值。
 *
 * 检查失败不等于已是最新：`checked` 带出检查结果，供根布局记录到帮助与反馈的近期故障诊断。
 * 放行策略不变：检查失败不拦人，只有服务端确认要求更新时才触发强制更新门禁。
 *
 * 版本号 / 变体 / 平台取法与 `services/appUpdate.ts` 的 `bundledApp()` / `currentVariant()` 同口径，
 * 但**不 import 那个文件**：它顶层登记了 Capacitor 原生桥，RN 里不能加载。
 */
import { useEffect, useRef, useState } from 'react'
import { AppState, Platform } from 'react-native'

import { createReleaseManifestPort } from './adapters/updates.js'
import {
  checkStartupUpdateGate,
  defaultChannelForVersion,
  NO_UPDATE_GATE,
  shouldRecheckUpdateGateOnForeground,
} from './updateGateRuntime.js'
import type { StartupUpdateCheckResult } from './updateGateRuntime.js'

/** 构建期注入的本机版本（Metro 预注入脚本 / app.config 同源）；缺失时读成 0 → 闸门 none。 */
export const installedVersion = (): { readonly name: string; readonly code: number } => ({
  name: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
  code: typeof __APP_VERSION_CODE__ !== 'undefined' ? __APP_VERSION_CODE__ : 0,
})

const runProductionCheck = async (): Promise<StartupUpdateCheckResult> => {
  const installed = installedVersion()
  return checkStartupUpdateGate({
    port: createReleaseManifestPort(),
    installedVersionCode: installed.code,
    variant: typeof __INTERNAL_BUILD__ !== 'undefined' && __INTERNAL_BUILD__ ? 'internal' : 'standard',
    // 渠道：移动端没有 `localStorage`，真源读（`resolveUpdateChannel`）必然回落到默认值，
    // 所以直接取默认渠道 —— 也避免一条逃出本包根的跨包相对 import（MONO-CROSS-PKG-REL）。
    channel: defaultChannelForVersion(installed.name),
    platform: Platform.OS,
    now: () => Date.now(),
  })
}

/** 检查期间没有结论可言：`null` = 还在查（既不能说「查过了」，也不能说「没查成」） */
const CHECKING: StartupUpdateCheckResult | null = null

/**
 * 返回门禁结果 + 这次到底查成了没有；`null` = 还在查。
 *
 * `gate.forced === false` 恒成立时也不代表「已是最新」：要么查过无需更新（`checked: true`），
 * 要么根本没查成（`checked: false`）。根布局只读这两项，自己不判档位。
 */
const NON_ANDROID_IDLE_GATE: StartupUpdateCheckResult = Object.freeze({
  gate: NO_UPDATE_GATE,
  checked: true,
})

export const useStartupUpdateGate = (): StartupUpdateCheckResult | null => {
  // Web 与 iOS 无需拉取 Android APK 更新清单 releases.json（刷新/商店即最新，且省去一次跨源冷连接请求）
  const [result, setResult] = useState<StartupUpdateCheckResult | null>(() =>
    Platform.OS === 'android' ? CHECKING : NON_ANDROID_IDLE_GATE,
  )
  const inFlightRef = useRef(false)
  const lastAttemptAtRef = useRef<number | null>(null)
  useEffect(() => {
    if (Platform.OS !== 'android') {
      return
    }
    let alive = true
    const runCheck = (): void => {
      if (inFlightRef.current) {
        return
      }
      inFlightRef.current = true
      lastAttemptAtRef.current = Date.now()
      void runProductionCheck()
        .then((next) => {
          if (!alive) {
            return
          }
          // Preserve an already active forced state if a foreground re-check fails due to transient offline error.
          setResult((prev) => (!next.checked && prev?.gate.forced ? prev : next))
        })
        .catch(() => {
          // `checkStartupUpdateGate` 自称永不抛；真抛了也如实记成「没查成」，不装成查过了
          if (alive) {
            setResult((prev) => (prev?.gate.forced ? prev : { gate: NO_UPDATE_GATE, checked: false }))
          }
        })
        .finally(() => {
          inFlightRef.current = false
        })
    }

    runCheck()

    let previousState: string = AppState?.currentState ?? 'active'
    const sub =
      typeof AppState?.addEventListener === 'function'
        ? AppState.addEventListener('change', (nextState) => {
            const shouldCheck = shouldRecheckUpdateGateOnForeground({
              nextState,
              previousState,
              inFlight: inFlightRef.current,
              lastAttemptAt: lastAttemptAtRef.current,
              now: Date.now(),
            })
            previousState = nextState
            if (shouldCheck) {
              runCheck()
            }
          })
        : null

    return () => {
      alive = false
      sub?.remove?.()
    }
  }, [])
  return result
}
