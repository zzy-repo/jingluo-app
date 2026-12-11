/**
 * ClipboardAudioPort 的 fake 实现：内存剪贴板 + 记录播放过的提示音。
 *
 * 与 Web 实现共用同一份合同。`deny(scope)` 用来复现「权限被拒」，这是本端口最要紧的负向现场：
 * 拒绝之后必须**抛 denied**，绝不能 resolve —— 合同测试会拿一个「吞掉拒绝并返回成功」的坏实现
 * 做负向对照，证明这条检查真的会红。
 */
import {
  CLIPBOARD_AUDIO_PORT,
  ClipboardAudioError,
  type AudioCue,
  type ClipboardAudioPort,
} from '../../../apps/mobile/src/infrastructure/platform/clipboardAudioPort.js'
import {
  capabilityAvailable,
  capabilityBlocked,
  capabilityDegraded,
  requireCapability,
  type Capability,
} from '@jingluo/contracts/capability'

export type FakeClipboardAudioOptions = {
  /** true = 宿主两个能力都没有（能力 blocked） */
  unavailable?: boolean
  /** 初始权限状态；'denied' 时能力 degraded，调用抛 denied */
  clipboardPermission?: 'granted' | 'denied'
  audioPermission?: 'granted' | 'denied'
  initialText?: string
}

export type FakeClipboardAudioPort = ClipboardAudioPort & {
  deny(scope: 'clipboard' | 'audio'): void
  allow(scope: 'clipboard' | 'audio'): void
  /** 直接改剪贴板内容（模拟用户在系统里复制了东西） */
  setText(text: string): void
  readonly written: readonly string[]
  readonly played: readonly AudioCue[]
}

export const createFakeClipboardAudioPort = (
  options: FakeClipboardAudioOptions = {}
): FakeClipboardAudioPort => {
  const unavailable = options.unavailable === true
  let clipboardPermission: 'granted' | 'denied' = options.clipboardPermission ?? 'granted'
  let audioPermission: 'granted' | 'denied' = options.audioPermission ?? 'granted'
  let text = options.initialText ?? ''
  const written: string[] = []
  const played: AudioCue[] = []
  const clipboardCapability = (): Capability => {
    if (unavailable) {
      return capabilityBlocked('missing-bridge', 'fake: 没有剪贴板能力')
    }
    return clipboardPermission === 'denied'
      ? capabilityDegraded('permission-denied', 'fake: 剪贴板权限被拒')
      : capabilityAvailable()
  }
  const audioCapability = (): Capability => {
    if (unavailable) {
      return capabilityBlocked('missing-bridge', 'fake: 没有音频能力')
    }
    return audioPermission === 'denied'
      ? capabilityDegraded('permission-denied', 'fake: 音频被自动播放策略拦下')
      : capabilityAvailable()
  }
  return {
    capability: () => ({ clipboard: clipboardCapability(), audio: audioCapability() }),
    async writeText(value) {
      requireCapability(CLIPBOARD_AUDIO_PORT, clipboardCapability())
      if (clipboardPermission === 'denied') {
        throw new ClipboardAudioError('denied', 'fake: clipboard permission denied')
      }
      text = value
      written.push(value)
    },
    async readText() {
      requireCapability(CLIPBOARD_AUDIO_PORT, clipboardCapability())
      if (clipboardPermission === 'denied') {
        throw new ClipboardAudioError('denied', 'fake: clipboard permission denied')
      }
      return text
    },
    async playCue(cue) {
      requireCapability(CLIPBOARD_AUDIO_PORT, audioCapability())
      if (audioPermission === 'denied') {
        throw new ClipboardAudioError('autoplay-blocked', 'fake: audio blocked by autoplay policy')
      }
      played.push(cue)
    },
    deny(scope) {
      if (scope === 'clipboard') {
        clipboardPermission = 'denied'
      } else {
        audioPermission = 'denied'
      }
    },
    allow(scope) {
      if (scope === 'clipboard') {
        clipboardPermission = 'granted'
      } else {
        audioPermission = 'granted'
      }
    },
    setText(value) {
      text = value
    },
    get written() {
      return written
    },
    get played() {
      return played
    },
  }
}
