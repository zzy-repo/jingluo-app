/**
 * Android 原生模块登记（config plugin 骨架；DiagnosticsDevice 仍真实现待迁，L1 起其余三模块已迁入 jingluo-native）。
 * prebuild 期幂等写入模块 meta-data、ARTIFACT_VARIANT、FileProvider + file_provider_paths.xml、Custom Tabs <queries>。
 */
import { createRunOncePlugin, withAndroidManifest, withDangerousMod } from '@expo/config-plugins'
import type { ConfigPlugin, ExpoConfig } from '@expo/config-plugins'
import fs from 'node:fs'
import path from 'node:path'

export const NATIVE_MODULE_NAMES = {
  appUpdate: 'AppUpdate',
  checkoutBrowser: 'CheckoutBrowser',
  deviceIdentity: 'DeviceFingerprint',
  renderProcessGuard: 'DiagnosticsDevice',
} as const

export const MODULE_META_PREFIX = 'com.jingluo.native-module.'
export const SKELETON_VALUE = 'skeleton-pending-migration'
export const LINKED_VALUE = 'expo-module@0.1.0'
export const ARTIFACT_VARIANT_KEY = `${MODULE_META_PREFIX}ARTIFACT_VARIANT`
export const FILE_PROVIDER_PATHS_RESOURCE = 'file_provider_paths'
export const FILE_PROVIDER_PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <cache-path name="apk_cache" path="." />
    <external-cache-path name="apk_cache_external" path="." />
    <external-path name="apk_external" path="." />
</paths>
`

export const resolveArtifactVariant = (env: NodeJS.ProcessEnv = process.env): 'standard' | 'internal' =>
  env.ARTIFACT_VARIANT === 'internal' || env.IS_INTERNAL_BUILD === '1' ? 'internal' : 'standard'

type ManifestEl = { $?: Record<string, string> }
type ManifestApp = ManifestEl & { 'meta-data'?: ManifestEl[]; provider?: (ManifestEl & { 'meta-data'?: ManifestEl[] })[] }
type AndroidManifestRoot = { manifest?: { application?: ManifestApp[]; queries?: { intent?: { action?: ManifestEl[]; data?: ManifestEl[] }[] }[] } }

const readManifest = (config: ExpoConfig) => {
  const root = (config as unknown as { modResults?: AndroidManifestRoot }).modResults
  if (root?.manifest !== undefined) return root.manifest
  const keys = root == null ? String(root) : Object.keys(root).join(', ')
  throw new Error(`withAndroidNativeModules：config.modResults 缺 manifest 根节点（实际键：${keys}）`)
}

const requireApplication = (manifest: NonNullable<AndroidManifestRoot['manifest']>): ManifestApp => {
  const app = manifest.application?.[0]
  if (app === undefined) throw new Error('withAndroidNativeModules：AndroidManifest 里没有 <application>')
  return app
}

const upsertMetaData = (app: ManifestApp, key: string, value: string): void => {
  const metaData = app['meta-data'] ?? []
  const existing = metaData.find((e) => e.$?.['android:name'] === key)
  if (existing === undefined) metaData.push({ $: { 'android:name': key, 'android:value': value } })
  else if (existing.$ !== undefined && existing.$['android:value'] !== value) existing.$['android:value'] = value
  app['meta-data'] = metaData
}

const withModuleMetaData = (moduleName: string, value: string = SKELETON_VALUE): ConfigPlugin => (config) =>
  withAndroidManifest(config, (cfg) => { upsertMetaData(requireApplication(readManifest(cfg)), `${MODULE_META_PREFIX}${moduleName}`, value); return cfg })

const withArtifactVariant: ConfigPlugin = (config) =>
  withAndroidManifest(config, (cfg) => { upsertMetaData(requireApplication(readManifest(cfg)), ARTIFACT_VARIANT_KEY, resolveArtifactVariant()); return cfg })

const withUpdateFileProvider: ConfigPlugin = (config) =>
  withAndroidManifest(config, (cfg) => {
    const applicationId = cfg.android?.package
    if (!applicationId) throw new Error('withAndroidNativeModules：缺 config.android.package，无法为 FileProvider 生成 authority')
    const app = requireApplication(readManifest(cfg))
    const authority = `${applicationId}.fileprovider`
    const providers = app.provider ?? []
    if (!providers.some((e) => e.$?.['android:authorities'] === authority)) {
      providers.push({
        $: { 'android:name': 'androidx.core.content.FileProvider', 'android:authorities': authority, 'android:exported': 'false', 'android:grantUriPermissions': 'true' },
        'meta-data': [{ $: { 'android:name': 'android.support.FILE_PROVIDER_PATHS', 'android:resource': `@xml/${FILE_PROVIDER_PATHS_RESOURCE}` } }],
      })
    }
    app.provider = providers
    return cfg
  })

const withFileProviderPaths: ConfigPlugin = (config) =>
  withDangerousMod(config, ['android', async (cfg) => {
    const xmlDir = path.join(cfg.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'xml')
    const target = path.join(xmlDir, `${FILE_PROVIDER_PATHS_RESOURCE}.xml`)
    fs.mkdirSync(xmlDir, { recursive: true })
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== FILE_PROVIDER_PATHS_XML) {
      fs.writeFileSync(target, FILE_PROVIDER_PATHS_XML, 'utf8')
    }
    return cfg
  }])

const withCustomTabsQueries: ConfigPlugin = (config) =>
  withAndroidManifest(config, (cfg) => {
    const manifest = readManifest(cfg)
    const queries = manifest.queries ?? []
    if (!queries.some((g) => (g.intent ?? []).some((i) => (i.data ?? []).some((d) => d.$?.['android:scheme'] === 'https')))) {
      queries.push({ intent: [{ action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }], data: [{ $: { 'android:scheme': 'https' } }] }] })
    }
    manifest.queries = queries
    return cfg
  })

export const withAndroidAppUpdate: ConfigPlugin = createRunOncePlugin(withModuleMetaData(NATIVE_MODULE_NAMES.appUpdate, LINKED_VALUE), 'with-android-app-update', '0.1.0')
export const withAndroidCheckoutBrowser: ConfigPlugin = createRunOncePlugin(withModuleMetaData(NATIVE_MODULE_NAMES.checkoutBrowser, LINKED_VALUE), 'with-android-checkout-browser', '0.1.0')
export const withAndroidDeviceIdentity: ConfigPlugin = createRunOncePlugin(withModuleMetaData(NATIVE_MODULE_NAMES.deviceIdentity, LINKED_VALUE), 'with-android-device-identity', '0.1.0')
export const withAndroidRenderProcessGuard: ConfigPlugin = createRunOncePlugin(withModuleMetaData(NATIVE_MODULE_NAMES.renderProcessGuard, SKELETON_VALUE), 'with-android-render-process-guard', '0.1.0')

export const withAndroidNativeModules: ConfigPlugin = createRunOncePlugin(
  (config) => [
    withAndroidAppUpdate, withAndroidCheckoutBrowser, withAndroidDeviceIdentity, withAndroidRenderProcessGuard,
    withArtifactVariant,
    withUpdateFileProvider, withCustomTabsQueries, withFileProviderPaths,
  ].reduce((current, plugin) => plugin(current), config),
  'with-android-native-modules',
  '0.1.0',
)

export default withAndroidNativeModules
