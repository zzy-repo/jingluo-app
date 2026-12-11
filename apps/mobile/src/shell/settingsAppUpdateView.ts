/**
 * 设置页「应用更新」的视图适配（A2-Settings）。
 *
 * 缺口：L1 已经让 Android 的 `appUpdate` 端口在拿到原生句柄时自报 `available`，L4 也让
 * `SettingsScreen` 按 `capability()` 三档如实展示；但**全仓没有任何地方构造 `SettingsAppUpdateView`**，
 * 于是 Android 上永远停在「更新服务已就绪，但本页还没有可点的检查入口」—— 一个能力齐备却点不动的入口。
 * 本文件就是那唯一的构造点。
 *
 * 三条纪律（与 L4 的「不渲染假按钮」契约同一口径）：
 *   1. **只在 `capability().status === 'available'` 时给可点回调**。blocked / degraded 一律返回
 *      `undefined`，由 `SettingsScreen` 落回它自己的三档说明 —— 宁可没有入口，也不给「点了没反应」。
 *   2. **取不到容器就返回 `undefined`**（= 未知），不造桩、不返回假成功。
 *   3. **不重写更新判定**：渠道 / 验签 / 禁降级 / runtimeVersion 全在 `AppUpdatePort` 那一层
 *      （`apps/mobile/src/infrastructure/platform/appUpdatePort.ts`），这里只把结果翻成弹窗事实。
 *
 * 渠道取 `defaultChannelForVersion`（与启动更新闸门同一个真源，见 `updateGateRuntime.ts`）：
 * 移动端没有 `localStorage`，`resolveUpdateChannel` 在原生上必然回落到默认值，再引一条跨包相对
 * import 只会多一笔 `MONO-CROSS-PKG-REL` 债务。
 *
 * 失败一律如实说：端口抛的错原样带 kind 与 message 进来（`signature-required` / `signature-invalid` /
 * `channel-not-allowed` / `invalid-candidate` / `install-failed` / `blocked`），不在这里翻译成
 * 「请稍后重试」这类含糊话 —— 验签失败重试一次还是同样的结果（`src/services/updateFailure.ts` 同口径）。
 */
import { useCallback, useMemo, useRef, useState } from 'react'
import { Linking } from 'react-native'

import { getDlPrimaryBase } from '@jingluo/app-config'

import type { SettingsAppUpdateView, SettingsUpdateDialogView } from '../presentation/settings/SettingsScreen.js'
import type { RootContainer } from './composeRoot.js'
import { defaultChannelForVersion } from './updateGateRuntime.js'
import { installedVersion } from './useStartupUpdateGate.js'

/** 端口形状直接取自装配根的投影：本文件不 import 端口实现（那是一条新的跨层边） */
type AppUpdatePort = RootContainer['ports']['adapters']['appUpdate']
type Installed = Awaited<ReturnType<AppUpdatePort['installed']>>
type CheckResult = Awaited<ReturnType<AppUpdatePort['check']>>
type Candidate = Extract<CheckResult, { readonly kind: 'available' }>['candidate']

/** 取词函数：设置页的 `props.t`（`translateUntrusted`），带占位符那种也用同一个 */
type Translate = (key: string) => string

/**
 * 失败的可见文案：`kind` 优先（它能定位是哪一道门拦的），没有就退回 `message`。
 *
 * 不用 `instanceof AppUpdateError`：那要把端口的类 import 进来（跨层边），而结构上带
 * `kind` + `message` 就是端口错误协议的全部内容 —— 鸭子判断在这里不会漏掉真错误。
 */
const describeUpdateError = (error: unknown): string => {
  if (typeof error === 'object' && error !== null) {
    const { kind, message } = error as { readonly kind?: unknown; readonly message?: unknown }
    if (typeof kind === 'string' && typeof message === 'string' && message.trim() !== '') {
      return `${kind}: ${message}`
    }
    if (typeof message === 'string' && message.trim() !== '') {
      return message
    }
  }
  return String(error).slice(0, 200)
}

/**
 * 装配页「应用更新」这一格。
 *
 * 返回 `undefined` = 不给入口（能力不可用 / 未知），`SettingsScreen` 会按 `capability()` 说清原因。
 * 返回对象 = 端口自报 `available`：`onCheck` 会真的问一次端口，结果进弹窗。
 *
 * 钩子调用顺序在早退之前固定（不随 capability 变化），所以同一个屏在能力补齐后不会换挂载形态。
 */
export const useSettingsAppUpdateView = (
  container: RootContainer | null,
  t: Translate
): SettingsAppUpdateView | undefined => {
  const port: AppUpdatePort | null = container === null ? null : container.ports.adapters.appUpdate
  /**
   * 只有一个判据：端口自己说 `available`。
   * 不看 `container.platform`、不看 `container.capabilities`（那是平台基线，不是这份实现的真话）。
   */
  const capable =
    port !== null && container !== null && container.adapterCapabilities.appUpdate.status === 'available'

  const [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState<SettingsUpdateDialogView | null>(null)
  /**
   * 「有新版本」这一档要留住候选包给主按钮（下载 + 安装）。
   * 关掉弹窗必须一起忘掉：留着它就成了第二份事实，下一次主按钮可能装一个已经过期的包。
   */
  const pending = useRef<Candidate | null>(null)

  const closeDialog = useCallback((): void => {
    pending.current = null
    setDialog(null)
  }, [])

  /** 三档共用的事实载体：弹窗自己只排版，文案全在 `src/i18n`，`titleKey` 由页面取词 */
  const dialogOf = useCallback(
    (
      state: SettingsUpdateDialogView['state'],
      facts: {
        readonly titleKey: string
        readonly version: string
        readonly currentVersion: string
        readonly sizeBytes: number
        readonly primaryLabel: string
        readonly changes?: readonly string[]
        readonly reason?: string | null
      }
    ): SettingsUpdateDialogView => ({
      state,
      titleKey: facts.titleKey,
      version: facts.version,
      currentVersion: facts.currentVersion,
      sizeBytes: facts.sizeBytes,
      releasedAt: null,
      changes: facts.changes ?? [],
      reason: facts.reason ?? null,
      primaryLabel: facts.primaryLabel,
      secondaryLabel: state === 'latest' ? null : t('close'),
    }),
    [t]
  )

  /** 失败档：没有安装包事实可给，只带原因（版本号有就带，没有就空串，不编一个） */
  const failureDialog = useCallback(
    (detail: string, installed: Installed | null): SettingsUpdateDialogView =>
      dialogOf('failed', {
        titleKey: 'settingsUpdateResultFailed',
        version: installed === null ? '' : installed.version,
        currentVersion: installed === null ? '' : installed.version,
        sizeBytes: 0,
        primaryLabel: t('settingsUpdateRetry'),
        reason: detail,
      }),
    [dialogOf, t]
  )

  /**
   * 点「检查更新」：问一次端口，把三档结果翻成弹窗。
   * `notice-only` 是「只能提示、不能代装」（Web 档）—— 本页只在 available 时给按钮，所以正常走不到；
   * 真走得到就按「检查失败 + 原因」如实说，绝不把它说成「有新版本」。
   */
  const runCheck = useCallback((): void => {
    if (port === null) {
      return
    }
    pending.current = null
    setDialog(null)
    setBusy(true)
    void (async (): Promise<void> => {
      let installed: Installed | null = null
      try {
        installed = await port.installed()
        const result = await port.check({ channel: defaultChannelForVersion(installed.version) })
        if (result.kind === 'available') {
          pending.current = result.candidate
          setDialog(
            dialogOf('available', {
              titleKey: 'settingsUpdateResultAvailable',
              version: result.candidate.version,
              currentVersion: installed.version,
              sizeBytes: result.candidate.size,
              primaryLabel: t('settingsUpdateInstall'),
            })
          )
        } else if (result.kind === 'up-to-date') {
          setDialog(
            dialogOf('latest', {
              titleKey: 'settingsUpdateResultLatest',
              version: installed.version,
              currentVersion: installed.version,
              sizeBytes: 0,
              primaryLabel: t('close'),
            })
          )
        } else {
          setDialog(failureDialog(result.reason, installed))
        }
      } catch (error) {
        setDialog(failureDialog(describeUpdateError(error), installed))
      } finally {
        setBusy(false)
      }
    })()
  }, [dialogOf, failureDialog, port, t])

  return useMemo(() => {
    if (!capable) {
      return undefined
    }
    return {
      version: installedVersion().name,
      busy,
      onCheck: runCheck,
      dialog,
      onDialogPrimary: (): void => {
        if (dialog === null) {
          return
        }
        // 有新版本 → 交给端口下载 / 验签 / 拉起安装器；失败 → 重新检查；已是最新 → 收起
        if (dialog.state === 'available') {
          const target = pending.current
          if (target === null || port === null) {
            setDialog(failureDialog('no candidate', null))
            return
          }
          setBusy(true)
          void (async (): Promise<void> => {
            try {
              await port.apply(target)
              // 安装器已接手：弹窗收起，不画一块假的下载进度
              closeDialog()
            } catch (error) {
              setDialog(failureDialog(describeUpdateError(error), null))
            } finally {
              setBusy(false)
            }
          })()
          return
        }
        if (dialog.state === 'failed') {
          runCheck()
          return
        }
        closeDialog()
      },
      onDialogSecondary: closeDialog,
      onDialogClose: closeDialog,
      /**
       * 「手动下载」：打开下载站首页（`config/endpoints.json` 的 `download.primaryBase`，不写死域名）。
       * 打开失败就什么都不做 —— 这个入口只是「还有一条路」，不能因为拉不起浏览器就报成安装成功。
       */
      onDialogManual: (): void => {
        void Linking.openURL(getDlPrimaryBase()).catch(() => undefined)
      },
      /**
       * 复制诊断：**本适配不提供诊断事实**（`dialog.copyLabel` / `diagnostics` 都不给），
       * 所以这个回调不会被渲染出来。留一个明确说明的空实现，而不是假装复制了一些东西。
       */
      onDialogCopy: (): void => undefined,
    }
  }, [busy, capable, closeDialog, dialog, failureDialog, port, runCheck])
}
