/** 设置页 Mock 场景（复用 selectSettingsPanels；空对象占位能力端口，不读 journal/SecureStore）。 */
import { isTranslationKey, translateUntrusted } from '../../../../../src/i18n/index.js'
import { createDangerGate } from '../../presentation/settings/dangerousAction.js'
import type { SettingsCapability, SettingsPorts } from '../../presentation/settings/settingsBlocks.js'
import { selectSettingsPanels, type SettingsPanelsView } from '../../presentation/settings/settingsPanelsViewModel.js'
import type { PreviewState } from '../preview/state.js'

const ALL_CAPABILITIES: readonly SettingsCapability[] = [
  'models', 'accounts', 'wallet', 'ids', 'purchases',
  'appUpdate', 'feedbackPreview', 'feedbackSubmit', 'historyStore', 'sessionsStore',
]

const wiredPorts = (): SettingsPorts =>
  Object.fromEntries(ALL_CAPABILITIES.map((c) => [c, {}])) as SettingsPorts

const PREVIEW_DB_VERSION = 12
const BASE = {
  preferences: { theme: 'system' as const },
  credentials: { apiKey: 'sk-preview-000000000000abcd', cardNo: '0123456789abcdef' },
  dangerGate: createDangerGate(),
}
const NO_READ_ONLY = { readOnly: false, reason: null, requiredVersionCode: null } as const

export const mockSettingsView = (state: PreviewState): SettingsPanelsView => {
  if (state === 'error') {
    return selectSettingsPanels({
      ...BASE,
      ports: wiredPorts(),
      storage: {
        dbVersion: PREVIEW_DB_VERSION,
        targetVersion: PREVIEW_DB_VERSION,
        lastMigration: { outcome: 'failed', code: 'MIGRATION_WRITE_FAILED', atMs: 1735660800000 },
        block: 'blocked',
      },
      readOnly: { readOnly: true, reason: 'forced-update', requiredVersionCode: 60 },
    })
  }
  if (state === 'loading' || state === 'empty') {
    return selectSettingsPanels({
      ...BASE,
      ports: state === 'loading' ? wiredPorts() : {},
      storage: { dbVersion: null, targetVersion: PREVIEW_DB_VERSION, lastMigration: null, block: 'none' },
      readOnly: NO_READ_ONLY,
    })
  }
  return selectSettingsPanels({
    ...BASE,
    ports: wiredPorts(),
    storage: {
      dbVersion: PREVIEW_DB_VERSION,
      targetVersion: PREVIEW_DB_VERSION,
      lastMigration: { outcome: 'succeeded', code: null, atMs: 1735660800000 },
      block: 'none',
    },
    readOnly: NO_READ_ONLY,
  })
}

export const mockSettingsTranslate = (key: string): string => (isTranslationKey(key) ? translateUntrusted(key) : key)
