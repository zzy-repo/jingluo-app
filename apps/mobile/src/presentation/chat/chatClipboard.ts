import type { ClipboardAudioPort } from '../../infrastructure/platform/contracts.js'
import { createWebClipboardAudioPort } from '../../infrastructure/platform/clipboardAudioPortWeb.js'
import { systemSharePort } from './chatPlatformAdapter.js'

export const copyText = async (
  text: string,
  port: ClipboardAudioPort = createWebClipboardAudioPort(),
): Promise<boolean> => {
  await port.writeText(text)
  return true
}

export const copyChatTextWithoutPort = async (text: string): Promise<boolean> => {
  const viaClipboard = await copyText(text).then(
    () => true,
    () => false,
  )
  if (viaClipboard) return true
  return systemSharePort.shareText(text).catch(() => false)
}
