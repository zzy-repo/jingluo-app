/** 设置弹层容器（`/settings`）：单容器挂载 + `?page=` 内部切页。 */
import { useFocusEffect, useIsFocused, useLocalSearchParams, useNavigation, usePathname, useRouter } from 'expo-router'
import { View } from 'react-native'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Toast, useUiTheme } from '@jingluo/ui-native'
import { SettingsDialogShell } from '@jingluo/ui-native/settings'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { translateUntrusted, useTranslate } from '../../../../src/i18n/index.js'
import { createDangerGate } from '../../src/presentation/settings/dangerousAction.js'
import {
  SettingsAccountPage,
  SettingsAnnouncePage,
  SettingsAppearancePage,
  SettingsAuthPage,
  SettingsDataPage,
  SettingsGeneralPage,
  SettingsHomePage,
  SettingsModelPricingPage,
  SettingsProfilePage,
  SettingsUpdatePage,
  SettingsVoicePage,
  type SettingsScreenProps,
} from '../../src/presentation/settings/SettingsScreen.js'
import { SettingsNavProvider, type SettingsExternalRoute, type SettingsNav, type SettingsPage } from '../../src/presentation/settings/settingsNavContext.js'
import {
  dismissModalStack,
  parentSettingsPage,
  planSettingsUrlSync,
  settingsPageDirection,
  shouldHideSettingsUnderStackedModal,
} from '../../src/presentation/settings/settingsNavigation.js'
import {
  startRuntimeSettingsStallMonitor,
  type SettingsStallMonitor,
} from '../../src/presentation/settings/settingsDiagnostics.js'
import { settingsNoticeOf, type SettingsNotice } from '../../src/presentation/settings/settingsNotice.js'
import { selectSettingsPanels } from '../../src/presentation/settings/settingsPanelsViewModel.js'
import { extractSettingsPortsFromContainer } from '../../src/presentation/settings/settingsRuntime.js'
import { useSettingsStore } from '../../src/presentation/settings/settingsStore.js'
import type { ThemePreference } from '../../src/presentation/settings/settingsViewModel.js'
import { noReadOnly } from '../../src/presentation/settings/storageMigrationStatus.js'
import { useRouteAction } from '../../src/presentation/settings/useRouteAction.js'
import { useSettingsPersistence, useSettingsStorageFacts } from '../../src/presentation/settings/useSettingsMaintenance.js'
import { readContextEnhancementMode } from '../../src/shell/adapters/contextMode.js'
import { useBackNavigationPort } from '../../src/shell/backNavigationContext.js'
import { useShellRuntime } from '../../src/shell/providers.js'
import { useSettingsAppUpdateView } from '../../src/shell/settingsAppUpdateView.js'

/** 设置屏统一装配（由外部 settingsStore 订阅偏好，路由层不持独立副本）。 */
export const useSettingsRouteModel = (loadStorageFacts: boolean): SettingsScreenProps => {
  const runtime = useShellRuntime()
  const settingsState = useSettingsStore((store) => store.state)
  const dispatch = useSettingsStore((store) => store.dispatch)

  useSettingsPersistence(runtime.container)

  const ports = useMemo(() => extractSettingsPortsFromContainer(runtime.container), [runtime.container])
  const forcedUpdate = runtime.updateGate.forced
  const requiredVersionCode = forcedUpdate ? runtime.updateGate.requiredVersionCode : null
  const readOnlyFacts = useMemo(
    () => (forcedUpdate ? { readOnly: true, reason: 'forced-update' as const, requiredVersionCode } : noReadOnly()),
    [forcedUpdate, requiredVersionCode],
  )
  const storageFacts = useSettingsStorageFacts(runtime.container, loadStorageFacts)

  const view = useMemo(
    () =>
      selectSettingsPanels({
        ports,
        preferences: { theme: settingsState.theme },
        storage: storageFacts,
        readOnly: readOnlyFacts,
        dangerGate: createDangerGate(),
      }),
    [ports, settingsState.theme, storageFacts, readOnlyFacts],
  )

  const onSelectTheme = useCallback((preference: ThemePreference) => {
    dispatch({ type: 'setTheme', theme: preference })
  }, [dispatch])

  const onOpenDataProtection = useCallback(() => {
    dispatch({ type: 'openDataProtection' })
  }, [dispatch])

  const insets = useSafeAreaInsets()
  const localeTranslate = useTranslate()
  const t = useCallback(
    (key: string, params?: Readonly<Record<string, string | number>>) => translateUntrusted(key, params),
    [localeTranslate],
  )
  const appUpdate = useSettingsAppUpdateView(runtime.container, t)

  return useMemo(
    () => ({
      view,
      t,
      appUpdate,
      insets,
      enhancementMode: readContextEnhancementMode(),
      onSelectTheme,
      onOpenDataProtection,
    }),
    [view, t, appUpdate, onSelectTheme, onOpenDataProtection, insets, localeTranslate],
  )
}

const SUBPAGE_TITLE_KEYS: Record<Exclude<SettingsPage, 'home'>, string> = {
  general: 'settingsRowGeneral',
  account: 'accountConsumeTitle',
  profile: 'accountConsumeTabAccount',
  auth: 'accountConsumeTabAccount',
  pricing: 'accountConsumeModelPricing',
  appearance: 'settingsRowAppearance',
  voice: 'settingsRowVoice',
  data: 'settingDialogAsideDataOptionLabel',
  announce: 'settingsRowAnnouncement',
  update: 'settingDialogAppUpdate',
}

const SETTINGS_PAGES: readonly SettingsPage[] = [
  'home',
  'general',
  'account',
  'profile',
  'auth',
  'pricing',
  'appearance',
  'voice',
  'data',
  'announce',
  'update',
]

const toSettingsPage = (raw: string | undefined): SettingsPage =>
  SETTINGS_PAGES.find((page) => page === raw) ?? 'home'

const renderPage = (
  current: SettingsPage,
  model: SettingsScreenProps,
  loadPricing?: Parameters<typeof SettingsModelPricingPage>[0]['loadPricing'],
): ReactNode => {
  switch (current) {
    case 'general':
      return <SettingsGeneralPage {...model} />
    case 'account':
      return <SettingsAccountPage {...model} />
    case 'profile':
      return <SettingsProfilePage {...model} />
    case 'auth':
      return <SettingsAuthPage {...model} />
    case 'pricing':
      return <SettingsModelPricingPage t={model.t} loadPricing={loadPricing} />
    case 'appearance':
      return <SettingsAppearancePage {...model} />
    case 'voice':
      return <SettingsVoicePage {...model} />
    case 'data':
      return <SettingsDataPage {...model} />
    case 'announce':
      return <SettingsAnnouncePage {...model} />
    case 'update':
      return <SettingsUpdatePage {...model} />
    case 'home':
    default:
      return <SettingsHomePage {...model} />
  }
}

export default function SettingsRoute(): ReactNode {
  const router = useRouter()
  const pathname = usePathname()
  const isFocused = useIsFocused()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const navigation = useNavigation()
  const runRouteAction = useRouteAction()
  const backNavigation = useBackNavigationPort()
  const monitorRef = useRef<SettingsStallMonitor | null>(null)
  const openRoute = useCallback((route: SettingsExternalRoute) => {
    monitorRef.current?.markBreadcrumb(`settings:route=${route}`)
    runRouteAction(() => router.push(route))
  }, [router, runRouteAction])
  const close = useCallback(() => {
    monitorRef.current?.markBreadcrumb('settings:close')
    runRouteAction(() => dismissModalStack(navigation, router))
  }, [navigation, router, runRouteAction])

  const params = useLocalSearchParams()
  const pageParam = typeof params.page === 'string' ? params.page : undefined
  const urlPage = toSettingsPage(pageParam)
  const [location, setLocation] = useState<{ page: SettingsPage; direction: -1 | 1 }>(() => ({ page: urlPage, direction: 1 }))
  const { page, direction } = location
  const lastUrlPageRef = useRef<SettingsPage>(urlPage)
  const pendingLocalPageRef = useRef<SettingsPage | null>(null)
  const lastCleanedParamRef = useRef<string | undefined>(undefined)
  const [preparedPages, setPreparedPages] = useState<ReadonlySet<SettingsPage>>(() => new Set())
  // 轻量纯内存设置子页首帧同步渲染内容（U11）；仅重 IO 的 data 页延后激活。
  const pageReady = page !== 'data' || preparedPages.has(page)
  const model = useSettingsRouteModel(page === 'data' && pageReady)

  useEffect(() => {
    const monitor = startRuntimeSettingsStallMonitor(urlPage)
    monitorRef.current = monitor
    monitor.markBreadcrumb('settings:open', urlPage)
    return () => {
      monitor.markBreadcrumb('settings:close')
      monitor.dispose()
      if (monitorRef.current === monitor) {
        monitorRef.current = null
      }
    }
    // 仅在设置路由挂载/卸载周期启停看门狗，切页由下方 effect 汇报面包屑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    monitorRef.current?.markBreadcrumb(`settings:page=${page}`, page)
  }, [page])

  useEffect(() => {
    if (pageReady || page !== 'data') return undefined
    let mountFrame: number | undefined
    const shellFrame = requestAnimationFrame(() => {
      mountFrame = requestAnimationFrame(() => {
        setPreparedPages((previous) => new Set([...previous, page]))
      })
    })
    return () => {
      cancelAnimationFrame(shellFrame)
      if (mountFrame !== undefined) cancelAnimationFrame(mountFrame)
    }
  }, [page, pageReady])

  const syncPageParam = useCallback((next: SettingsPage) => {
    if (next === 'home') router.setParams({ page: undefined })
    else router.setParams({ page: next })
  }, [router])

  const goToPage = useCallback((next: SettingsPage, dir?: -1 | 1) => {
    setLocation((prev) => (prev.page === next ? prev : { page: next, direction: dir ?? settingsPageDirection(prev.page, next) }))
    if (next !== lastUrlPageRef.current) {
      pendingLocalPageRef.current = next
      syncPageParam(next)
    } else {
      pendingLocalPageRef.current = null
    }
  }, [syncPageParam])

  const openPage = useCallback((next: SettingsPage) => { goToPage(next) }, [goToPage])

  useEffect(() => {
    const decision = planSettingsUrlSync({
      pageParam,
      urlPage,
      lastUrlPage: lastUrlPageRef.current,
      pendingLocalPage: pendingLocalPageRef.current,
      lastCleanedParam: lastCleanedParamRef.current,
    })
    lastUrlPageRef.current = urlPage
    if (decision.clearPendingLocal) {
      pendingLocalPageRef.current = null
    }
    if (decision.nextPage !== null) {
      const target = decision.nextPage
      setLocation((prev) => (prev.page === target ? prev : { page: target, direction: settingsPageDirection(prev.page, target) }))
    }
    if (decision.shouldCleanInvalidParam) {
      lastCleanedParamRef.current = pageParam
      syncPageParam(urlPage)
    }
  }, [pageParam, urlPage, syncPageParam])

  const back = useCallback(() => {
    goToPage(parentSettingsPage(page), -1)
  }, [goToPage, page])

  useFocusEffect(useCallback(() => {
    if (page === 'home' || backNavigation === null) return undefined
    return backNavigation.subscribe(back, { pathname: '/settings', isFocused: () => navigation.isFocused() })
  }, [page, back, backNavigation, navigation]))

  const [plainToast, setPlainToast] = useState<{ readonly id: number; readonly key: string; readonly error: boolean } | null>(null)
  const toast = useCallback((message: { readonly key: string; readonly error?: boolean }) => {
    setPlainToast((prev) => ({ id: (prev?.id ?? 0) + 1, key: message.key, error: message.error === true }))
  }, [])
  useEffect(() => {
    if (plainToast === null) return undefined
    const timer = setTimeout(() => setPlainToast(null), 3000)
    return () => clearTimeout(timer)
  }, [plainToast])

  const runtime = useShellRuntime()
  const readModelPricing = runtime.container?.ports.readModelPricing
  const nav = useMemo<SettingsNav>(() => ({ page, openPage, openRoute, back, close, toast }), [page, openPage, openRoute, back, close, toast])

  const noticeParam = typeof params.notice === 'string' ? params.notice : undefined
  const [notice, setNotice] = useState<{ readonly id: number; readonly notice: SettingsNotice } | null>(null)
  useEffect(() => {
    const next = settingsNoticeOf(noticeParam)
    if (noticeParam === undefined) return
    router.setParams({ notice: undefined })
    if (next !== null) setNotice((prev) => ({ id: (prev?.id ?? 0) + 1, notice: next }))
  }, [noticeParam, router])
  useEffect(() => {
    if (notice === null) return undefined
    const timer = setTimeout(() => setNotice(null), notice.notice.durationMs)
    return () => clearTimeout(timer)
  }, [notice])

  const title = page === 'home' ? model.t(model.view.titleKey) : model.t(SUBPAGE_TITLE_KEYS[page])

  const hiddenUnderStackedModal = shouldHideSettingsUnderStackedModal({
    isLiquidGlass,
    isFocused,
    pathname,
  })
  return (
    <View style={{ flex: 1, opacity: hiddenUnderStackedModal ? 0 : 1 }} pointerEvents={hiddenUnderStackedModal ? 'none' : 'box-none'}>
    <SettingsNavProvider value={nav}>
      <SettingsDialogShell
        title={title}
        onClose={nav.close}
        onBack={page === 'home' ? null : nav.back}
        backLabel={model.t('back')}
        closeLabel={model.t('close')}
        contentKey={page}
        contentDirection={direction}
        topInset={model.insets.top}
        bottomInset={model.insets.bottom}
        scrollContent={pageReady}
        restoreContentScroll
      >
        {pageReady ? renderPage(page, model, readModelPricing) : null}
      </SettingsDialogShell>
      {notice === null ? null : (
        <Toast
          message={model.t(notice.notice.messageKey)}
          tone="info"
          {...(notice.notice.actionKey === null
            ? {}
            : {
                actionLabel: model.t(notice.notice.actionKey),
                onAction: () => {
                  setNotice(null)
                  openPage('auth')
                },
              })}
          topInset={model.insets.top}
        />
      )}
      {notice !== null || plainToast === null ? null : (
        <Toast
          key={plainToast.id}
          message={model.t(plainToast.key)}
          tone={plainToast.error ? 'danger' : 'info'}
          topInset={model.insets.top}
        />
      )}
    </SettingsNavProvider>
    </View>
  )
}
