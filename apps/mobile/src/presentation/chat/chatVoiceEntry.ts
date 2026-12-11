import { getSpec, type ProviderKind } from '../../../../../src/services/api/providers.js'
import { useApiConfig } from '../../../../../src/services/api/apiConfig.js'
import { voiceInputAvailable } from './chatPlatformAdapter.js'

export { voiceInputAvailable } from './chatPlatformAdapter.js'

const COMPACT_TOOLBAR_KIND: ProviderKind = 'deepseek'

export const voiceEntryVisible = (kind: string | null | undefined): boolean => {
  const caps = getSpec(kind).caps
  return caps.asr && kind !== COMPACT_TOOLBAR_KIND && voiceInputAvailable()
}

export const useVoiceEntryVisible = (): boolean => voiceEntryVisible(useApiConfig((state) => state.kind))
