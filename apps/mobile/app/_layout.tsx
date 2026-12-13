/**
 * Expo Router root layout: single mount point for startup four-state gating
 * (`ready` / `blocked` / `version-too-new` / `recovering`) and platform host assembly.
 */
import { Slot, Stack, useGlobalSearchParams, usePathname, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTokens, useUiTheme } from '@jingluo/ui-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { useReducedMotion } from 'react-native-reanimated'
import Constants from 'expo-constants'
import { AppState, Appearance, BackHandler, Image, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import endpointsConfig from '../../../config/endpoints.json'
import { readDualSdkLab, requireDualSdkLabUrl, restrictDualSdkLabNetwork } from '../src/shell/adapters/dualSdkLab.js'
import { resolveSecureConsumeBaseUrl } from '../src/shell/consumeBase.js'
import type { BackNavigationPort } from '../src/infrastructure/platform/backNavigationPort.js'
import { createWebBackNavigationPort } from '../src/infrastructure/platform/backNavigationPortWeb.js'
import { createNativeBackNavigationPort } from '../src/infrastructure/platform/native/backNavigationNative.js'
import type { ClipboardAudioPort } from '../src/infrastructure/platform/clipboardAudioPort.js'
import { createWebCheckoutPort } from '../src/infrastructure/platform/checkoutPortWeb.js'
import { createWebClipboardAudioPort } from '../src/infrastructure/platform/clipboardAudioPortWeb.js'
import type { DeviceIdentityPort } from '../src/infrastructure/platform/deviceIdentityPort.js'
import { createWebDeviceIdentityPort } from '../src/infrastructure/platform/deviceIdentityPortWeb.js'
import { createNativeFilePort } from '@jingluo/infrastructure/filesystem/native'
import { createNativeExportCacheIo } from '../src/presentation/data-protection/exportCacheNativeIo.js'
import { createNativeNetworkPort } from '../src/infrastructure/platform/native/netSseNative.js'
import { createNativeSecureStore } from '../src/infrastructure/platform/native/secureStoreNative.js'
import { registerNativeCryptoHost } from '../src/infrastructure/platform/native/nativeCryptoHostRegistry.js'
import { registerNativeAttachmentHost, setAttachmentSdkEnabled } from '../src/shell/adapters/attachmentSdkToggle.js'
import { createExpoSqliteDriver, getExpoSqliteDefaultDirectory } from '@jingluo/infrastructure/storage/sqlite/expoSqliteDriver'
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import { applySqliteSchema } from '@jingluo/infrastructure/storage/sqlite/dbSchema'
import { createIdbByteStore } from '@jingluo/infrastructure/filesystem/idb'
import { installWebPayReturnObserver, rememberPendingWebPayOrder } from '../src/infrastructure/platform/webPayReturnPort.js'
import { installWebMobileViewportEngine } from '../src/infrastructure/platform/webViewportPort.js'
import { createWebPdfAttachmentHost } from '../src/shell/adapters/webPdfAttachmentHost.js'
import { createProductionWebStoragePorts } from '../src/shell/adapters/webStoragePorts.js'
import { createWebSecureStore } from '../../../src/services/platform/secureStoreWeb.js'
import { LazyMathWorkHostSlot } from '../src/presentation/chat/whalefall/LazyMathWorkHostSlot.js'
import { BlurTargetView, FullscreenZoomHost, type BlurTargetRef } from '../src/presentation/chat/whalefall/FullscreenZoomModal.js'
import { translateUntrusted } from '../../../src/i18n/index.js'
import { readPersistedTombstones } from '../../../src/services/chat/protection/tombstoneStore.js'
import { mayRenderMainUi, runStartupSequence, type BootState, type StartupSequenceResult } from '../src/bootstrap/index.js'
import { createStartupChatHandoff, verifyStartupSessionReadiness, type StartupChatHandoff } from '../src/bootstrap/startupSequence.js'
import { runWithTransientSqliteRetry } from '../src/bootstrap/transientAssembleRetry.js'
import { advanceStartupProgress, completeStartupProgress, initialStartupProgress, type StartupProgressReporter } from '../src/bootstrap/startupProgress.js'
import { ChatScreenPortsProvider } from '../src/presentation/chat/chatScreenPortsContext.js'
import { getCachedSession } from '../src/presentation/chat/chatSessionCache.js'
import { BackNavigationProvider } from '../src/shell/backNavigationContext.js'
import { useSettingsStore } from '../src/presentation/settings/settingsStore.js'
import { createChatScreenPorts } from '../src/presentation/chat/chatScreenWiring.js'
import { activateNativeCryptoSha256, assembleFullMobileEnvironment, createAbsentLegacyIdbSlotPorts, createMobileObjectBinding, runWebLegacyBridgeAtBoot } from '../src/shell/adapters/productionAssembly.js'
import type { FullMobileHostInput } from '../src/shell/adapters/productionAssembly.js'
import { BootDatabaseRefusedError, createBootPorts, describeBootPortDecisions, readLegacyTombstonesForHost } from '../src/shell/adapters/bootPorts.js'
import { createLegacyMigrationMarkerStore, LEGACY_MIGRATION_MARKER_KEY } from '../src/shell/adapters/legacyMigrationBridge.js'
import { SHELL_DEVICE_SCOPE_ID } from '../src/shell/deletionTombstoneWiring.js'
import { LEGACY_IDB_PREFER_STAGED_BYTES, createLegacyIdbReadOnlyAccessFromNative } from '../src/shell/adapters/legacyIdbReadOnlyWiring.js'
import { LegacyStageError } from '../src/shell/adapters/legacyStageError.js'
import { auditOversizeLegacyStartup, prepareOversizeLegacyStartup } from '../src/shell/adapters/legacyIdbStartupAudit.js'
import { createSqlSettingsStore } from '../src/shell/adapters/settingsDeps.js'
import { createLegacyReadProbePort, withSealedOversizeProbe } from '../src/shell/adapters/legacyReadBootProbe.js'
import { createLegacyBackupBootPort } from '../src/shell/adapters/legacyBackupBootPort.js'
import { LEGACY_FAILED_AUTO_BACKUP_KEY, createNativeLegacyBackupRestore } from '../src/shell/adapters/legacyBackupRestoreNative.js'
import { createLegacyReadSourcePort } from '../src/shell/adapters/legacyReadSourcePort.js'
import { migrateLegacySourceToMainOnNative } from '../src/shell/adapters/migrationBridgeSqlite.js'
import { commitVerifiedNativeMigrationReceipt, withSqliteBackedMigrationMarker } from '../src/shell/adapters/nativeMigrationReceipt.js'
import { FRESH_INSTALL_MARKER_KEY, createFreshInstallMarkerStore, createUnavailableLegacyBackupPort, runFirstRunGatedBoot } from '../src/shell/firstRunChoice.js'
import { StartupProgress } from '../src/presentation/rescue/StartupProgress.js'
import { RescueFeedbackEntry } from '../src/presentation/rescue/RescueScreen.js'
import { getAppConfig } from '@jingluo/app-config'
import { RESCUE_COPY, legacyMigrationIncompleteError } from '../src/presentation/rescue/rescueCopy.js'
import { buildMeta, record, recordError } from '../src/shell/logging.js'
import { runBootStage, tagBootStageError } from '../src/shell/startupStageError.js'
import { createWebPlatformPorts, probeWebLegacyAbsence, stampWebBootstrapReceipt } from '../src/shell/adapters/webPlatformPorts.js'
import { LEGACY_IDB_WEBVIEW_ORIGIN, createProductionPlatformPorts, loadJingluoNativeHandles, readApplicationId, readSigningCertSha256 } from '../src/shell/adapters/productionPorts.js'
import type { ShellEnvironmentLoader, ShellResult, ShellState } from '../src/shell/bootController'
import type { BootPhase } from '../src/shell/bootstrap'
import type { MobilePlatform, PlatformPorts } from '../src/shell/composeRoot'
import { createPortRegistry, describePortSlots } from '../src/shell/featureWiring'
import { ForcedUpdateDialog } from '../src/shell/ForcedUpdateDialog'
import { AppAlertHost, showAlert } from '../src/shell/appAlert.js'
import { recentBugDiagnostics } from '../src/shell/recentBugDiagnostics.js'
import { startupFeedbackDiagnostics } from '../src/shell/startupFeedbackDiagnostics.js'
import {
  canUseRecoveryWorkspaceFor, hasRecoveryWorkspace, mergeIsolatedWorkspaceIntoPrimary,
  openSelectedWorkspace, prepareRecoveryWorkspaceSchema,
  RECOVERY_REPROBE_FAST_READ_TIMEOUT_MS, RECOVERY_REPROBE_STAGED_OPEN_TIMEOUT_MS,
  RECOVERY_WORKSPACE_CONTROL_PREFIX, RECOVERY_WORKSPACE_CREDENTIAL_PREFIX,
  RECOVERY_WORKSPACE_DB, RECOVERY_WORKSPACE_DIRECTORY,
} from '../src/shell/adapters/recoveryWorkspace.js'
import { createLegacyRecoverySurface } from '../src/shell/adapters/legacyRecoverySurface.js'
import { AppShareToastHost } from '../src/shell/appShare.js'
import { MobileProviders, MOBILE_THEME, ShellRuntimeProvider } from '../src/shell/providers'
import type { ShellBootFailure, ShellRuntime } from '../src/shell/providers'
import { useScreenInsets } from '../src/shell/screenInsets'
import { resolveActiveChatSession } from '../src/shell/chatRouteSession.js'
import { runStartupRecovery, registerChatRecoveryPort } from '../src/shell/startupRecovery'
import type { StartupRecoveryReport } from '../src/shell/startupRecovery'
import {
  applyReplyFixture, createChatRecoveryPortFromContainer, createChatRecoveryPortFromEnvironment,
  flushBackgroundPersistenceFromEnvironment, hydrateSettingsPersistenceFromContainer,
  registerWalCheckpointer, restoreAccountSessionFromContainer,
  verifyPrimaryEnvironmentSessionReadiness,
} from '../src/shell/rootLayoutWiring'
import { useStartupUpdateGate } from '../src/shell/useStartupUpdateGate'
import { NO_UPDATE_GATE } from '../src/shell/updateGateRuntime'

const resolveMobilePlatform = (): MobilePlatform => (Platform.OS === 'ios' ? 'ios' : Platform.OS === 'web' ? 'web' : 'android')
const webHostGlobal = globalThis as unknown as Record<string, unknown>

let webBackNavigation: BackNavigationPort | null = null
let nativeBackNavigation: BackNavigationPort | null = null
let webDeviceIdentity: DeviceIdentityPort | null = null
const webBackNavigationPort = (): BackNavigationPort => (webBackNavigation ??= createWebBackNavigationPort())
const nativeBackNavigationPort = (): BackNavigationPort => (nativeBackNavigation ??= createNativeBackNavigationPort({ backHandler: BackHandler }))
const webDeviceIdentityPort = (): DeviceIdentityPort => (webDeviceIdentity ??= createWebDeviceIdentityPort())
const webClipboardAudioPort = (): ClipboardAudioPort => createWebClipboardAudioPort(webHostGlobal.isSecureContext === false ? { insecure: true } : {})

const resolveWebCompactionEndpoints = (raw: typeof endpointsConfig.contextCompaction) => {
  const origin = (webHostGlobal.location as { origin?: unknown } | null | undefined)?.origin
  if (typeof origin !== 'string' || origin === '' || !raw || typeof raw !== 'object') {
    return raw
  }
  return {
    ...raw,
    baseUrl: `${origin.replace(/\/+$/, '')}/compact-api`,
  }
}

const createWebHostPorts = async () => {
  const idbFactory = (webHostGlobal.indexedDB ?? null) as Parameters<typeof createIdbByteStore>[0]['factory']
  const webStorage = await createProductionWebStoragePorts({
    databaseName: 'jingluo-main.db',
    createIdbStore: (dbName) => createIdbByteStore({ factory: idbFactory, ...(dbName === undefined ? {} : { dbName }) }),
  })
  const secureStore = createWebSecureStore({ storage: (webHostGlobal.localStorage ?? null) as Parameters<typeof createWebSecureStore>[0]['storage'] })
  return {
    driver: webStorage.driver,
    files: webStorage.files,
    durableFiles: webStorage.durableFiles,
    quotaReport: webStorage.quotaReport,
    network: createNativeNetworkPort(),
    secureStore,
    backNavigation: webBackNavigationPort(),
  }
}

const resolveHostKind = (): 'web' | 'native' => {
  const declared = webHostGlobal.__JINGLUO_HOST__
  return declared === 'web' || declared === 'native' ? declared : Platform.OS === 'web' ? 'web' : 'native'
}

const createAppNetworkPort = (lab: ReturnType<typeof readDualSdkLab>) => {
  if (lab === undefined) return createNativeNetworkPort()
  return restrictDualSdkLabNetwork(createNativeNetworkPort({
    fetch: async (url, init) => {
      const fetcher = Platform.OS === 'web' ? globalThis.fetch : (await import('expo/fetch')).fetch
      return fetcher(requireDualSdkLabUrl(lab.origin, url), { ...init, redirect: 'error' } as RequestInit)
    },
  }), lab.origin)
}

const resolveConsumeBaseUrl = (): string => {
  const origin = (webHostGlobal.location as { origin?: unknown } | null | undefined)?.origin
  return resolveSecureConsumeBaseUrl({
    host: resolveHostKind() === 'web' ? 'web' : 'native',
    configuredBaseUrl: endpointsConfig.consume.baseUrl,
    webOrigin: typeof origin === 'string' ? origin : null,
  })
}

const hostBackNavigationPort = (): BackNavigationPort => (resolveHostKind() === 'web' ? webBackNavigationPort() : nativeBackNavigationPort())
const productionPortRegistry = createPortRegistry()
const LEGACY_ABSENT_SOURCE_VERSION = 12
const ANNOUNCEMENT_BASE_URLS = [endpointsConfig.download.primaryBase, endpointsConfig.download.fallbackBase]

const assembleWebEnvironment = async (
  onSessionLost: () => void, onDegraded: (key: string) => void,
  reportProgress?: StartupProgressReporter,
): Promise<Awaited<ReturnType<typeof assembleFullMobileEnvironment>>> => {
  const lab = readDualSdkLab()
  const { driver, network: defaultNetwork, secureStore, files, durableFiles } = await runBootStage(
    'sqlite-open-failed',
    'sqlite-open',
    () => createWebHostPorts(),
  )
  const network = lab === undefined ? defaultNetwork : createAppNetworkPort(lab)
  registerNativeAttachmentHost(lab?.attachment === false ? null : createWebPdfAttachmentHost())
  setAttachmentSdkEnabled(lab?.attachment ?? true)
  let lookupOrder: ((orderId: string) => Promise<unknown>) | undefined
  const checkoutPort = createWebCheckoutPort({
    allowedHosts: endpointsConfig.pay.checkoutAllowedHosts,
    openUrl: async (url) => {
      try {
        const parsed = new URL(url)
        const oid = parsed.searchParams.get('orderId') ?? parsed.searchParams.get('order_id') ?? ''
        if (oid) rememberPendingWebPayOrder(oid)
      } catch { /* ignore malformed query */ }
      let openedNewTab = false
      if (typeof window.open === 'function') {
        try {
          openedNewTab = window.open(url, '_blank', 'noopener,noreferrer') !== null
        } catch {
          openedNewTab = false
        }
      }
      if (!openedNewTab) {
        window.location.assign(url)
      }
      return true
    },
    lookupOrder: async (orderId) => { if (lookupOrder === undefined) throw new Error('checkout-order-lookup-unbound'); return lookupOrder(orderId) },
  })
  const adapters: PlatformPorts = {
    ...createWebPlatformPorts({ clipboardAudio: webClipboardAudioPort(), deviceIdentity: webDeviceIdentityPort() }),
    checkout: checkoutPort,
  }
  installWebPayReturnObserver((orderId) => {
    void checkoutPort.verifyPayment({ orderId, clientClaim: 'returned' }).catch(() => undefined)
  })
  const webLegacyProbe = await runBootStage('legacy-migration-failed', 'legacy-gate', () =>
    probeWebLegacyAbsence(webHostGlobal.indexedDB as Parameters<typeof probeWebLegacyAbsence>[0]),
  )
  const webLegacyMigration = webLegacyProbe.evidence === 'name-present-unproven'
    ? await runBootStage('legacy-migration-failed', 'legacy-gate', () => {
        reportProgress?.({ phase: 'migrating' })
        return runWebLegacyBridgeAtBoot({ driver, indexedDb: webHostGlobal.indexedDB as Parameters<typeof runWebLegacyBridgeAtBoot>[0]['indexedDb'] })
      })
    : undefined
  if (webLegacyMigration !== undefined && (webLegacyMigration.status === 'refused' || webLegacyMigration.status === 'failed')) {
    throw tagBootStageError(legacyMigrationIncompleteError(webLegacyMigration), 'legacy-migration-incomplete', 'legacy-gate')
  }
  const webLegacySettled = webLegacyProbe.absent || webLegacyMigration?.status === 'migrated' || webLegacyMigration?.status === 'already-migrated'
  const environment = await runBootStage('environment-assembly-failed', 'feature-ports', () =>
    assembleFullMobileEnvironment({
      platform: resolveMobilePlatform(), appState: AppState,
      ...(webLegacySettled ? { legacySource: createAbsentLegacyIdbSlotPorts(LEGACY_ABSENT_SOURCE_VERSION) } : {}),
      driver, network, secureStore, files, durableFiles, adapters,
      compactionEndpoints: lab === undefined ? resolveWebCompactionEndpoints(endpointsConfig.contextCompaction) : endpointsConfig.contextCompaction,
      readTombstones: () => readLegacyTombstonesForHost(() => readPersistedTombstones()),
      baseUrl: lab?.origin ?? resolveConsumeBaseUrl(),
      ...(lab === undefined && typeof process.env.EXPO_PUBLIC_BUILTIN_RESPONSES_PROXY_ORIGIN === 'string' &&
        process.env.EXPO_PUBLIC_BUILTIN_RESPONSES_PROXY_ORIGIN === resolveConsumeBaseUrl()
        ? { builtinResponsesProxy: { origin: resolveConsumeBaseUrl(), upstream: endpointsConfig.consume.baseUrl } } : {}),
      payBaseUrl: lab?.origin ?? resolveConsumeBaseUrl(),
      ...(lab === undefined ? { directCheckoutUrl: endpointsConfig.pay.cardShopUrl } : {}),
      bindCheckoutOrderLookup: (lookup) => { lookupOrder = lookup },
      announcementBaseUrls: [endpointsConfig.download.primaryBase, endpointsConfig.download.fallbackBase],
      translate: (key) => translateUntrusted(key), onSessionLost, onDegraded,
    }),
  )
  reportProgress?.({ phase: 'verifying' })
  await verifyPrimaryEnvironmentSessionReadiness(environment)
  registerWalCheckpointer(async () => { await driver.exec('PRAGMA wal_checkpoint(PASSIVE)').catch(() => undefined) })
  await stampWebBootstrapReceipt(webHostGlobal.indexedDB as Parameters<typeof stampWebBootstrapReceipt>[0], webLegacyProbe)
  return environment
}

const recoveryWorkspaceControl = () => createNativeSecureStore({ prefix: RECOVERY_WORKSPACE_CONTROL_PREFIX })

const buildShellLegacyRecovery = (isolatedWorkspace: boolean, retryBoot: () => void) =>
  createLegacyRecoverySurface({
    isolatedWorkspace,
    retryBoot,
    controlStore: recoveryWorkspaceControl(),
    primaryStore: createNativeSecureStore(),
    resolveNativeBackup: () => loadJingluoNativeHandles().legacyBackup,
  })

const createNativeWorkspaceCheckout = (appState: Parameters<typeof createProductionPlatformPorts>[0]['appState']) => {
  let lookupOrder: ((orderId: string) => Promise<unknown>) | undefined
  return {
    adapters: createProductionPlatformPorts({
      appState,
      ...(Platform.OS === 'android' ? {
        checkoutAllowedHosts: endpointsConfig.pay.checkoutAllowedHosts,
        checkoutOrderLookup: async (orderId: string) => { if (lookupOrder === undefined) throw new Error('checkout-order-lookup-unbound'); return lookupOrder(orderId) },
      } : {}),
    }),
    bindCheckoutOrderLookup: (lookup: (orderId: string) => Promise<unknown>) => { lookupOrder = lookup },
  }
}

const assembleNativeRecoveryWorkspace = async (
  onSessionLost: () => void, onDegraded: (key: string) => void,
): Promise<Awaited<ReturnType<typeof assembleFullMobileEnvironment>>> => {
  const nativeCryptoHost = (await import('../src/infrastructure/platform/native/quickCryptoNative.js')).createQuickCryptoHost()
  activateNativeCryptoSha256(nativeCryptoHost)
  const driver = await createExpoSqliteDriver({ databaseName: RECOVERY_WORKSPACE_DB })
  try {
    await runBootStage('sqlite-schema-failed', 'sqlite-schema', () => prepareRecoveryWorkspaceSchema(driver))
    await driver.exec('PRAGMA synchronous = NORMAL').catch(() => undefined)
    await driver.exec('PRAGMA busy_timeout = 5000').catch(() => undefined)
    registerWalCheckpointer(async () => { await driver.exec('PRAGMA wal_checkpoint(PASSIVE)').catch(() => undefined) })
    const files = createNativeFilePort({ workspaceDirectory: RECOVERY_WORKSPACE_DIRECTORY })
    const lab = readDualSdkLab()
    return await runBootStage('environment-assembly-failed', 'feature-ports', () =>
      assembleFullMobileEnvironment({
        platform: resolveMobilePlatform(), registry: productionPortRegistry, driver, files, durableFiles: files,
        secureStore: createNativeSecureStore({ prefix: RECOVERY_WORKSPACE_CREDENTIAL_PREFIX }), network: createAppNetworkPort(lab),
        ...createNativeWorkspaceCheckout({ currentState: () => AppState.currentState, addListener: (e: 'change', l: (s: unknown) => void) => AppState.addEventListener(e, l) }),
        backupCryptoHost: nativeCryptoHost, baseUrl: lab?.origin ?? resolveConsumeBaseUrl(), announcementBaseUrls: ANNOUNCEMENT_BASE_URLS,
        ...(lab === undefined ? { directCheckoutUrl: endpointsConfig.pay.cardShopUrl } : {}),
        translate: (key) => translateUntrusted(key), onSessionLost, onDegraded,
        legacySource: createAbsentLegacyIdbSlotPorts(LEGACY_ABSENT_SOURCE_VERSION),
      }),
    )
  } catch (error) { await driver.close().catch(() => undefined); throw error }
}

const readInstallIdentity = (): string => {
  const appVersion = typeof Constants.nativeAppVersion === 'string' ? Constants.nativeAppVersion : ''
  const buildVersion = typeof Constants.nativeBuildVersion === 'string' ? Constants.nativeBuildVersion : ''
  return appVersion === '' && buildVersion === '' ? '' : `${appVersion}·${buildVersion}`
}

const assembleNativeEnvironment = async (
  onSessionLost: () => void, onDegraded: (key: string) => void,
  reportProgress: StartupProgressReporter, expectSessions: (ids: readonly string[]) => void,
  isolatedControl?: ReturnType<typeof recoveryWorkspaceControl>,
  options?: { readonly reprobeMode?: boolean; readonly fullMigrationBudget?: boolean },
): Promise<Awaited<ReturnType<typeof assembleFullMobileEnvironment>>> => {
  const rawReprobeMode = options?.reprobeMode === true
  const lab = readDualSdkLab()
  const network = createAppNetworkPort(lab)
  const secureStore = createNativeSecureStore()
  const files = createNativeFilePort()
  const kvOf = (key: string) => ({
    read: () => secureStore.get(key), write: (value: string) => secureStore.set(key, value),
    remove: () => secureStore.remove(key), now: () => Date.now(),
  })
  const rawLegacyMigrationMarker = createLegacyMigrationMarkerStore(kvOf(LEGACY_MIGRATION_MARKER_KEY))
  const freshInstallMarker = createFreshInstallMarkerStore(kvOf(FRESH_INSTALL_MARKER_KEY))

  // 迁移前即完成原生 C++ SHA-256 流式宿主注册，大幅加速暂存校验、对账指纹与读回摘要。
  const nativeCryptoHost = (await import('../src/infrastructure/platform/native/quickCryptoNative.js')).createQuickCryptoHost()
  registerNativeCryptoHost(nativeCryptoHost)
  activateNativeCryptoSha256(nativeCryptoHost)

  const nativeHandles = loadJingluoNativeHandles()
  const databaseName = 'jingluo-main.db'
  const directory = getExpoSqliteDefaultDirectory()
  const backupRestore = createNativeLegacyBackupRestore({ directory, databaseName, native: nativeHandles, scopeId: SHELL_DEVICE_SCOPE_ID,
    onTargetPhase: (phase) => reportProgress({ phase }),
    onTargetProgress: (progress) => reportProgress(progress),
    failedBackupStore: kvOf(LEGACY_FAILED_AUTO_BACKUP_KEY),
    buildId: readInstallIdentity(),
  })
  // Unmigrated 2.0.2 users (`jingluo-main.db` absent) or explicit build-upgrade / manual retries must NOT be
  // clamped to the 5s/6s routine reprobe timeout, otherwise large legacy WebView IDB databases can never finish streaming.
  const targetAbsentOnReprobe =
    rawReprobeMode && options?.fullMigrationBudget !== true
      ? (await backupRestore.target.inspect().catch(() => ({ status: 'unknown' as const }))).status === 'absent'
      : false
  const reprobeMode = rawReprobeMode && options?.fullMigrationBudget !== true && !targetAbsentOnReprobe
  const legacyMigrationMarker = withSqliteBackedMigrationMarker({
    marker: rawLegacyMigrationMarker,
    inspectTarget: () => backupRestore.target.inspect(),
    openExistingDriver: () =>
      createExpoSqliteDriver({
        databaseName,
        ...(directory === undefined ? {} : { directory }),
        expectInitialized: true,
      }),
  })
  const legacyBackupPort = nativeHandles.legacyBackup === undefined
    ? createUnavailableLegacyBackupPort('原生侧没有备份读取方法（legacyFilesDir / legacyBackupList / legacyBackupRead / legacyBackupSha256），本次无法确认手机里有没有旧版自动备份')
    : createLegacyBackupBootPort(nativeHandles.legacyBackup, backupRestore)

  const publishStaged = Platform.OS === 'android' && process.env.EXPO_PUBLIC_LEGACY_STAGED_STARTUP_PUBLISH !== '0'
  const rawStaged = Platform.OS === 'android' && (publishStaged || process.env.EXPO_PUBLIC_LEGACY_STAGED_STARTUP_AUDIT === '1')
    ? nativeHandles.legacyIdb?.staged : undefined
  const staged = rawStaged !== undefined && reprobeMode
    ? {
        ...rawStaged,
        open: (opts: Parameters<typeof rawStaged.open>[0]) =>
          rawStaged.open({ ...opts, timeoutMs: Math.min(opts.timeoutMs, RECOVERY_REPROBE_STAGED_OPEN_TIMEOUT_MS) }),
      }
    : rawStaged
  let sealedSource: Awaited<ReturnType<typeof prepareOversizeLegacyStartup>> | undefined
  let oversizedSource: Parameters<typeof auditOversizeLegacyStartup>[1] | undefined
  const legacyByteProbe = createLegacyReadProbePort(createLegacyIdbReadOnlyAccessFromNative({
    native: nativeHandles.legacyIdb ?? null,
    expected: { packageName: readApplicationId(), signingCertSha256: readSigningCertSha256(), origins: [LEGACY_IDB_WEBVIEW_ORIGIN] },
    exchange: null, webViewOrigin: LEGACY_IDB_WEBVIEW_ORIGIN,
    priorInstallEstablished: async () => {
      const [pin, targetState] = await Promise.all([
        freshInstallMarker.read().catch(() => ({ status: 'read-failed' as const, detail: '' })),
        backupRestore.target.inspect().catch(() => ({ status: 'unknown' as const, sessionCount: null, detail: '' })),
      ])
      if (pin.status === 'confirmed' && pin.marker?.initializationPending !== true) return true
      if (pin.status === 'legacy-unverified') return true
      if (targetState.status === 'has-sessions' || targetState.status === 'empty') return true
      // First-time 2.0.2 -> 2.0.3 upgrade on an account with zero WebView IDB files (and zero local auto-backups):
      // Only confirm when primary DB is absent AND legacy auto-backups are explicitly confirmed 'absent'
      // (so existing auto-backups still flow through gate.restoreBackup()).
      if (targetState.status === 'absent') {
        const backupState = await legacyBackupPort.inspect().catch(() => ({ status: 'unavailable' as const }))
        if (backupState.status === 'absent') return true
      }
      return false
    },
    ...(publishStaged ? { onIdentityEvidence: (identity, locations) => console.warn('[boot] staged legacy identity', { ...identity, locationStates: locations.map((l) => l.status) }) } : {}),
    ...(staged ? { onOversize: (source: Parameters<typeof auditOversizeLegacyStartup>[1]) => { oversizedSource = source } } : {}),
    ...(publishStaged && staged ? {
      onStagedFallbackCandidate: (source: Parameters<typeof auditOversizeLegacyStartup>[1]) => {
        oversizedSource ??= source
      },
      preferStagedAboveBytes: LEGACY_IDB_PREFER_STAGED_BYTES,
    } : {}),
    ...(reprobeMode ? { limits: { timeoutMs: RECOVERY_REPROBE_FAST_READ_TIMEOUT_MS } } : {}),
    timeout: { after: (ms, onTimeout) => { const h = setTimeout(onTimeout, ms); return { cancel: () => clearTimeout(h) } } },
  }))

  const legacyReadProbe = publishStaged && staged ? withSealedOversizeProbe(legacyByteProbe, async () => {
    if (!oversizedSource) return undefined
    let stage = 'open-staging'
    try {
      if (sealedSource === undefined) {
        reportProgress({ phase: 'staging' })
        sealedSource = await prepareOversizeLegacyStartup(staged, oversizedSource, files, (phase) => {
          stage = phase; if (phase === 'close-staging') reportProgress({ phase: 'sealing' })
        }, reportProgress)
      }
    } catch (error) { console.warn('[boot] staged legacy preparation failed', { stage, code: error instanceof LegacyStageError ? error.code : undefined }); throw error }
    return sealedSource
  }) : legacyByteProbe

  const bootPorts = createBootPorts({ files, legacyProbe: legacyReadProbe, legacyMigrationMarker, readTombstones: () => readLegacyTombstonesForHost(() => readPersistedTombstones()) })
  for (const line of describeBootPortDecisions(bootPorts.decisions)) console.warn(`[boot] 端口 ${line}`)
  const gateIo = {
    open: (options?: { readonly expectInitialized: boolean }) =>
      createExpoSqliteDriver({ databaseName, ...(directory === undefined ? {} : { directory }), ...options }),
    initSchema: async (driver: Awaited<ReturnType<typeof createExpoSqliteDriver>>) => {
      await applySqliteSchema(driver, { now: () => Date.now() })
      await driver.exec('PRAGMA synchronous = NORMAL').catch(() => undefined)
      await driver.exec('PRAGMA busy_timeout = 5000').catch(() => undefined)
    },
  }
  let gate = await runBootStage('sqlite-open-failed', 'sqlite-open', () =>
    runFirstRunGatedBoot({
      target: backupRestore.target, probe: legacyReadProbe, marker: legacyMigrationMarker,
      freshInstall: freshInstallMarker, backup: legacyBackupPort, now: () => Date.now(),
      io: {
        open: (options) => createExpoSqliteDriver({ databaseName, ...(directory === undefined ? {} : { directory }), ...options }),
        initSchema: gateIo.initSchema,
      },
    }),
  )
  if (gate.kind === 'refused' && Platform.OS === 'android' && gate.offersBackupRestore && gate.restoreBackup !== undefined) {
    if (await backupRestore.shouldAttemptAutoRestore(gate.backupCapturedAt)) {
      reportProgress({ phase: 'migrating' })
      const restored = await gate.restoreBackup()
      if (restored.kind === 'restored') {
        console.warn('[boot] 实时旧库读取受阻，已自动从本机旧版自动备份恢复主库', {
          capturedAt: restored.capturedAt,
          sessionCount: restored.sessionCount,
        })
        gate = await runFirstRunGatedBoot({
          target: backupRestore.target, probe: legacyReadProbe, marker: legacyMigrationMarker,
          freshInstall: freshInstallMarker, backup: legacyBackupPort, now: () => Date.now(),
          io: gateIo,
        })
      }
    } else {
      console.warn('[boot] 跳过已知失败冷却期内的本机旧版自动备份自动恢复', { capturedAt: gate.backupCapturedAt })
    }
  }
  const legacyOutcome = legacyReadProbe.outcome()
  console.warn('[boot] legacy migration gate', {
    decision: gate.kind === 'refused' ? gate.code : gate.path, outcome: legacyOutcome?.state ?? 'not-probed',
    reason: legacyOutcome?.reason,
    failureStage: legacyOutcome?.state === 'unknown' ? legacyOutcome.failureStage : undefined,
    nativeBridgeCode: legacyOutcome?.state === 'unknown' ? legacyOutcome.nativeBridgeCode : undefined,
    stagedPublishEnabled: publishStaged, stagedNativeAvailable: staged !== undefined,
    stagedOversize: oversizedSource !== undefined, stagedSealed: sealedSource !== undefined,
  })
  if (gate.kind === 'refused') {
    await sealedSource?.clean().catch(() => undefined)
    if (!publishStaged && staged && oversizedSource) {
      reportProgress({ phase: 'staging' })
      try { await auditOversizeLegacyStartup(staged, oversizedSource, reportProgress) } catch { console.warn('[boot] staged legacy startup audit failed') }
    }
    throw BootDatabaseRefusedError.fromFirstRunGate(gate, legacyReadProbe.outcome())
  }
  const driver = gate.driver
  try {
    let migratedSessionIds: readonly string[] = []
    let nativeBridge: FullMobileHostInput['nativeBridge']
    if (gate.path === 'already-migrated') {
      reportProgress({ phase: 'verifying' })
      const marker = gate.preflight.marker?.marker
      if (marker === undefined) throw tagBootStageError(new Error('native-bridge-marker-missing'), 'native-bridge-marker-missing', 'native-bridge-verify')
      nativeBridge = { sourceVersion: marker.sourceVersion, markerAttemptId: marker.attemptId }
    } else if (gate.path === 'legacy-data-found') {
      const source = sealedSource?.source ?? (legacyOutcome?.state === 'found' ? createLegacyReadSourcePort(legacyOutcome.source) : undefined)
      const settings = sealedSource?.settings ?? (legacyOutcome?.state === 'found' ? { readAll: async () => legacyOutcome.source.settings } : undefined)
      if (!source || !settings) throw tagBootStageError(new Error('native-bridge-source-missing'), 'native-bridge-source-missing', 'native-bridge-verify')
      const objects = sealedSource && createMobileObjectBinding({ durableFiles: files }, { hash: sealedSource.checksum.sha256, now: Date.now, readScopeId: () => SHELL_DEVICE_SCOPE_ID })
      if (sealedSource && !objects) throw tagBootStageError(new Error('native-staged-object-store-missing'), 'native-staged-object-store-missing', 'legacy-gate')
      const activeSettings = createSqlSettingsStore(driver, Date.now)
      reportProgress({ phase: 'migrating' })
      const migration = await migrateLegacySourceToMainOnNative({
        driver, source, settings, onTargetPhase: (phase) => reportProgress({ phase }),
        onTargetProgress: (progress) => reportProgress(progress),
        ...(nativeHandles.legacyUsableSpaceBytes ? { fallbackUsableSpaceBytes: nativeHandles.legacyUsableSpaceBytes } : {}),
        ...(sealedSource && objects ? {
          objects, stagedObjects: { ...objects, logicalPathOf: sealedSource.logicalPathOf }, checksum: sealedSource.checksum,
          settingsTarget: { async writeSetting(key, value) {
            const targetKey = key === 'chat-demo:theme-preference' ? 'settings.preference.theme' : key
            if (await activeSettings.read(targetKey) == null) await activeSettings.write(targetKey, value)
          } },
        } : {}),
        scopeId: SHELL_DEVICE_SCOPE_ID,
      }).catch((error: unknown) => {
        throw tagBootStageError(error, 'legacy-migration-failed', 'legacy-gate')
      })
      await sealedSource?.clean().catch(() => undefined)
      if (migration.status === 'refused' || migration.status === 'failed') {
        throw new BootDatabaseRefusedError({
          code: `legacy-migration-${migration.status}`,
          reason: `旧库迁移${migration.status === 'refused' ? '被拒绝' : '失败'}（${migration.code}）：${migration.message}。旧数据还在手机上，没有被删除。`,
          preflight: gate.preflight, trace: gate.trace,
        })
      }
      reportProgress({ phase: 'verifying' })
      const migratedIds = migration.merge?.sessionDecisions.filter(({ kind }) => kind !== 'skip-tombstoned').map(({ targetId }) => targetId)
      if (migratedIds !== undefined) {
        migratedSessionIds = migratedIds
        expectSessions(migratedIds)
      }
      nativeBridge = await commitVerifiedNativeMigrationReceipt(driver, {
        sourceVersion: sealedSource?.version ?? await source.version(),
        ...(migration.status === 'migrated' && migration.attemptId !== undefined ? { markerAttemptId: migration.attemptId } : {}),
      }, legacyMigrationMarker)
      await driver.exec('PRAGMA wal_checkpoint(PASSIVE)').catch(() => undefined)
      console.warn(`[boot] 旧库迁移：${migration.status}` + (migration.status === 'already-migrated' ? `（recovered=${String(migration.recovered)}，journalRepaired=${String(migration.journalRepaired)}）` : ''))
    }

    const adapterAppState = {
      currentState: () => AppState.currentState,
      addListener: (event: 'change', listener: (state: unknown) => void) => AppState.addEventListener(event, listener),
    }
    const checkoutWiring = createNativeWorkspaceCheckout(adapterAppState)
    if (lab?.attachment !== false) {
      const { requireOptionalNativeModule } = await import('expo-modules-core')
      const { createSpecializedAttachmentHost } = await import('../src/shell/adapters/specializedAttachmentHost.js')
      const module = requireOptionalNativeModule<import('../src/shell/adapters/specializedAttachmentHost.js').SpecializedAttachmentModule>('JingluoSpecializedAttachment')
      registerNativeAttachmentHost(createSpecializedAttachmentHost(module) ?? null)
    } else { registerNativeAttachmentHost(null) }
    setAttachmentSdkEnabled(lab?.attachment ?? true)
    const environment = await runBootStage('environment-assembly-failed', 'feature-ports', () =>
      assembleFullMobileEnvironment({
        platform: resolveMobilePlatform(), appState: AppState, registry: productionPortRegistry,
        ...(gate.path === 'fresh-install-record' ? { legacySource: createAbsentLegacyIdbSlotPorts(LEGACY_ABSENT_SOURCE_VERSION) } : {}),
        ...(nativeBridge === undefined ? {} : { nativeBridge }),
        driver, network, secureStore, files, exportCache: createNativeExportCacheIo(), ...checkoutWiring,
        backupCryptoHost: nativeCryptoHost, baseUrl: lab?.origin ?? resolveConsumeBaseUrl(),
        ...(lab === undefined ? { directCheckoutUrl: endpointsConfig.pay.cardShopUrl } : {}),
        announcementBaseUrls: [endpointsConfig.download.primaryBase, endpointsConfig.download.fallbackBase],
        translate: (key) => translateUntrusted(key), onSessionLost, onDegraded,
        compactionEndpoints: endpointsConfig.contextCompaction, ...bootPorts.hostInputs,
      }),
    )

    const mergeIsolatedIfPresent = async (control: ReturnType<typeof recoveryWorkspaceControl>): Promise<void> => {
      if (!(await hasRecoveryWorkspace(control))) return
      const isolatedDriver = await createExpoSqliteDriver({ databaseName: RECOVERY_WORKSPACE_DB })
      try {
        const isolatedFiles = createNativeFilePort({ workspaceDirectory: RECOVERY_WORKSPACE_DIRECTORY })
        const isolatedCredentials = createNativeSecureStore({ prefix: RECOVERY_WORKSPACE_CREDENTIAL_PREFIX })
        const hashBytes = async (bytes: Uint8Array): Promise<string> => sha256Hex(bytes)
        const primaryObjects = createMobileObjectBinding(
          { durableFiles: files },
          { hash: hashBytes, now: Date.now, readScopeId: () => SHELL_DEVICE_SCOPE_ID },
        )
        const isolatedObjects = createMobileObjectBinding(
          { durableFiles: isolatedFiles },
          { hash: hashBytes, now: Date.now, readScopeId: () => SHELL_DEVICE_SCOPE_ID },
        )
        const mergeReport = await mergeIsolatedWorkspaceIntoPrimary({
          primaryDriver: driver,
          isolatedDriver,
          ...(primaryObjects === undefined ? {} : { primaryObjects }),
          ...(isolatedObjects === undefined ? {} : { isolatedObjects }),
          primaryCredentials: secureStore,
          isolatedCredentials,
          hasher: hashBytes,
          now: Date.now,
        })
        if (
          mergeReport.mergedSessions > 0 ||
          mergeReport.forkedConflictingSessions > 0 ||
          mergeReport.mergedCredentialKeys > 0
        ) {
          console.warn('[boot] 已将临时隔离工作区中的新记录无损合并回主库', mergeReport)
        }
      } finally {
        await isolatedDriver.close().catch(() => undefined)
      }
    }

    if (isolatedControl !== undefined) {
      await runBootStage('isolated-merge-failed', 'isolated-merge', () => mergeIsolatedIfPresent(isolatedControl))
      await driver.exec('PRAGMA wal_checkpoint(PASSIVE)').catch(() => undefined)
    }
    await verifyPrimaryEnvironmentSessionReadiness(environment, migratedSessionIds)
    registerWalCheckpointer(async () => { await driver.exec('PRAGMA wal_checkpoint(PASSIVE)').catch(() => undefined) })
    return environment
  } catch (error) {
    await driver.close().catch(() => undefined)
    throw error
  }
}

let activeBackgroundEnvironment: Awaited<ReturnType<typeof assembleFullMobileEnvironment>> | null = null
let backgroundPersistenceListenerBound = false
const bindNativeBackgroundPersistence = (
  environment: Awaited<ReturnType<typeof assembleFullMobileEnvironment>>,
): void => {
  activeBackgroundEnvironment = environment
  if (backgroundPersistenceListenerBound) return
  backgroundPersistenceListenerBound = true
  if (Platform.OS === 'web') {
    const doc = webHostGlobal.document as { visibilityState?: string; addEventListener?: (t: string, fn: () => void) => void } | undefined
    const win = webHostGlobal.window as { addEventListener?: (t: string, fn: () => void) => void } | undefined
    doc?.addEventListener?.('visibilitychange', () => {
      if (doc.visibilityState === 'hidden') {
        void flushBackgroundPersistenceFromEnvironment(activeBackgroundEnvironment)
      }
    })
    win?.addEventListener?.('pagehide', () => {
      void flushBackgroundPersistenceFromEnvironment(activeBackgroundEnvironment)
    })
    return
  }
  AppState.addEventListener('change', (nextState) => {
    if (nextState === 'inactive' || nextState === 'background') {
      void flushBackgroundPersistenceFromEnvironment(activeBackgroundEnvironment)
    }
  })
}

const createProductionHostLoader = (
  onSessionLost: () => void, onDegraded: (key: string) => void, onRecoveryWorkspace: () => void,
  reportProgress: StartupProgressReporter, expectSessions: (ids: readonly string[]) => void,
): ShellEnvironmentLoader => async () => {
  const host = resolveHostKind()
  let isolated = false
  const control = recoveryWorkspaceControl()
  const recordPrimaryFailure = (error: unknown): boolean => {
    const code = error instanceof BootDatabaseRefusedError
      ? error.code
      : typeof (error as { readonly code?: unknown } | null)?.code === 'string'
        ? (error as { readonly code: string }).code
        : ''
    if (code === '' || !canUseRecoveryWorkspaceFor(code)) return false
    const rawSubStage = (error as { readonly subStage?: unknown } | null)?.subStage
    const subStage =
      typeof rawSubStage === 'string' && rawSubStage.length > 0
        ? rawSubStage
        : error instanceof BootDatabaseRefusedError
          ? 'legacy-gate'
          : undefined
    void startupFeedbackDiagnostics.record({
      outcome: 'blocked', stage: 'assemble', failureCode: code,
      ...(subStage === undefined ? {} : { subStage }),
      legacyProbe: error instanceof BootDatabaseRefusedError ? error.rescueEvidence : undefined,
      retry: false,
      buildVersion: Constants.nativeAppVersion, buildNumber: Constants.nativeBuildVersion,
    })
    return true
  }
  const reprobeProgress: StartupProgressReporter = (status) => {
    const hasBytes = 'processedBytes' in status && status.processedBytes !== undefined
    const hasItems = 'processedItems' in status && status.processedItems !== undefined
    if (hasBytes || hasItems || status.phase === 'applying' || status.phase === 'readback' || status.phase === 'verifying') {
      reportProgress(status)
    }
  }
  const openPrimaryAndReconcile = (
    reprobeMode = false,
    fullMigrationBudget = false,
  ) =>
    runWithTransientSqliteRetry(() =>
      assembleNativeEnvironment(
        onSessionLost,
        onDegraded,
        reprobeMode && !fullMigrationBudget ? reprobeProgress : reportProgress,
        expectSessions,
        control,
        reprobeMode ? { reprobeMode: true, fullMigrationBudget } : undefined,
      ),
    )
  const environment = host === 'web'
    ? await runWithTransientSqliteRetry(() => assembleWebEnvironment(onSessionLost, onDegraded, reportProgress))
    : Platform.OS === 'android'
      ? await openSelectedWorkspace({
          control,
          primary: () => openPrimaryAndReconcile(false, false),
          isolated: () => assembleNativeRecoveryWorkspace(onSessionLost, onDegraded),
          onPrimaryFailure: recordPrimaryFailure,
          reprobePrimary: {
            attempt: (ctx) =>
              openPrimaryAndReconcile(
                true,
                ctx?.reason === 'build-upgrade' || ctx?.reason === 'manual',
              ),
            onFailure: recordPrimaryFailure,
            buildId: readInstallIdentity(),
            onSkipped: (state) => console.warn('[boot] 隔离恢复工作区冷却期内跳过冷启动同步重探主库', state),
          },
        }).then((result) => { isolated = result.isolated; return result.value })
      : await assembleNativeEnvironment(onSessionLost, onDegraded, reportProgress, expectSessions)
  if (isolated) onRecoveryWorkspace()
  bindNativeBackgroundPersistence(environment)
  registerChatRecoveryPort(createChatRecoveryPortFromEnvironment(environment))
  await applyReplyFixture(environment)
  return environment
}


export const toShellResult = (seq: StartupSequenceResult, phases: readonly BootPhase[]): ShellResult => {
  const ready = mayRenderMainUi(seq.state)
  const shellState: ShellState = ready ? 'ready' : seq.state.kind === 'blocked' ? 'unavailable' : 'recovery'
  const failure = seq.state.kind === 'blocked'
    ? { code: seq.state.code, message: seq.state.reason }
    : seq.state.kind === 'recovering' && seq.state.failure !== null ? seq.state.failure
      : seq.state.kind === 'version-too-new' ? { code: 'version-too-new', message: seq.state.reason } : null
  try {
    const gaps = seq.state.kind === 'blocked' ? seq.state.gaps : []
    record('app_launch', seq.state.kind === 'ready' ? 'info' : 'error', 'app.boot.outcome', {
      ...buildMeta({
        flow: 'app',
        stage: 'app.launch',
        durationMs: seq.durationMs ?? 0,
        status: seq.state.kind === 'ready' ? 'ok' : 'error',
      }),
      event: 'app.boot.outcome',
      result: seq.state.kind,
      count: gaps.length,
      detail: `steps=${seq.steps.join(',')};legacyProbeSkipped=${String(seq.legacyProbeSkipped === true)};gaps=${gaps.map((g) => g.name).join('|')}`,
    })
  } catch {
    // Boot outcome logging must never fail shell resolution.
  }
  return { state: shellState, bootstrap: seq.boot, container: seq.container, phases, failure }
}

export const resolveChatScreenPorts = (
  seq: StartupSequenceResult | null,
  options: { readonly readOnly: boolean; readonly sessionId: string | null; readonly startupChat?: StartupChatHandoff | null; readonly insets?: { readonly top: number; readonly bottom: number } },
) => {
  if (seq === null || options.readOnly || !mayRenderMainUi(seq.state) || seq.container === null) return null
  const startup = options.startupChat?.requestedSessionId === options.sessionId ? options.startupChat : null
  const cachedSession = startup === null ? getCachedSession(seq.container, options.sessionId) : undefined
  const preloadedSession = startup
    ? startup.preload
    : cachedSession === undefined
      ? undefined
      : {
          peek: () => cachedSession,
          consume: () => undefined,
          refreshOnBoot: true,
        }
  return createChatScreenPorts(seq.container, {
    sessionId: startup ? startup.sessionId : options.sessionId,
    ...(preloadedSession === undefined ? {} : { preloadedSession }),
    ...(options.insets === undefined ? {} : { insets: options.insets }),
  })
}

const VersionTooNewScreen = ({ onRetry }: { readonly onRetry: () => void }): ReactNode => (
  <ScrollView contentContainerStyle={styles.container}>
    <Text style={styles.title}>{RESCUE_COPY.versionTooNew.title}</Text>
    <Text style={styles.body}>{RESCUE_COPY.versionTooNew.body}</Text>
    <Text style={styles.hint}>{RESCUE_COPY.versionTooNew.hint}</Text>
    <Text style={styles.hint}>{RESCUE_COPY.keepInstalled}</Text>
    <Pressable style={styles.button} onPress={onRetry}><Text style={styles.buttonText}>{RESCUE_COPY.versionTooNew.retry}</Text></Pressable>
    <Text style={styles.hint}>{RESCUE_COPY.retryHint}</Text>
    <RescueFeedbackEntry outcome="version-too-new" errorCode="version-too-new" reason={RESCUE_COPY.versionTooNew.body} />
  </ScrollView>
)

const readSessionIdParam = (raw: string | string[] | undefined): string | null => {
  const trimmed = (typeof raw === 'string' ? raw : Array.isArray(raw) ? (raw[0] ?? '') : '').trim()
  return trimmed === '' || trimmed === 'new' ? null : trimmed
}

const Shell = (): ReactNode => null

const ThemeRootSurface = ({ children }: { readonly children: ReactNode }): ReactNode => {
  const tokens = useTokens()
  return (
    <GestureHandlerRootView style={[styles.flex, { backgroundColor: tokens.color.bg }]}>
      <View collapsable={false} style={styles.flex}>{children}</View>
    </GestureHandlerRootView>
  )
}

const LoadingScreen = ({ snapshot, reducedMotion }: { readonly snapshot: typeof initialStartupProgress; readonly reducedMotion: boolean }): ReactNode => (
  <View style={[styles.centered, styles.startupSurface]} testID="boot.loading">
    <Image source={require('../assets/startup-whale.png')} style={styles.startupArtwork} resizeMode="contain" accessible={false} />
    <StartupProgress snapshot={snapshot} reducedMotion={reducedMotion} />
  </View>
)

const isDevPreviewPath = (pathname: string): boolean => __DEV__ && pathname.startsWith('/preview')

export default function RootLayout(): ReactNode {
  const pathname = usePathname()
  return isDevPreviewPath(pathname) ? <Slot /> : <AppShellLayout />
}

function AppShellLayout(): ReactNode {
  const router = useRouter()
  const params = useGlobalSearchParams<{ sessionId?: string }>()
  const pathname = usePathname()
  const reducedMotion = useReducedMotion()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const routeSessionId = readSessionIdParam(params.sessionId)
  const [optimisticSwitch, setOptimisticSwitch] = useState<{
    readonly fromRoute: string | null
    readonly target: string | null
  } | null>(null)
  const effectiveRouteSessionId =
    pathname === '/' && optimisticSwitch !== null && optimisticSwitch.fromRoute === routeSessionId
      ? optimisticSwitch.target
      : routeSessionId
  useLayoutEffect(() => {
    if (optimisticSwitch !== null && optimisticSwitch.fromRoute !== routeSessionId) {
      setOptimisticSwitch(null)
    }
  }, [optimisticSwitch, routeSessionId])
  const handleOptimisticSessionSwitch = useCallback(
    (target: string | null): void => {
      const normalized = target === null || target === '' || target === 'new' ? null : target
      if (normalized === routeSessionId) return
      setOptimisticSwitch({ fromRoute: routeSessionId, target: normalized })
    },
    [routeSessionId],
  )
  const lastChatSessionId = useRef<string | null>(null)
  const activeSessionId = resolveActiveChatSession(pathname, effectiveRouteSessionId, lastChatSessionId.current)
  const initialSession = useRef(activeSessionId)
  useLayoutEffect(() => {
    initialSession.current = activeSessionId
    if (pathname === '/') lastChatSessionId.current = effectiveRouteSessionId
  }, [activeSessionId, pathname, effectiveRouteSessionId])
  const insets = useScreenInsets()
  const fullscreenBlurTargetRef = useRef<BlurTargetRef | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [sequenceResult, setSequenceResult] = useState<StartupSequenceResult | null>(null)
  const [result, setResult] = useState<ShellResult | null>(null)
  const [report, setReport] = useState<StartupRecoveryReport | null>(null)
  const [startupChat, setStartupChat] = useState<StartupChatHandoff | null>(null)
  useLayoutEffect(() => { if (startupChat && startupChat.requestedSessionId !== activeSessionId) setStartupChat(null) }, [activeSessionId, startupChat])
  const [startupProgress, setStartupProgress] = useState(initialStartupProgress)
  const [isolatedWorkspace, setIsolatedWorkspace] = useState(false)
  const [reauthPending, setReauthPending] = useState(false)
  const reauthOrigin = useRef<'/' | '/wallet'>('/')
  const currentPathname = useRef(pathname)
  currentPathname.current = pathname
  const reauthShowing = useRef(false)
  const themePreference = useSettingsStore((store) => store.state.theme)
  useEffect(() => {
    try { Appearance.setColorScheme(themePreference === 'system' ? 'unspecified' : themePreference) } catch { /* unsupported */ }
  }, [themePreference])
  useEffect(() => (resolveHostKind() === 'web' ? installWebMobileViewportEngine() : undefined), [])
  const updateCheck = useStartupUpdateGate()
  const updateGate = updateCheck?.gate ?? NO_UPDATE_GATE
  useEffect(() => { if (updateCheck !== null && !updateCheck.checked) recentBugDiagnostics.record('startupUpdateCheckFailed') }, [updateCheck])

  useEffect(() => {
    let alive = true
    const collectedPhases: BootPhase[] = []
    const onPhase = (phase: BootPhase): void => { collectedPhases.push(phase) }
    const preRegisteredSlots = describePortSlots().filter((slot) => slot.state === 'registered').map((slot) => slot.slot)
    if (preRegisteredSlots.length > 0) console.warn(`[boot] 进程级默认注册表里已有槽位 ${preRegisteredSlots.join(' / ')}；生产装配不使用这张表。`)
    const handleSessionLost = (): void => {
      if (!alive) return
      recentBugDiagnostics.record('accountSessionExpired')
      if (!reauthShowing.current) {
        reauthOrigin.current = currentPathname.current === '/wallet' ? '/wallet' : '/'
        setReauthPending(true)
      }
    }
    const handleDegraded = (key: string): void => { if (alive) recentBugDiagnostics.record(key) }
    let acceptingProgress = true
    const reportProgress: StartupProgressReporter = (status) => {
      if (alive && acceptingProgress) setStartupProgress((previous) => advanceStartupProgress(previous, status))
    }
    let expectedSessions: readonly string[] = []
    let usedIsolatedWorkspace = false
    const loader = createProductionHostLoader(
      handleSessionLost, handleDegraded, () => { usedIsolatedWorkspace = true }, reportProgress, (ids) => { expectedSessions = ids },
    )
    if (Platform.OS !== 'web') {
      void Promise.resolve().then(() => startupFeedbackDiagnostics.attach(createNativeSecureStore({ prefix: 'jingluo.diagnostics' }))).catch(() => undefined)
    }
    let verifiedChat: StartupChatHandoff | null = null
    const bootPromise = runStartupSequence({
      load: loader, hooks: { onPhase },
      verifyReady: async (container) => {
        reportProgress({ phase: 'preparing' })
        const routeAtProbe = initialSession.current
        const startupSessionSample = container.ports.features.sessions.store.loadStartupSessionSample
        let verified = await verifyStartupSessionReadiness(container.features.sessions, routeAtProbe, expectedSessions, startupSessionSample)
        await hydrateSettingsPersistenceFromContainer(container).catch(() => undefined)
        while (alive && verified.requestedSessionId !== initialSession.current) {
          verified = await verifyStartupSessionReadiness(container.features.sessions, initialSession.current, expectedSessions, startupSessionSample)
        }
        verifiedChat = createStartupChatHandoff(verified)
      },
    }).then((seq) => ({ seq, shell: toShellResult(seq, collectedPhases) }))
    void bootPromise.then(async ({ seq, shell }) => {
      if (!alive) return
      const appConfigVersion = typeof getAppConfig === 'function' ? getAppConfig().version : null
      const buildVersion = Constants.nativeAppVersion ?? appConfigVersion?.version ?? null
      const buildNumber =
        Constants.nativeBuildVersion ?? (appConfigVersion !== null ? String(appConfigVersion.versionCode) : null)
      const subStage =
        seq?.state.kind === 'blocked' || seq?.state.kind === 'recovering'
          ? (seq.state.subStage ?? undefined)
          : undefined
      void startupFeedbackDiagnostics.record({
        outcome: seq?.state.kind ?? (shell.state === 'ready' ? 'ready' : 'blocked'),
        isolated: usedIsolatedWorkspace, retry: attempt > 0, stage: seq?.steps.at(-1),
        ...(subStage === undefined ? {} : { subStage }),
        failureCode: shell.failure?.code,
        legacyProbe: seq?.state.kind === 'blocked' ? seq.state.rescueEvidence : undefined,
        buildVersion, buildNumber,
      })
      if (shell.state !== 'ready' && typeof recordError === 'function') {
        const failureCode = shell.failure?.code ?? seq.state.kind
        recordError(
          `app.boot.${shell.state}:${failureCode}`,
          {
            ...buildMeta({
              flow: 'app',
              stage: 'app.launch',
              attempt: attempt + 1,
              status: 'error',
            }),
            code: failureCode,
            detail: subStage
              ? `code=${failureCode};subStage=${subStage};steps=${seq.steps.join(',')}`
              : `code=${failureCode};steps=${seq.steps.join(',')}`,
          },
          new Error(shell.failure?.message ?? seq.state.kind),
        )
      }
      try {
        const bootTelemetry = (
          shell.container?.ports as {
            readonly telemetry?: {
              readonly record?: (event: string, detail: Readonly<Record<string, unknown>>) => void
            }
          } | null | undefined
        )?.telemetry
        if (bootTelemetry?.record !== undefined) {
          bootTelemetry.record('app.boot.outcome', {
            state: seq.state.kind,
            steps: seq.steps,
            durationMs: seq.durationMs ?? 0,
            legacyProbeSkipped: seq.legacyProbeSkipped === true,
            gaps: seq.state.kind === 'blocked' ? seq.state.gaps : [],
          })
        } else {
          record(
            seq.state.kind === 'ready' ? 'state_snapshot' : 'error',
            seq.state.kind === 'ready' ? 'info' : 'error',
            'app.boot.outcome',
            buildMeta({
              flow: 'app',
              stage: 'app.launch',
              attempt: attempt + 1,
              status: seq.state.kind === 'ready' ? 'ok' : 'error',
              ...(seq.durationMs === undefined ? {} : { durationMs: seq.durationMs }),
            }),
          )
        }
      } catch {
        // Telemetry failures must not block boot completion.
      }
      if (shell.container !== null && shell.state === 'ready') {
        void restoreAccountSessionFromContainer(shell.container, readInstallIdentity()).then(
          (outcome) => {
            if (alive && outcome.status === 'expired') {
              console.warn(`[auth] 会话恢复判定为失效（${outcome.reason}），已回落未登录并提示重新登录`)
              handleSessionLost()
            }
          },
          (error: unknown) => {
            if (alive) recentBugDiagnostics.record('accountSessionRestoreFailed')
            console.warn('[auth] 会话恢复流程异常（继续以未登录态启动）', error)
          },
        )
      }
      acceptingProgress = false
      setIsolatedWorkspace(usedIsolatedWorkspace)
      if (seq.state.kind === 'ready') { setStartupChat(verifiedChat); setStartupProgress(completeStartupProgress()) }
      setSequenceResult(seq); setResult(shell)
      const container = shell.container
      if (container === null) return
      registerChatRecoveryPort(createChatRecoveryPortFromContainer(container))
      void runStartupRecovery().then((next) => { if (alive) setReport(next) })
    })
    return () => { alive = false }
  }, [attempt])

  const retry = useCallback(() => {
    setSequenceResult(null); setResult(null); setStartupChat(null); setIsolatedWorkspace(false); setStartupProgress(initialStartupProgress)
    setAttempt((value) => value + 1)
  }, [])

  const bootState: BootState | null = sequenceResult?.state ?? null
  const gateReadOnly = sequenceResult?.readOnly?.readOnly === true
  const isReady = result !== null && result.state === 'ready' && (bootState === null || mayRenderMainUi(bootState))

  useEffect(() => {
    if (!reauthPending || reauthShowing.current || !isReady || updateGate.forced) return
    reauthShowing.current = true
    setReauthPending(false)
    if (pathname === '/login') { reauthShowing.current = false; return }
    const loginHref = reauthOrigin.current === '/wallet' ? '/login?from=/wallet' : '/login?from=/'
    void showAlert({
      title: translateUntrusted('reauthPromptTitle'),
      buttons: [
        { key: 'later', text: translateUntrusted('cancel'), style: 'cancel' },
        { key: 'login', text: translateUntrusted('reauthPromptAction') },
      ],
    }).then((action) => {
      if (action === 'login' && !currentPathname.current.startsWith('/login')) router.push(loginHref)
    }).finally(() => { reauthShowing.current = false })
  }, [isReady, pathname, reauthPending, router, updateGate.forced])

  const resolvedPlatform =
    typeof resolveMobilePlatform === 'function'
      ? resolveMobilePlatform()
      : Platform.OS === 'android' || Platform.OS === 'ios' || Platform.OS === 'web'
        ? Platform.OS
        : 'unknown'
  const bootFailure: ShellBootFailure | null =
    result === null || result.state === 'ready'
      ? null
      : {
          outcome: sequenceResult?.state.kind ?? result.state,
          code:
            result.failure?.code ??
            (sequenceResult?.state.kind === 'blocked'
              ? sequenceResult.state.code
              : sequenceResult?.state.kind === 'version-too-new'
                ? 'version-too-new'
                : null),
          subStage:
            sequenceResult?.state.kind === 'blocked' || sequenceResult?.state.kind === 'recovering'
              ? (sequenceResult.state.subStage ?? null)
              : null,
          reason:
            result.failure?.message ??
            (sequenceResult?.state.kind === 'blocked' || sequenceResult?.state.kind === 'version-too-new'
              ? sequenceResult.state.reason
              : null),
          steps: sequenceResult?.steps,
          gaps: sequenceResult?.state.kind === 'blocked' ? sequenceResult.state.gaps?.map((g) => g.name) : undefined,
        }

  const legacyRecovery = useMemo(
    () =>
      Platform.OS === 'android' && typeof buildShellLegacyRecovery === 'function'
        ? buildShellLegacyRecovery(isolatedWorkspace, retry)
        : null,
    [isolatedWorkspace, retry],
  )

  const runtime: ShellRuntime = {
    state: result === null ? 'loading' : result.state,
    container: isReady ? result.container : null,
    readOnly: gateReadOnly || updateGate.forced || (result !== null && result.state !== 'ready'),
    startupRecovery: report,
    updateGate,
    retryBoot: retry,
    platform: resolvedPlatform,
    bootFailure,
    failure: result?.failure ?? null,
    legacyRecovery,
  }

  const committedChatPorts = useRef<{ sequence: typeof sequenceResult; insets: typeof insets; sessionId: string | null; ports: ReturnType<typeof resolveChatScreenPorts> } | null>(null)
  const chatPorts = useMemo(() => {
    const previous = committedChatPorts.current
    if (!runtime.readOnly && previous !== null &&
        previous.sequence === sequenceResult && previous.insets === insets &&
        previous.sessionId === activeSessionId && previous.ports !== null) {
      return previous.ports
    }
    if (!runtime.readOnly && activeSessionId !== null && previous !== null &&
        previous.sequence === sequenceResult && previous.insets === insets &&
        (previous.sessionId === null || previous.sessionId === activeSessionId) &&
        previous.ports?.sessionId === 'new' && previous.ports.currentSessionId?.() === activeSessionId) {
      return previous.ports
    }
    return resolveChatScreenPorts(sequenceResult, { readOnly: runtime.readOnly, sessionId: activeSessionId, startupChat, insets })
  }, [sequenceResult, runtime.readOnly, activeSessionId, startupChat, insets])
  useLayoutEffect(() => { committedChatPorts.current = { sequence: sequenceResult, insets, sessionId: activeSessionId, ports: chatPorts } }, [sequenceResult, insets, activeSessionId, chatPorts])

  if (result === null) return <MobileProviders><LoadingScreen snapshot={startupProgress} reducedMotion={reducedMotion} /></MobileProviders>

  return (
    <MobileProviders>
      <BackNavigationProvider port={hostBackNavigationPort()}>
      <ShellRuntimeProvider value={runtime}>
        <Shell />
        {/* Settled startup can use update/alert/share hosts; pending boot never mounts them. */}
        <ForcedUpdateDialog />
        {/*
          跨端弹层宿主也挂在根部，理由同上一行：`showAlert` / `shareContent` 是**全模式**都要能用的
          （只读安全模式下照样有「删除会话 / 退出登录」这类确认），所以不能挂在 `isReady` 或
          `readOnlyMode` 的分支里。DOM 宿主上这两颗宿主没挂 = 请求排进模块级队列等一个永远不来的
          宿主，promise 永不 settle、也不报错 —— 挂载缺失只会在点下去那一刻无声地卡住。
        */}
        <AppAlertHost />
        <AppShareToastHost />
        {bootState !== null && bootState.kind === 'version-too-new' ? (
          <VersionTooNewScreen onRetry={retry} />
        ) : null}
        {bootState?.kind !== 'version-too-new' ? (
          <ChatScreenPortsProvider ports={isReady ? chatPorts : null} onOptimisticSessionSwitch={handleOptimisticSessionSwitch}>
            <ThemeRootSurface>
              <BlurTargetView ref={fullscreenBlurTargetRef} style={styles.flex}>
                {/*
                  根导航用 Stack，不是 Slot：Slot 没有导航栈，切分组就会把聊天页整个卸掉 —— 背后只剩一片白，
                  回来还得重新装载。两个分组按语义分开呈现：
                    · `(main)` 仍是 transparentModal —— 它现在只剩设置弹层，弹层必须与背后的聊天页共存
                      （遮罩压暗的是**真实存在**的聊天界面，不是一张截图），所以聊天页留在下面不 detach，
                      代价是一次透明合成，而设置本来就是低频动作；
                    · `(screen)` 是普通推屏 —— 钱包 / 模型 / 数据保护 / 会话抽屉是换屏，聊天页应当正常 detach。
                      以前它们也在 `(main)` 里，于是每次进这些整屏页都要做整屏透明合成、聊天页还不释放，
                      那才是切页卡顿的结构性原因。V3 用原生淡入淡出连接同风格外壳，避免整屏横向滑动。
                */}
                <Stack screenOptions={{ headerShown: false, animation: 'none' }}>
                  <Stack.Screen
                    name="(main)"
                    options={{
                      presentation: 'transparentModal',
                      animation: reducedMotion ? 'none' : 'fade',
                      animationDuration: 200,
                      contentStyle: { backgroundColor: 'transparent' },
                    }}
                  />
                  {/* The auxiliary groups are opaque: one native transition, not stacked transparent sheets. */}
                  <Stack.Screen name="(screen)" options={{ animation: reducedMotion ? 'none' : 'fade', animationDuration: 180 }} />
                  <Stack.Screen
                    name="(auth)"
                    options={{
                      presentation: 'transparentModal',
                      animation: reducedMotion ? 'none' : 'fade',
                      animationDuration: isLiquidGlass ? 200 : 180,
                      contentStyle: { backgroundColor: 'transparent' },
                    }}
                  />
                </Stack>
                <LazyMathWorkHostSlot />
              </BlurTargetView>
              <FullscreenZoomHost blurTarget={fullscreenBlurTargetRef} />
            </ThemeRootSurface>
          </ChatScreenPortsProvider>
        ) : null}
      </ShellRuntimeProvider>
      </BackNavigationProvider>
    </MobileProviders>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 }, container: { padding: 24, gap: 12 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  startupSurface: { backgroundColor: '#0F162F' }, startupArtwork: { width: 180, height: 180 },
  title: { fontSize: 18, fontWeight: '600' }, subtitle: { fontSize: 15, fontWeight: '600', marginTop: 8 },
  body: { fontSize: 14, lineHeight: 20 }, line: { fontSize: 13, lineHeight: 18 },
  hint: { fontSize: 13, lineHeight: 18, color: MOBILE_THEME.color.textMuted },
  banner: { padding: 12, gap: 6, borderRadius: MOBILE_THEME.radius.sm },
  bannerWarn: { backgroundColor: '#fdf2f2', borderColor: MOBILE_THEME.color.danger, borderWidth: 1 },
  button: { paddingVertical: 12, paddingHorizontal: 16, borderRadius: MOBILE_THEME.radius.md, backgroundColor: MOBILE_THEME.color.surface, borderColor: MOBILE_THEME.color.border, borderWidth: 1 },
  buttonText: { fontSize: 14, color: MOBILE_THEME.color.text }, link: { fontSize: 14, color: MOBILE_THEME.color.danger },
})
