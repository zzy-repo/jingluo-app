/**
 * Config plugin：幂等注入必需 Android 权限与外部文件唤起（VIEW/SEND）intent-filter。
 */
import { createRunOncePlugin, withAndroidManifest } from '@expo/config-plugins'
import type { AndroidManifest, ConfigPlugin } from '@expo/config-plugins'

export const REQUIRED_ANDROID_PERMISSIONS = [
  'android.permission.REQUEST_INSTALL_PACKAGES',
  'android.permission.RECORD_AUDIO',
] as const

export const EXTERNAL_IMPORT_MIME_TYPES = [
  'application/zip',
  'application/json',
  'text/markdown',
  'application/octet-stream',
] as const

const EXTERNAL_IMPORT_SCHEMES = ['content', 'file'] as const

type ManifestActivity = NonNullable<NonNullable<AndroidManifest['manifest']['application']>[number]['activity']>[number]
type ManifestIntentFilter = NonNullable<ManifestActivity['intent-filter']>[number]

type ExternalIntentSpec = {
  readonly action: string
  readonly categories: readonly string[]
  readonly schemes: readonly string[]
  readonly mimeTypes: readonly string[]
}

const EXTERNAL_IMPORT_INTENT_SPECS: readonly ExternalIntentSpec[] = [
  {
    action: 'android.intent.action.VIEW',
    categories: ['android.intent.category.DEFAULT', 'android.intent.category.BROWSABLE'],
    schemes: EXTERNAL_IMPORT_SCHEMES,
    mimeTypes: EXTERNAL_IMPORT_MIME_TYPES,
  },
  {
    action: 'android.intent.action.SEND',
    categories: ['android.intent.category.DEFAULT'],
    schemes: [],
    mimeTypes: EXTERNAL_IMPORT_MIME_TYPES,
  },
]

const findMainActivity = (manifest: AndroidManifest['manifest']): ManifestActivity | undefined => {
  const activities = manifest.application?.[0]?.activity ?? []
  return activities.find((activity) =>
    (activity['intent-filter'] ?? []).some((filter) =>
      (filter.action ?? []).some((a) => a.$?.['android:name'] === 'android.intent.action.MAIN')
      && (filter.category ?? []).some((c) => c.$?.['android:name'] === 'android.intent.category.LAUNCHER'),
    ),
  ) ?? activities[0]
}

const matchesExternalIntentFilter = (filter: ManifestIntentFilter, spec: ExternalIntentSpec): boolean => {
  if (!(filter.action ?? []).some((i) => i.$?.['android:name'] === spec.action)) return false
  const categories = new Set((filter.category ?? []).map((i) => i.$?.['android:name']).filter(Boolean))
  if (!spec.categories.every((c) => categories.has(c))) return false
  const dataEntries = filter.data ?? []
  const schemes = new Set(dataEntries.map((i) => i.$?.['android:scheme']).filter(Boolean))
  const mimeTypes = new Set(dataEntries.map((i) => i.$?.['android:mimeType']).filter(Boolean))
  return spec.schemes.every((s) => schemes.has(s)) && spec.mimeTypes.every((m) => mimeTypes.has(m))
}

const buildExternalIntentFilter = (spec: ExternalIntentSpec): ManifestIntentFilter => ({
  action: [{ $: { 'android:name': spec.action } }],
  category: spec.categories.map((name) => ({ $: { 'android:name': name } })),
  data: [
    ...spec.schemes.map((scheme) => ({ $: { 'android:scheme': scheme } })),
    ...spec.mimeTypes.map((mimeType) => ({ $: { 'android:mimeType': mimeType } })),
  ],
})

const withCapabilitiesManifest: ConfigPlugin = (config) =>
  withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest
    const permissions = manifest['uses-permission'] ?? []
    for (const name of REQUIRED_ANDROID_PERMISSIONS) {
      if (!permissions.some((entry) => entry.$['android:name'] === name)) {
        permissions.push({ $: { 'android:name': name } })
      }
    }
    manifest['uses-permission'] = permissions

    const mainActivity = findMainActivity(manifest)
    if (mainActivity !== undefined) {
      const intentFilters = mainActivity['intent-filter'] ?? []
      for (const spec of EXTERNAL_IMPORT_INTENT_SPECS) {
        if (!intentFilters.some((filter) => matchesExternalIntentFilter(filter, spec))) {
          intentFilters.push(buildExternalIntentFilter(spec))
        }
      }
      mainActivity['intent-filter'] = intentFilters
    }
    return cfg
  })

export const withMobileCapabilities: ConfigPlugin = createRunOncePlugin(
  withCapabilitiesManifest,
  'with-mobile-capabilities',
  '0.1.0',
)

export default withMobileCapabilities
