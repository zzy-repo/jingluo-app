/** Web ClipboardAudioPort: `navigator.clipboard` (+ execCommand fallback) and singleton AudioContext reuse. */
import { CLIPBOARD_AUDIO_PORT, ClipboardAudioError, classifyAudioFailure, classifyClipboardFailure, type AudioCue, type ClipboardAudioPort } from './clipboardAudioPort.js'
import { capabilityAvailable, capabilityBlocked, capabilityDegraded, requireCapability, type Capability } from '@jingluo/contracts/capability'

export type ClipboardHost = { writeText(text: string): Promise<void>; readText(): Promise<string> }
export type AudioHost = { play(cue: AudioCue): Promise<void> }
export type WebClipboardAudioOptions = { clipboard?: ClipboardHost | null; audio?: AudioHost | null; insecure?: boolean }

type AudioContextLike = {
  state: string; currentTime: number; destination: unknown
  resume(): Promise<void>; close(): Promise<void>
  createOscillator(): { frequency: { value: number }; type: string; connect(t: unknown): void; disconnect?(): void; start(): void; stop(w: number): void; onended?: (() => void) | null }
  createGain(): { gain: { value: number }; connect(t: unknown): void; disconnect?(): void }
}

const audioContextCtor = (): (new () => AudioContextLike) | null => {
  const scope = globalThis as { AudioContext?: new () => AudioContextLike; webkitAudioContext?: new () => AudioContextLike }
  return scope.AudioContext ?? scope.webkitAudioContext ?? null
}

type DocumentLike = {
  body: { appendChild(node: unknown): unknown } | null
  createElement(tag: 'textarea'): { value: string; readOnly: boolean; style: { cssText: string }; focus(o?: { preventScroll?: boolean }): void; select(): void; setSelectionRange(s: number, e: number): void; remove(): void }
  execCommand?(command: string): boolean
}

const EXEC_COMMAND_HOST = Symbol('execCommandClipboardHost')

const execCommandClipboardHost = (): ClipboardHost | null => {
  const doc = (globalThis as { document?: DocumentLike }).document
  if (!doc || typeof doc.execCommand !== 'function' || doc.body === null) return null
  const host: ClipboardHost & { [EXEC_COMMAND_HOST]?: true } = {
    writeText: async (text) => {
      const el = doc.createElement('textarea')
      el.value = text; el.readOnly = true; el.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px'
      let copied = false
      try {
        doc.body?.appendChild(el); el.focus({ preventScroll: true }); el.select(); el.setSelectionRange(0, el.value.length)
        copied = doc.execCommand?.('copy') === true
      } finally { el.remove() }
      if (!copied) throw new ClipboardAudioError('unsupported', 'execCommand("copy") returned false')
    },
    readText: async () => { throw new ClipboardAudioError('unsupported', 'clipboard read needs a secure context') },
  }
  host[EXEC_COMMAND_HOST] = true
  return host
}

export const browserClipboardHost = (): ClipboardHost | null => {
  const clipboard = (globalThis as { navigator?: { clipboard?: { writeText?: unknown; readText?: unknown } } }).navigator?.clipboard
  if (clipboard === undefined) return execCommandClipboardHost()
  const { writeText, readText } = clipboard
  if (typeof writeText !== 'function' || typeof readText !== 'function') return null
  return {
    writeText: (text) => (writeText as (v: string) => Promise<void>).call(clipboard, text),
    readText: () => (readText as () => Promise<string>).call(clipboard),
  }
}

const CUE_TONE: Record<AudioCue, { frequency: number; durationMs: number }> = {
  'copy-done': { frequency: 880, durationMs: 90 }, 'copy-failed': { frequency: 320, durationMs: 160 }, notify: { frequency: 660, durationMs: 70 },
}
let sharedAudioContext: { ctor: new () => AudioContextLike; instance: AudioContextLike } | null = null

const getAudioContext = (Ctor: new () => AudioContextLike): AudioContextLike => {
  if (sharedAudioContext !== null && sharedAudioContext.ctor === Ctor && sharedAudioContext.instance.state !== 'closed') return sharedAudioContext.instance
  const instance = new Ctor()
  sharedAudioContext = { ctor: Ctor, instance }
  return instance
}

const withBudget = async <T>(work: Promise<T>, ms: number): Promise<T | 'budget-exceeded'> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<'budget-exceeded'>((resolve) => { timer = setTimeout(() => resolve('budget-exceeded'), ms) })
  try { return await Promise.race([work, budget]) } finally { if (timer !== undefined) clearTimeout(timer) }
}

const playTone = async (cue: AudioCue): Promise<void> => {
  const Ctor = audioContextCtor()
  if (Ctor === null) throw new ClipboardAudioError('unsupported', 'no AudioContext in this host')
  const tone = CUE_TONE[cue]
  const context = getAudioContext(Ctor)
  if (context.state === 'suspended' && await withBudget(context.resume(), 2000) === 'budget-exceeded') {
    throw new ClipboardAudioError('autoplay-blocked', '音频被自动播放策略挂起：需要用户手势后才能播')
  }
  const oscillator = context.createOscillator()
  const gain = context.createGain()
  const cleanup = () => { try { oscillator.disconnect?.() } catch { /* ignore */ } try { gain.disconnect?.() } catch { /* ignore */ } }
  gain.gain.value = 0.08; oscillator.type = 'sine'; oscillator.frequency.value = tone.frequency
  oscillator.connect(gain); gain.connect(context.destination); oscillator.onended = cleanup
  try {
    oscillator.start(); oscillator.stop(context.currentTime + tone.durationMs / 1000)
    await new Promise<void>((resolve) => { setTimeout(resolve, tone.durationMs) })
  } finally { cleanup() }
}

export const browserAudioHost = (): AudioHost | null => (audioContextCtor() === null ? null : { play: (cue) => playTone(cue) })

export const createWebClipboardAudioPort = (options: WebClipboardAudioOptions = {}): ClipboardAudioPort => {
  const insecure = options.insecure === true
  const clipboard = options.clipboard === undefined ? browserClipboardHost() : options.clipboard
  const audio = options.audio === undefined ? browserAudioHost() : options.audio
  const clipboardCapability = (): Capability => clipboard === null
    ? insecure ? capabilityBlocked('insecure-context', '剪贴板需要在 https 或 localhost 下使用（当前页不是安全上下文）') : capabilityBlocked('missing-bridge', '当前宿主没有剪贴板 API')
    : (clipboard as { [EXEC_COMMAND_HOST]?: true })[EXEC_COMMAND_HOST] === true
      ? capabilityDegraded('insecure-context', '非安全上下文：复制走 execCommand 兜底，读取剪贴板不可用')
      : capabilityAvailable()
  const audioCapability = (): Capability => audio === null
    ? capabilityBlocked('missing-bridge', '当前宿主没有音频播放能力；提示音不播放，其余功能不受影响')
    : capabilityAvailable()
  const requireHost = <T>(value: T | null, capability: Capability): T => {
    requireCapability(CLIPBOARD_AUDIO_PORT, capability)
    if (value === null) throw new ClipboardAudioError('unsupported', 'clipboard/audio host is not injected')
    return value
  }
  const run = async <T>(host: T, work: (h: T) => Promise<void>, classify: (e: unknown) => ClipboardAudioError): Promise<void> => {
    try { await work(host) } catch (error) { throw classify(error) }
  }
  const runRead = async (host: ClipboardHost): Promise<string> => {
    try { return await host.readText() } catch (error) { throw classifyClipboardFailure(error) }
  }
  return {
    capability: () => ({ clipboard: clipboardCapability(), audio: audioCapability() }),
    writeText: async (text) => run(requireHost(clipboard, clipboardCapability()), (h) => h.writeText(text), classifyClipboardFailure),
    readText: async () => runRead(requireHost(clipboard, clipboardCapability())),
    playCue: async (cue) => run(requireHost(audio, audioCapability()), (h) => h.play(cue), classifyAudioFailure),
  }
}

export const clipboardPermissionCapability = (state: 'granted' | 'denied' | 'prompt'): Capability =>
  state === 'denied' ? capabilityDegraded('permission-denied', '系统已拒绝剪贴板权限：复制会失败，请到系统设置里打开') : capabilityAvailable()
