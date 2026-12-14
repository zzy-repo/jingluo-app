/**
 * 强制更新弹窗：根布局挂一次，读 `ShellRuntime.updateGate`，只做渲染与应用内更新触发。
 *
 * 复用 `packages/ui-native` 的 `UpdateDialog`：`dismissible={false}` 时不渲染关闭钮、
 * 点遮罩与安卓返回键都无效。
 *
 * 点击「立即更新」优先走 `AppUpdatePort.apply`（应用内下载、展示进度、SHA-256 与签名校验后
 * 调起系统安装器）；缺少原生能力或目标包元信息不完整时兜底打开浏览器下载页。
 *
 * 次按钮「查看旧记录 / 导出备份」仅用于临时收起遮罩去读历史或备份导出（只读模式白名单，
 * 见 `features/updates/readOnlyMode.ts`）；收起不等于放行，主界面仍常驻「需要更新才能使用 / 点击更新」，
 * 写操作与付费均被拦截，点击「点击更新」或触发被拦截操作会立刻重新拉起本弹窗。
 */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Linking } from 'react-native'

import { UpdateDialog, updateSizeText } from '@jingluo/ui-native/update'
import { RELEASE_HOME_URL } from '../../../../src/services/updateManifest.js'
import { subscribeForcedUpdatePrompt } from './forcedUpdatePrompt.js'
import { useShellRuntime } from './providers.js'
import { installedVersion } from './useStartupUpdateGate.js'

const noop = (): void => undefined

const describeApplyError = (error: unknown): string => {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { readonly message?: unknown }).message
    if (typeof msg === 'string' && msg.trim() !== '') {
      return msg.trim().slice(0, 180)
    }
  }
  const raw = String(error).trim()
  return raw === '' ? '下载或安装失败，请重试或改用浏览器下载' : raw.slice(0, 180)
}

export function ForcedUpdateDialog(): ReactNode {
  const { updateGate, container } = useShellRuntime()
  const [minimized, setMinimized] = useState(false)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<{ readonly received: number; readonly total: number } | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const wasForcedRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const justForced = updateGate.forced && !wasForcedRef.current
    wasForcedRef.current = updateGate.forced
    if (justForced) {
      setMinimized(false)
      setErrorMessage(null)
    }
    if (!updateGate.forced) {
      setMinimized(false)
      setBusy(false)
      setProgress(null)
      setStatusMessage(null)
      setErrorMessage(null)
    }
  }, [updateGate.forced])

  useEffect(() => {
    return subscribeForcedUpdatePrompt(() => {
      if (!mountedRef.current) return
      setMinimized(false)
      setErrorMessage(null)
    })
  }, [])

  const targetRelease = updateGate.targetRelease ?? null
  const appUpdatePort = container?.ports.adapters.appUpdate ?? null
  const nativeUpdateReady =
    appUpdatePort !== null && container?.adapterCapabilities.appUpdate.status === 'available' && targetRelease !== null

  const openBrowserDownload = useCallback((): void => {
    const url = targetRelease?.url ?? RELEASE_HOME_URL
    void Linking.openURL(url).catch(noop)
    setErrorMessage(null)
    setStatusMessage('已在浏览器打开下载页，完成安装后即可正常使用。')
  }, [targetRelease])

  const handlePrimaryUpdate = useCallback((): void => {
    if (busy) return
    if (!nativeUpdateReady || appUpdatePort === null || targetRelease === null) {
      openBrowserDownload()
      return
    }
    setBusy(true)
    setErrorMessage(null)
    setProgress({ received: 0, total: targetRelease.size })
    setStatusMessage('正在下载新版本安装包...')
    void appUpdatePort
      .apply(
        {
          version: targetRelease.version,
          versionCode: targetRelease.versionCode,
          channel: targetRelease.channel,
          url: targetRelease.url,
          sha256: targetRelease.sha256,
          size: targetRelease.size,
        },
        {
          onProgress: (frame) => {
            if (!mountedRef.current) return
            setProgress({
              received: frame.receivedBytes,
              total: frame.totalBytes ?? targetRelease.size,
            })
            if (frame.phase === 'verifying') {
              setStatusMessage('正在校验安装包签名与 SHA-256...')
            } else if (frame.phase === 'installing') {
              setStatusMessage('正在调起系统安装器...')
            } else {
              setStatusMessage('正在下载新版本安装包...')
            }
          },
        },
      )
      .then(() => {
        if (!mountedRef.current) return
        setProgress(null)
        setStatusMessage('已打开系统安装器，请按提示完成安装（取消后可再次点击更新）。')
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return
        setProgress(null)
        setStatusMessage(null)
        setErrorMessage(`更新未完成：${describeApplyError(error)}`)
      })
      .finally(() => {
        if (mountedRef.current) setBusy(false)
      })
  }, [appUpdatePort, busy, nativeUpdateReady, openBrowserDownload, targetRelease])

  if (!updateGate.forced) {
    return null
  }
  const installed = installedVersion()
  const target =
    updateGate.requiredVersionName ??
    (updateGate.requiredVersionCode === null ? '' : `versionCode ${updateGate.requiredVersionCode}`)
  const facts = [
    { label: '当前版本', value: `${installed.name || '未知'}（${installed.code}）` },
    ...(updateGate.size === null ? [] : [{ label: '安装包大小', value: updateSizeText(updateGate.size) }]),
  ]
  return (
    <UpdateDialog
      visible={!minimized}
      state={errorMessage !== null ? 'failed' : 'available'}
      title="发现必需更新"
      notice={null}
      reason={errorMessage ?? updateGate.reason ?? '请升级至最新版本以继续正常对话；更新前仍可查看历史记录或备份数据。'}
      version={target}
      facts={facts}
      changesTitle={updateGate.changes.length > 0 ? '本次更新内容' : null}
      changes={updateGate.changes}
      progress={progress}
      statusMessage={statusMessage}
      manualEntry={busy || (nativeUpdateReady && errorMessage === null) ? null : { label: '浏览器手动下载安装包', onPress: openBrowserDownload }}
      primaryLabel={busy ? '下载并校验中...' : errorMessage !== null ? '重试更新' : '立即更新'}
      primaryDisabled={busy}
      onPrimary={handlePrimaryUpdate}
      secondaryLabel={busy ? null : '查看旧记录'}
      onSecondary={busy ? null : () => setMinimized(true)}
      busy={busy}
      dismissible={false}
      onRequestClose={noop}
      testID="shell.forcedUpdateDialog"
    />
  )
}
