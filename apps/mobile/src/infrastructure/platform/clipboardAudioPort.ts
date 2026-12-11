/** ClipboardAudioPort contract: permission denials & autoplay blocks always throw ClipboardAudioError. */
import type { Capability } from '@jingluo/contracts/capability'

export const CLIPBOARD_AUDIO_PORT = 'clipboardAudioPort'
export type ClipboardAudioErrorKind = 'denied' | 'unsupported' | 'autoplay-blocked' | 'playback-failed'

export class ClipboardAudioError extends Error {
  readonly kind: ClipboardAudioErrorKind
  constructor(kind: ClipboardAudioErrorKind, message: string, cause?: unknown) {
    super(message)
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
    this.name = 'ClipboardAudioError'
    this.kind = kind
  }
}

export type AudioCue = 'copy-done' | 'copy-failed' | 'notify'
export type ClipboardAudioCapability = { readonly clipboard: Capability; readonly audio: Capability }

export interface ClipboardAudioPort {
  capability(): ClipboardAudioCapability
  writeText(text: string): Promise<void>
  readText(): Promise<string>
  playCue(cue: AudioCue): Promise<void>
}

const errorNameOf = (error: unknown): string => {
  const name = (error as { name?: unknown } | null)?.name
  return typeof name === 'string' ? name : ''
}
const isDenial = (name: string): boolean => name === 'NotAllowedError' || name === 'SecurityError'
const isUnsupported = (name: string): boolean => name === 'NotSupportedError' || name === 'ReferenceError' || name === 'TypeError'

export const classifyClipboardFailure = (error: unknown): ClipboardAudioError => {
  if (error instanceof ClipboardAudioError) return error
  const name = errorNameOf(error)
  const message = error instanceof Error ? error.message : String(error)
  if (isDenial(name)) return new ClipboardAudioError('denied', `clipboard permission denied: ${message}`, error)
  if (isUnsupported(name)) return new ClipboardAudioError('unsupported', `clipboard unavailable: ${message}`, error)
  return new ClipboardAudioError('unsupported', `clipboard failed: ${message}`, error)
}

export const classifyAudioFailure = (error: unknown): ClipboardAudioError => {
  if (error instanceof ClipboardAudioError) return error
  const name = errorNameOf(error)
  const message = error instanceof Error ? error.message : String(error)
  if (isDenial(name)) return new ClipboardAudioError('autoplay-blocked', `audio blocked by autoplay policy: ${message}`, error)
  if (isUnsupported(name)) return new ClipboardAudioError('unsupported', `audio unavailable: ${message}`, error)
  return new ClipboardAudioError('playback-failed', `audio playback failed: ${message}`, error)
}

export const CLIPBOARD_AUDIO_PORT_METHODS: readonly string[] = ['capability', 'writeText', 'readText', 'playCue']
